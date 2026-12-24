// The same off switch for x402 payments on EVM chains such as Base. A payer there has no access keys to revoke, so
// the routes are different: prepaid channels (the `batch-settlement` scheme), payment holds (`auth-capture`) and
// token allowances. One-off `exact` payments are signed by the account's own key and are covered only by moving
// the money out, which is `sweepTo`.
import { type Address, type Hex, encodeFunctionData, getAbiItem, parseAbi } from 'viem'
import { type Client, lower, readLogs } from './chain.ts'
import { type Reported, canonical, digestOf, plain } from './receipt.ts'
import type { Action, Call } from './stop.ts'

/** Addresses the x402 specification names. The same on every chain they are deployed to. */
export const x402Addresses = {
  batchSettlement: '0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003',
  /** The two `AuthCaptureEscrow` deployments of base/commerce-payments that the `auth-capture` scheme names. */
  authCaptureEscrows: ['0xf96815976523E00e65Be8f34cA5e64b4f41EB19c', '0xBdEA0D1bcC5966192B070Fdf62aB4EF5b4420cff'],
} as const

/** Tokens that count when none are named: USDC, by chain id. */
export const x402Tokens: Record<number, Address[]> = {
  8453: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
  84532: ['0x036CbD53842c5426634e7929541eC2318f3dCF7e'],
}

export const x402Abi = parseAbi([
  'struct ChannelConfig { address payer; address payerAuthorizer; address receiver; address receiverAuthorizer; address token; uint40 withdrawDelay; bytes32 salt; }',
  'function channels(bytes32 channelId) view returns (uint128 balance, uint128 totalClaimed)',
  'function pendingWithdrawals(bytes32 channelId) view returns (uint128 amount, uint40 initiatedAt)',
  'function initiateWithdraw(ChannelConfig config, uint128 amount)',
  'function finalizeWithdraw(ChannelConfig config)',
  'event ChannelCreated(bytes32 indexed channelId, ChannelConfig config)',
  'event Claimed(bytes32 indexed channelId, address indexed sender, uint128 claimAmount, uint128 newTotalClaimed)',
  'struct PaymentInfo { address operator; address payer; address receiver; address token; uint120 maxAmount; uint48 preApprovalExpiry; uint48 authorizationExpiry; uint48 refundExpiry; uint16 minFeeBps; uint16 maxFeeBps; address feeReceiver; uint256 salt; }',
  'function paymentState(bytes32 paymentInfoHash) view returns (bool hasCollectedPayment, uint120 capturableAmount, uint120 refundableAmount)',
  'function reclaim(PaymentInfo paymentInfo)',
  'event PaymentAuthorized(bytes32 indexed paymentInfoHash, PaymentInfo paymentInfo, uint256 amount, address tokenCollector)',
  'event PaymentCaptured(bytes32 indexed paymentInfoHash, uint256 amount, uint256 feeAmount, address feeReceiver)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
])
const event = (name: string): any => getAbiItem({ abi: x402Abi, name } as any)

export type ChannelConfig = { payer: Address; payerAuthorizer: Address; receiver: Address; receiverAuthorizer: Address; token: Address; withdrawDelay: number; salt: Hex }
/** A prepaid channel. The seller can collect up to `balance - totalClaimed` with IOUs signed by `payerAuthorizer`. */
export type X402Channel = {
  kind: 'channel'
  escrow: Address
  channelId: Hex
  config: ChannelConfig
  token: Address
  balance: bigint
  totalClaimed: bigint
  /** Amount of the withdrawal that is waiting, and when it was asked for. Zero when none is. */
  pendingAmount: bigint
  initiatedAt: number
}
/** Money held for a seller that its operator can take until `authorizationExpiry`. Then the payer can take it back. */
export type X402Hold = { kind: 'hold'; escrow: Address; paymentInfoHash: Hex; info: Record<string, unknown>; token: Address; capturable: bigint; authorizationExpiry: number }
export type X402Allowance = { kind: 'allowance'; token: Address; spender: Address; amount: bigint }
export type X402Route = X402Channel | X402Hold | X402Allowance

