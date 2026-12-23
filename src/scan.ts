// The map: every place an account's money can still leave without its main key, read from the chain at one block.
import { type Address, type Hex, toEventSelector } from 'viem'
import { Abis, Addresses, type Client, LOG_PAGE, events, legacyAbi, legacyEscrow, isTip20, lower, mapLanes, readAccountLogs, same, signingKey } from './chain.ts'

export type Descriptor = {
  payer: Address
  payee: Address
  operator: Address
  token: Address
  salt: Hex
  authorizedSigner: Address
  expiringNonceHash: Hex
}
export type Session = {
  kind: 'session'
  version: 1 | 2
  channelId: Hex
  escrow: Address
  /** Present for built-in (v2) sessions, whose calls take the whole descriptor. */
  descriptor?: Descriptor
  payee: Address
  token: Address
  /** Whoever can sign IOUs on it. */
  signer: Address
  deposit: bigint
  settled: bigint
  closeRequestedAt: number
}
export type KeyLimit = { token: Address; remaining: bigint | null; renews: boolean }
export type Key = { kind: 'key'; id: Address; admin: boolean; expiry: bigint; limited: boolean; limits: KeyLimit[] }
export type Allowance = { kind: 'allowance'; token: Address; spender: Address; amount: bigint }
export type ReceivePolicy = { kind: 'receivePolicy'; senderPolicyId: bigint; tokenFilterId: bigint; recoveryAuthority: Address }
export type Order = { kind: 'order'; orderId: bigint; base: Address; quote: Address; isBid: boolean; tick: number; remaining: bigint }
export type Route = Session | Key | Allowance | ReceivePolicy | Order

export type Snapshot = {
  chainId: number
  owner: Address
  /** Access keys the scan is limited to, or null for every route on the account. */
  agents: Address[] | null
  fromBlock: bigint
  block: { number: bigint; hash: Hex; timestamp: number }
  routes: Route[]
  /** Owner balance of each token a key or unlimited allowance can reach, by lowercase token address. */
  balances: Record<string, bigint>
}

export type ScannerOptions = {
  owner: Address
  /** Limit the scan to what these access keys created or can sign for. Default: every route. */
  agents?: Address[] | undefined
  /** First block to read. Default 0. Set it only to a block before the account's first use. */
  fromBlock?: bigint | undefined
  /** Contract-backed (v1) session escrow. Defaults to the known mainnet and testnet ones. */
  legacyEscrow?: Address | undefined
  logPage?: bigint | undefined
}

const ZERO = '0x0000000000000000000000000000000000000000'

/** Thrown when a scan limited to one agent could miss something, so only a full stop is safe. */
export class NeedsFullStop extends Error {}

/** Reads events once and keeps them, so repeated snapshots only fetch new blocks. */
export class Scanner {
  readonly owner: Address
  readonly agents: Address[] | null
  readonly fromBlock: bigint
  private next: bigint
  private nextReceived: bigint
  private readonly receivedTokens = new Set<Address>()
  private readonly page: bigint
  private readonly legacy: Address | undefined
  private logs: Record<string, any[]> = {}
  private signers = new Map<Hex, Address | undefined>()
  private chainId?: number
  constructor(
    private readonly client: Client,
    private readonly options: ScannerOptions,
  ) {
    this.owner = lower(options.owner)
    this.agents = options.agents ? options.agents.map(lower) : null
    this.fromBlock = options.fromBlock ?? 0n
    this.next = this.fromBlock
    this.nextReceived = this.fromBlock
    this.page = options.logPage ?? LOG_PAGE
    this.legacy = options.legacyEscrow
  }

  private async extend(to: bigint) {
    if (to < this.next) return
    const legacy = this.legacy ?? legacyEscrow[this.chainId!]
    const at = (address: string) => (log: any) => same(log.address, address)
    // Anyone can emit an event that looks like these, so they only count when they come from the right contract.
    const wanted: Record<string, { event: any; position: 1 | 2; from?: (log: any) => boolean }> = {
      opened: { event: events.channelOpened, position: 2, from: at(Addresses.tip20ChannelReserve) },
      keys: { event: events.keyAuthorized, position: 1, from: at(Addresses.accountKeychain) },
      adminKeys: { event: events.adminKeyAuthorized, position: 1, from: at(Addresses.accountKeychain) },
      approvals: { event: events.approval, position: 1, from: (log) => isTip20(log.address) },
      policies: { event: events.receivePolicyUpdated, position: 1, from: at(Addresses.tip403Registry) },
      orders: { event: events.orderPlaced, position: 2, from: at(Addresses.stablecoinDex) },
      flips: { event: events.orderFlipped, position: 2, from: at(Addresses.stablecoinDex) },
      ...(legacy ? { legacy: { event: events.legacyOpened, position: 2, from: (log) => same(log.address, legacy) && isTip20(log.args.token) } } : {}),
    }
    const names = Object.keys(wanted)
    const [first, second] = await Promise.all(
      ([1, 2] as const).map((position) =>
        readAccountLogs(this.client, names.filter((k) => wanted[k]!.position === position).map((k) => wanted[k]!.event), this.owner, position, this.next, to, this.page),
      ),
    )
    for (const name of names) {
      const { event, position, from } = wanted[name]!
      const selector = toEventSelector(event)
      const found = (position === 1 ? first! : second!).filter((log) => log.topics[0] === selector && (!from || from(log)))
      ;(this.logs[name] ??= []).push(...found)
    }
    this.next = to + 1n
  }

