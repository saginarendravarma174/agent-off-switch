// The receipt: what is still open at one block, the most that can still leave, and how to check both.
import { type Address, type Hex, keccak256, toHex } from 'viem'
import { bound } from './bound.ts'
import { CLOSE_GRACE_SECONDS, type Client, events, legacyEscrow, lower, readLogs } from './chain.ts'
import { type Route, Scanner, type Session, type Snapshot, label } from './scan.ts'

/**
 * Spending the chain can't show, such as a virtual card or prepaid credits. `how` says where the entry comes from:
 * "asked" means this tool asked the provider with the key itself (see probe.ts); anything else was copied from a file.
 * Neither is proof in the way a chain check is.
 */
export type Reported = { name: string; state: 'stopped' | 'open' | 'unknown'; atMost?: string | undefined; source: string; asOf: string; how?: 'asked' | 'copied' | undefined }

export type Receipt = {
  version: 1
  chainId: number
  owner: Address
  /** null: every route on the account. Otherwise only what these access keys created or can sign for. */
  agents: Address[] | null
  fromBlock: string
  block: { number: string; hash: Hex; timestamp: number }
  legacyEscrow: Address | null
  /** Every route is shut or closing, so `atMost` is a hard ceiling. */
  complete: boolean
  /** Most that can still leave, in base units per token. */
  atMost: Record<string, string>
  /** From when the owner can withdraw the rest. 0: nothing is left. null: some session has not been asked to close. */
  withdrawableFrom: number | null
  routes: any[]
  /** Labels of routes with no fixed ceiling. Empty when `complete`. */
  openEnded: string[]
  /** Keys whose unused permission was burned because the owner declared them. */
  burnedUnusedKeys: Address[]
  reported: Reported[]
  notCovered: string[]
  digest: Hex
}

export const NOT_COVERED = [
  'Anything signed with the account\'s main key. If the main key may be stolen, move the account to new owners first, then stop.',
  'Key permissions that were signed but never used and are not listed here. The chain cannot show them; only new owners cancel them all.',
  'Money already moved to another account, zone or chain, and access keys on a zone.',
  'Allowances and older sessions in tokens that are not built into Tempo (TIP-20). Such a token is a contract that can report anything.',
  'Contracts that hold the account\'s money under their own rules, such as vaults.',
  'Cards, credits and subscriptions outside this chain, except as reported below by their provider.',
  'Network fees the owner pays to finish the stop.',
]

export const plain = (value: unknown): any => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)))
/** JSON with sorted keys, so the digest does not depend on field order. */
export function canonical(value: any): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`
  return JSON.stringify(value)
}
export const digestOf = ({ digest: _, ...rest }: Record<string, unknown>): Hex => keccak256(toHex(canonical(rest)))

export type ReceiptOptions = { reported?: Reported[] | undefined; burnedUnusedKeys?: Address[] | undefined; legacyEscrow?: Address | undefined }

export function makeReceipt(snapshot: Snapshot, options: ReceiptOptions = {}): Receipt {
  const b = bound(snapshot)
  const receipt: Omit<Receipt, 'digest'> = {
    version: 1,
    chainId: snapshot.chainId,
    owner: snapshot.owner,
    agents: snapshot.agents,
    fromBlock: snapshot.fromBlock.toString(),
    block: { ...snapshot.block, number: snapshot.block.number.toString() },
    legacyEscrow: options.legacyEscrow ? lower(options.legacyEscrow) : (legacyEscrow[snapshot.chainId] ?? null),
    complete: b.openEnded.length === 0 && b.withdrawableFrom !== null && snapshot.routes.every((r) => r.kind === 'session'),
    atMost: plain(Object.fromEntries(Object.entries(b.atMost).filter(([, v]) => v > 0n))),
    withdrawableFrom: b.withdrawableFrom,
    routes: plain(snapshot.routes),
    openEnded: b.openEnded.map(label),
    burnedUnusedKeys: (options.burnedUnusedKeys ?? []).map(lower),
    reported: options.reported ?? [],
    notCovered: NOT_COVERED,
  }
  return { ...receipt, digest: digestOf(receipt) }
}

export type Check = { ok: boolean; problems: string[] }

/**
 * Rebuilds the receipt from the chain, using any node, and compares. Reads the account's whole history, because a late
 * `fromBlock` could hide older routes and an account that looks unused at that block may not be. With `trustFromBlock`
 * it starts at the receipt's own first block, which is only right for a caller who knows when the account was made.
 */
export async function verifyReceipt(client: Client, receipt: Receipt, options: { trustFromBlock?: boolean } = {}): Promise<Check> {
  const problems: string[] = []
  if (digestOf(receipt) !== receipt.digest) problems.push('the receipt was edited: its digest does not match')
  const scanner = new Scanner(client, {
    owner: receipt.owner,
    agents: receipt.agents ?? undefined,
    fromBlock: options.trustFromBlock ? BigInt(receipt.fromBlock) : 0n,
    legacyEscrow: receipt.legacyEscrow ?? undefined,
  })
  const snapshot = await scanner.snapshot(BigInt(receipt.block.number))
  if (snapshot.chainId !== receipt.chainId) problems.push('different chain')
  if (snapshot.block.hash !== receipt.block.hash) problems.push('block hash differs: the receipt describes another chain history')
  const fresh = makeReceipt(snapshot, { legacyEscrow: receipt.legacyEscrow ?? undefined })
  for (const field of ['block', 'complete', 'atMost', 'withdrawableFrom', 'routes', 'openEnded', 'notCovered'] as const)
    if (canonical(fresh[field]) !== canonical(receipt[field])) problems.push(`${field} does not match the chain`)
  return { ok: problems.length === 0, problems }
}

export type Audit = {
  toBlock: bigint
  sessions: { channelId: Hex; allowed: bigint; left: bigint; returned: bigint; open: boolean }[]
  /** Paid to sellers since the receipt, per token. */
  left: Record<string, bigint>
  /** Whether no session paid out more than the receipt allows. */
  withinLimit: boolean
}

/** What has really left through the receipt's sessions since it was issued. */
export async function audit(client: Client, receipt: Receipt, toBlock?: bigint): Promise<Audit> {
  const from = BigInt(receipt.block.number) + 1n
  const to = toBlock ?? ((await client.getBlockNumber({ cacheTime: 0 })) as bigint)
  const sessions = (receipt.routes as (Route | any)[]).filter((r) => r.kind === 'session') as any[]
  const left: Record<string, bigint> = {}
  const rows: Audit['sessions'] = []
  for (const s of sessions) {
    const v2 = s.version === 2
    const query = (event: any) => (to < from ? Promise.resolve([]) : readLogs(client, { event, address: s.escrow, args: { channelId: s.channelId } }, from, to))
    const settled = await query(v2 ? events.channelSettled : events.legacySettled)
    const closed = (await query(v2 ? events.channelClosed : events.legacyClosed))[0]
    const settledBefore = BigInt((s as Session).settled)
    const total = closed ? BigInt(closed.args.settledToPayee) : settled.length > 0 ? BigInt(settled.at(-1).args.newSettled) : settledBefore
    const paid = total - settledBefore
    const allowed = BigInt(s.deposit) - settledBefore
    left[s.token] = (left[s.token] ?? 0n) + paid
    rows.push({ channelId: s.channelId, allowed, left: paid, returned: closed ? BigInt(closed.args.refundedToPayer) : 0n, open: !closed })
  }
  return { toBlock: to, sessions: rows, left, withinLimit: rows.every((r) => r.left <= r.allowed) }
}

export { CLOSE_GRACE_SECONDS }