export type X402Snapshot = {
  chainId: number
  owner: Address
  /** Voucher keys the scan is limited to, or null for every route. */
  agents: Address[] | null
  fromBlock: bigint
  block: { number: bigint; hash: Hex; timestamp: number }
  tokens: Address[]
  escrows: { batchSettlement: Address; authCapture: Address[] }
  routes: X402Route[]
  /** What the account itself holds of each token, by lowercase address. */
  balances: Record<string, bigint>
}

export type X402Options = {
  owner: Address
  /**
   * Only these tokens count. Default: USDC on Base and Base Sepolia. Anyone can write a token contract that claims
   * a channel or an allowance that never clears, so a token is believed only when the owner names it.
   */
  tokens?: Address[] | undefined
  /** Limit the scan to channels whose IOUs these keys sign (`payerAuthorizer`). Default: every route. */
  agents?: Address[] | undefined
  /** First block to read. Default 0. Set it only to a block before the account's first use. */
  fromBlock?: bigint | undefined
  batchSettlement?: Address | undefined
  authCaptureEscrows?: Address[] | undefined
}

export const x402Label = (route: X402Route): string =>
  route.kind === 'channel' ? `channel:${route.channelId}` : route.kind === 'hold' ? `hold:${route.paymentInfoHash}` : `allowance:${route.token}:${route.spender}`

const unclaimed = (c: X402Channel) => c.balance - c.totalClaimed
/** A channel is closing when a withdrawal for everything unclaimed is waiting out its delay. */
const closing = (c: X402Channel) => c.initiatedAt !== 0 && c.pendingAmount >= unclaimed(c)

/** Reads every route at one block. */
export async function x402Scan(client: Client, options: X402Options, atBlock?: bigint): Promise<X402Snapshot> {
  const owner = lower(options.owner)
  const chainId: number = await client.getChainId()
  const tokens = (options.tokens ?? x402Tokens[chainId] ?? []).map(lower)
  if (tokens.length === 0) throw new Error(`no known token on chain ${chainId}: name the tokens that count`)
  const agents = options.agents?.map(lower) ?? null
  const batchSettlement = lower(options.batchSettlement ?? x402Addresses.batchSettlement)
  const authCapture = (options.authCaptureEscrows ?? x402Addresses.authCaptureEscrows).map(lower)
  const head = await client.getBlock(atBlock === undefined ? {} : { blockNumber: atBlock })
  const blockNumber: bigint = head.number
  const fromBlock = options.fromBlock ?? 0n
  const read = (address: Address, functionName: string, args: unknown[]): Promise<any> =>
    client.readContract({ address, abi: x402Abi, functionName, args, blockNumber } as any)
  const counts = (token: string) => tokens.includes(lower(token))
  const routes: X402Route[] = []

  // Neither escrow indexes the payer, so every channel and hold ever made is read and filtered here.
  const created = await readLogs(client, { event: event('ChannelCreated'), address: batchSettlement }, fromBlock, blockNumber)
  const configs = new Map<Hex, ChannelConfig>()
  for (const log of created) {
    const c = log.args.config
    if (lower(c.payer) !== owner || !counts(c.token) || (agents && !agents.includes(lower(c.payerAuthorizer)))) continue
    configs.set(log.args.channelId, { ...c, payer: lower(c.payer), payerAuthorizer: lower(c.payerAuthorizer), receiver: lower(c.receiver), receiverAuthorizer: lower(c.receiverAuthorizer), token: lower(c.token), withdrawDelay: Number(c.withdrawDelay) })
  }
  for (const [channelId, config] of configs) {
    const [balance, totalClaimed] = await read(batchSettlement, 'channels', [channelId])
    if (balance === totalClaimed) continue
    const [pendingAmount, initiatedAt] = await read(batchSettlement, 'pendingWithdrawals', [channelId])
    routes.push({ kind: 'channel', escrow: batchSettlement, channelId, config, token: config.token, balance, totalClaimed, pendingAmount, initiatedAt: Number(initiatedAt) })
  }
  if (!agents) {
    for (const escrow of authCapture) {
      const seen = new Set<Hex>()
      for (const log of await readLogs(client, { event: event('PaymentAuthorized'), address: escrow }, fromBlock, blockNumber)) {
        const info = log.args.paymentInfo
        const hash: Hex = log.args.paymentInfoHash
        if (lower(info.payer) !== owner || !counts(info.token) || seen.has(hash)) continue
        seen.add(hash)
        const [, capturable] = await read(escrow, 'paymentState', [hash])
        if (capturable > 0n) routes.push({ kind: 'hold', escrow, paymentInfoHash: hash, info: plain(info), token: lower(info.token), capturable, authorizationExpiry: Number(info.authorizationExpiry) })
      }
    }
    // An allowance to Permit2 is what every Permit2 payment draws on, so clearing it here shuts those too.
    const spenders = new Map<string, Set<Address>>()
    for (const log of await readLogs(client, { event: event('Approval'), args: { owner }, address: tokens as any }, fromBlock, blockNumber)) {
      const token = lower(log.address)
      spenders.set(token, (spenders.get(token) ?? new Set()).add(lower(log.args.spender)))
    }
    for (const [token, set] of spenders)
      for (const spender of set) {
        const amount: bigint = await read(token as Address, 'allowance', [owner, spender])
        if (amount > 0n) routes.push({ kind: 'allowance', token: token as Address, spender, amount })
      }
  }
  const balances: Record<string, bigint> = {}
  for (const token of tokens) balances[token] = await read(token, 'balanceOf', [owner])
  return { chainId, owner, agents, fromBlock, block: { number: blockNumber, hash: head.hash, timestamp: Number(head.timestamp) }, tokens, escrows: { batchSettlement, authCapture }, routes, balances }
}