  /** Built-in tokens the owner was ever sent. Anyone can send thousands, so this is only read when a live key can reach them. */
  private async received(to: bigint) {
    if (to >= this.nextReceived) {
      const logs = await readAccountLogs(this.client, [events.transfer], this.owner, 2, this.nextReceived, to, this.page)
      for (const log of logs) if (isTip20(log.address)) this.receivedTokens.add(lower(log.address))
      this.nextReceived = to + 1n
    }
    return this.receivedTokens
  }

  private async signer(hash: Hex) {
    if (!this.signers.has(hash)) this.signers.set(hash, await signingKey(this.client, hash))
    return this.signers.get(hash)
  }
  /** Whether one of the agents being stopped signed this event's transaction. */
  private async byAgent(log: any) {
    const key = await this.signer(log.transactionHash)
    return key !== undefined && this.agents!.includes(key)
  }

  /**
   * Every open route at `blockNumber` (default: latest). With `amounts: false` it skips what a live key could spend in
   * each token, which is slow for an account that was sent thousands of them and is not needed to decide what to shut.
   */
  async snapshot(blockNumber?: bigint, { amounts = true }: { amounts?: boolean } = {}): Promise<Snapshot> {
    const { client, owner, agents } = this
    this.chainId ??= (await client.getChainId()) as number
    const block = await client.getBlock(blockNumber === undefined ? {} : { blockNumber })
    if (this.next > block.number + 1n) throw new Error('scanner already read past block ' + block.number)
    await this.extend(block.number)
    const at = { blockNumber: block.number as bigint }
    const now = Number(block.timestamp)
    const read = (address: Address, abi: any, functionName: string, args: unknown[]) =>
      client.readContract({ address, abi, functionName, args, ...at }) as Promise<any>
    const get = (name: string) => this.logs[name] ?? []
    const routes: Route[] = []

    if (agents) {
      // An admin key can create other keys, so what it left behind can't be told apart by looking at one key.
      const admin = get('adminKeys').find((l) => agents.includes(lower(l.args.publicKey)))
      if (admin) throw new NeedsFullStop(`key ${admin.args.publicKey} is an admin key: run a full stop instead of a single-agent one`)
    }

    // Sessions.
    const opened: { log: any; version: 1 | 2 }[] = [
      ...get('opened').map((log) => ({ log, version: 2 as const })),
      ...get('legacy').map((log) => ({ log, version: 1 as const })),
    ]
    const states: any[] = []
    const v2 = opened.filter((o) => o.version === 2)
    for (let i = 0; i < v2.length; i += 50)
      states.push(...(await read(Addresses.tip20ChannelReserve as Address, Abis.tip20ChannelReserve, 'getChannelStatesBatch', [v2.slice(i, i + 50).map((o) => o.log.args.channelId)])))
    for (const [i, { log, version }] of opened.entries()) {
      const a = log.args
      const s = version === 2 ? states[i] : await read(log.address, legacyAbi, 'getChannel', [a.channelId])
      if (BigInt(s.deposit) === 0n || s.finalized) continue
      const signer = same(a.authorizedSigner, ZERO) ? owner : lower(a.authorizedSigner)
      // An agent's session: it signs the IOUs, or it opened the session and named some other signer.
      if (agents && !agents.includes(signer) && (signer === owner || !(await this.byAgent(log)))) continue
      routes.push({
        kind: 'session',
        version,
        channelId: a.channelId,
        escrow: lower(log.address),
        ...(version === 2
          ? {
              descriptor: {
                payer: a.payer,
                payee: a.payee,
                operator: a.operator,
                token: a.token,
                salt: a.salt,
                authorizedSigner: a.authorizedSigner,
                expiringNonceHash: a.expiringNonceHash,
              },
            }
          : {}),
        payee: lower(a.payee),
        token: lower(a.token),
        signer,
        deposit: BigInt(s.deposit),
        settled: BigInt(s.settled),
        closeRequestedAt: Number(s.closeRequestedAt),
      })
    }

    // Access keys.
    const keyIds = new Set<Address>([...get('keys'), ...get('adminKeys')].map((l) => lower(l.args.publicKey)))
    const ids = [...keyIds].filter((id) => !agents || agents.includes(id))
    const infos = await mapLanes(ids, (id) => read(Addresses.accountKeychain as Address, Abis.accountKeychain, 'getKey', [owner, id]))
    for (const [i, id] of ids.entries()) {
      const info = infos[i]
      if (info.isRevoked || BigInt(info.expiry) <= BigInt(now)) continue
      const admin = get('adminKeys').some((l) => same(l.args.publicKey, id))
      const limited = Boolean(info.enforceLimits) && !admin
      const tokens = amounts ? [...(await this.received(block.number))] : []
      const limits = await mapLanes(tokens, async (token): Promise<KeyLimit> => {
        if (!limited) return { token, remaining: null, renews: false }
        const [remaining, periodEnd] = await read(Addresses.accountKeychain as Address, Abis.accountKeychain, 'getRemainingLimitWithPeriod', [owner, id, token])
        return { token, remaining: BigInt(remaining), renews: BigInt(periodEnd) !== 0n }
      })
      routes.push({ kind: 'key', id, admin, expiry: BigInt(info.expiry), limited, limits })
    }

    // Allowances. The Approval event is not emitted when an allowance is used, so the current value is read.
    const pairs = new Map<string, any[]>()
    for (const l of get('approvals')) {
      const id = lower(l.address) + lower(l.args.spender)
      pairs.set(id, [...(pairs.get(id) ?? []), l])
    }
    const allowances = await mapLanes([...pairs.values()], async (logs): Promise<Allowance | undefined> => {
      const token = lower(logs[0].address)
      const spender = lower(logs[0].args.spender)
      if (agents) {
        let tied = false
        for (const l of logs) if (await this.byAgent(l)) tied = true
        if (!tied) return undefined
      }
      const amount = BigInt(await read(token, Abis.tip20, 'allowance', [owner, spender]))
      return amount > 0n ? { kind: 'allowance', token, spender, amount } : undefined
    })
    routes.push(...allowances.filter((x) => x !== undefined))

    // Receive policy: can hand the account's future income to someone else, and can block session refunds.
    const lastPolicy = get('policies').at(-1)
    if (lastPolicy) {
      const [has, senderPolicyId, , tokenFilterId, , recovery] = await read(Addresses.tip403Registry as Address, Abis.tip403Registry, 'receivePolicy', [owner])
      const allowsAll = BigInt(senderPolicyId) === 1n && BigInt(tokenFilterId) === 1n
      if (has && !allowsAll && (!agents || (await this.byAgent(lastPolicy))))
        routes.push({ kind: 'receivePolicy', senderPolicyId: BigInt(senderPolicyId), tokenFilterId: BigInt(tokenFilterId), recoveryAuthority: lower(recovery) })
    }

    // Exchange orders.
    for (const l of [...get('orders'), ...get('flips')]) {
      if (agents && !(await this.byAgent(l)) && l.eventName !== 'OrderFlipped') continue
      const order = await read(Addresses.stablecoinDex as Address, Abis.stablecoinDex, 'getOrder', [l.args.orderId]).catch((e: unknown) => {
        if (String(e).includes('OrderDoesNotExist')) return undefined // filled or cancelled
        throw e
      })
      if (!order || BigInt(order.remaining) === 0n || !same(order.maker, owner)) continue
      if (routes.some((r) => r.kind === 'order' && r.orderId === BigInt(l.args.orderId))) continue
      const base = lower(l.args.token)
      const quote = lower(await read(base, Abis.tip20, 'quoteToken', []))
      routes.push({ kind: 'order', orderId: BigInt(l.args.orderId), base, quote, isBid: Boolean(order.isBid), tick: Number(order.tick), remaining: BigInt(order.remaining) })
    }

    const balances: Record<string, bigint> = {}
    if (amounts) {
      const reachable = new Set(routes.flatMap((r) => (r.kind === 'key' ? r.limits.map((l) => l.token) : r.kind === 'allowance' ? [r.token] : [])))
      await mapLanes([...reachable], async (token) => {
        balances[token] = await read(token, Abis.tip20, 'balanceOf', [owner])
      })
    }
    return {
      chainId: this.chainId,
      owner,
      agents,
      fromBlock: this.fromBlock,
      block: { number: block.number, hash: block.hash, timestamp: now },
      routes: routes.sort((a, b) => (label(a) < label(b) ? -1 : 1)),
      balances,
    }
  }
}

/** Stable identity of a route, used to compare snapshots and to sort them. */
export function label(route: Route): string {
  switch (route.kind) {
    case 'session':
      return `session:${route.channelId}`
    case 'key':
      return `key:${route.id}`
    case 'allowance':
      return `allowance:${route.token}:${route.spender}`
    case 'receivePolicy':
      return 'receivePolicy'
    case 'order':
      return `order:${route.orderId}`
  }
}