export type X402Bound = {
  /** Most that can still leave, per token. A hard ceiling only when `openEnded` is empty. */
  atMost: Record<string, bigint>
  /** Routes with no end in sight: an allowance, or a channel whose withdrawal has not been asked for in full. */
  openEnded: X402Route[]
  /** Unix time from which the owner can take back everything left. 0: nothing is left. null: some route is open-ended. */
  withdrawableFrom: number | null
}

export function x402Bound(snapshot: Pick<X402Snapshot, 'routes' | 'balances'>): X402Bound {
  const atMost: Record<string, bigint> = {}
  const openEnded: X402Route[] = []
  let withdrawableFrom = 0
  const add = (token: string, amount: bigint) => (atMost[token] = (atMost[token] ?? 0n) + amount)
  for (const route of snapshot.routes) {
    if (route.kind === 'channel') {
      // Only the seller can be paid, and only what it has not claimed yet.
      add(route.token, unclaimed(route))
      if (closing(route)) withdrawableFrom = Math.max(withdrawableFrom, route.initiatedAt + route.config.withdrawDelay)
      else openEnded.push(route)
    } else if (route.kind === 'hold') {
      add(route.token, route.capturable)
      withdrawableFrom = Math.max(withdrawableFrom, route.authorizationExpiry)
    } else {
      const held = snapshot.balances[route.token] ?? 0n
      add(route.token, route.amount < held ? route.amount : held)
      openEnded.push(route)
    }
  }
  return { atMost, openEnded, withdrawableFrom: openEnded.length ? null : withdrawableFrom }
}

const encode = (to: string, functionName: string, args: unknown[]): Call => ({ to: to as Address, data: encodeFunctionData({ abi: x402Abi, functionName, args } as any) })

export type X402PlanOptions = {
  /**
   * Send every token the account holds to this address. The only stop for one-off `exact` payments, which the
   * account's own key signs. If that key is stolen, the thief can do the same, so this is a race and not a limit.
   */
  sweepTo?: Address | undefined
}

/** What still needs doing. Empty means every route is shut, or is waiting out a delay that nobody can shorten. */
export function x402Plan(snapshot: X402Snapshot, options: X402PlanOptions = {}): Action[] {
  const actions: Action[] = []
  const add = (route: X402Route, does: string, ...calls: Call[]) => actions.push({ route: x402Label(route), does, calls })
  const now = snapshot.block.timestamp
  const order = ['allowance', 'channel', 'hold']
  for (const route of [...snapshot.routes].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))) {
    if (route.kind === 'allowance') add(route, 'cancel allowance', encode(route.token, 'approve', [route.spender, 0n]))
    else if (route.kind === 'hold') {
      if (now >= route.authorizationExpiry) add(route, 'take back expired hold', encode(route.escrow, 'reclaim', [route.info]))
    } else if (route.initiatedAt === 0) add(route, 'ask to withdraw from channel', encode(route.escrow, 'initiateWithdraw', [route.config, unclaimed(route)]))
    else if (now >= route.initiatedAt + route.config.withdrawDelay) {
      // If the waiting withdrawal does not cover the channel, ask again for the rest.
      const rest = unclaimed(route) - (route.pendingAmount < unclaimed(route) ? route.pendingAmount : unclaimed(route))
      const again = rest > 0n ? [encode(route.escrow, 'initiateWithdraw', [route.config, rest])] : []
      add(route, rest > 0n ? 'withdraw, then ask for the rest' : 'withdraw what is left', encode(route.escrow, 'finalizeWithdraw', [route.config]), ...again)
    }
  }
  if (options.sweepTo)
    for (const [token, amount] of Object.entries(snapshot.balances))
      if (amount > 0n) actions.push({ route: `balance:${token}`, does: 'move balance to the safe address', calls: [encode(token, 'transfer', [options.sweepTo, amount])] })
  return actions
}

export type X402StopOptions = X402Options &
  X402PlanOptions & {
    client: Client
    /** Sends the calls as the owner, in order, and resolves once they are included. Rejects if one fails. */
    send: (calls: Call[]) => Promise<Hex>
    maxRounds?: number | undefined
    onAction?: ((action: Action, result: { hash: Hex } | { error: unknown }) => void) | undefined
  }
export type X402StopResult = { snapshot: X402Snapshot; complete: boolean; rounds: number; done: { route: string; does: string; hash: Hex }[]; failed: { route: string; does: string; error: string }[] }

/** Shuts every route, reading the chain again after each round. One transaction at a time: an EVM account sends in order. */
export async function x402Stop(options: X402StopOptions): Promise<X402StopResult> {
  const done: X402StopResult['done'] = []
  let failed: X402StopResult['failed'] = []
  let snapshot = await x402Scan(options.client, options)
  let round = 0
  for (; round < (options.maxRounds ?? 10); round++) {
    const actions = x402Plan(snapshot, options)
    if (actions.length === 0) break
    failed = []
    for (const action of actions) {
      try {
        const hash = await options.send(action.calls)
        done.push({ route: action.route, does: action.does, hash })
        options.onAction?.(action, { hash })
      } catch (error: any) {
        failed.push({ route: action.route, does: action.does, error: String(error?.shortMessage ?? error?.message ?? error).split('\n')[0]! })
        options.onAction?.(action, { error })
      }
    }
    snapshot = await x402Scan(options.client, options)
  }
  const complete = x402Plan(snapshot, options).length === 0 && x402Bound(snapshot).openEnded.length === 0
  return { snapshot, complete, rounds: round, done, failed: complete ? [] : failed }
}

export type X402Receipt = {
  version: 1
  protocol: 'x402'
  chainId: number
  owner: Address
  agents: Address[] | null
  fromBlock: string
  block: { number: string; hash: Hex; timestamp: number }
  tokens: Address[]
  escrows: { batchSettlement: Address; authCapture: Address[] }
  /** Every route is waiting out a delay with a known end, so `atMost` is a hard ceiling. */
  complete: boolean
  atMost: Record<string, string>
  withdrawableFrom: number | null
  routes: any[]
  openEnded: string[]
  /** What the account itself still holds. Its own key can sign this away at any time. */
  balances: Record<string, string>
  reported: Reported[]
  notCovered: string[]
  digest: Hex
}

export const X402_NOT_COVERED = [
  'Anything signed with the account\'s own key, including every one-off ("exact") payment. If that key may be stolen, the balance shown here is at risk and so is whatever the escrows pay back to this address.',
  'Tokens that are not named in this receipt. A token is a contract that can report anything, so only named ones count.',
  'Channels and holds in escrow contracts other than the ones named here.',
  'Permissions given by a smart account to other keys (session keys, delegations, spend permissions).',
  'Money already moved to another account or chain.',
  'Cards, credits and subscriptions outside this chain, except as reported below.',
  'Network fees the owner pays to finish the stop.',
]

export function x402Receipt(snapshot: X402Snapshot, reported: Reported[] = []): X402Receipt {
  const b = x402Bound(snapshot)
  const receipt: Omit<X402Receipt, 'digest'> = {
    version: 1,
    protocol: 'x402',
    chainId: snapshot.chainId,
    owner: snapshot.owner,
    agents: snapshot.agents,
    fromBlock: snapshot.fromBlock.toString(),
    block: { ...snapshot.block, number: snapshot.block.number.toString() },
    tokens: snapshot.tokens,
    escrows: snapshot.escrows,
    complete: b.openEnded.length === 0,
    atMost: plain(Object.fromEntries(Object.entries(b.atMost).filter(([, v]) => v > 0n))),
    withdrawableFrom: b.withdrawableFrom,
    routes: plain(snapshot.routes),
    openEnded: b.openEnded.map(x402Label),
    balances: plain(snapshot.balances),
    reported,
    notCovered: X402_NOT_COVERED,
  }
  return { ...receipt, digest: digestOf(receipt) }
}

/** Rebuilds the receipt from the chain, using any node, and compares. Reads the whole history unless told to trust `fromBlock`. */
export async function x402Verify(client: Client, receipt: X402Receipt, options: { trustFromBlock?: boolean } = {}): Promise<{ ok: boolean; problems: string[] }> {
  const problems: string[] = []
  if (digestOf(receipt) !== receipt.digest) problems.push('the receipt was edited: its digest does not match')
  const snapshot = await x402Scan(
    client,
    {
      owner: receipt.owner,
      tokens: receipt.tokens,
      agents: receipt.agents ?? undefined,
      fromBlock: options.trustFromBlock ? BigInt(receipt.fromBlock) : 0n,
      batchSettlement: receipt.escrows.batchSettlement,
      authCaptureEscrows: receipt.escrows.authCapture,
    },
    BigInt(receipt.block.number),
  )
  if (snapshot.chainId !== receipt.chainId) problems.push('different chain')
  if (snapshot.block.hash !== receipt.block.hash) problems.push('block hash differs: the receipt describes another chain history')
  const fresh = x402Receipt(snapshot)
  for (const field of ['block', 'complete', 'atMost', 'withdrawableFrom', 'routes', 'openEnded', 'balances', 'notCovered'] as const)
    if (canonical(fresh[field]) !== canonical(receipt[field])) problems.push(`${field} does not match the chain`)
  return { ok: problems.length === 0, problems }
}

export type X402Audit = { toBlock: bigint; routes: { route: string; allowed: bigint; left: bigint }[]; left: Record<string, bigint>; withinLimit: boolean }

/** What sellers have really taken through the receipt's channels and holds since it was issued. */
export async function x402Audit(client: Client, receipt: X402Receipt, toBlock?: bigint): Promise<X402Audit> {
  const from = BigInt(receipt.block.number) + 1n
  const to = toBlock ?? ((await client.getBlockNumber({ cacheTime: 0 })) as bigint)
  const left: Record<string, bigint> = {}
  const rows: X402Audit['routes'] = []
  for (const r of receipt.routes) {
    if (r.kind === 'allowance') continue
    const channel = r.kind === 'channel'
    const logs = to < from ? [] : await readLogs(client, { event: event(channel ? 'Claimed' : 'PaymentCaptured'), address: r.escrow, args: channel ? { channelId: r.channelId } : { paymentInfoHash: r.paymentInfoHash } }, from, to)
    const taken = logs.reduce((sum: bigint, log: any) => sum + BigInt(channel ? log.args.claimAmount : log.args.amount), 0n)
    const allowed = channel ? BigInt(r.balance) - BigInt(r.totalClaimed) : BigInt(r.capturable)
    left[r.token] = (left[r.token] ?? 0n) + taken
    rows.push({ route: channel ? `channel:${r.channelId}` : `hold:${r.paymentInfoHash}`, allowed, left: taken })
  }
  return { toBlock: to, routes: rows, left, withinLimit: rows.every((r) => r.left <= r.allowed) }
}
