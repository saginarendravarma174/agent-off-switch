// The off switch. Each action is its own transaction, many at a time, keys first. One big batch would be simpler,
// but then any seller who closes first would make the whole stop fail. Repeats until nothing is left to shut.
import { type Address, type Hex, encodeFunctionData } from 'viem'
import { Abis, Addresses, CLOSE_GRACE_SECONDS, type Client, legacyAbi, lower, mapLanes } from './chain.ts'
import { type Allowance, type Route, Scanner, type ScannerOptions, type Session, type Snapshot, label } from './scan.ts'

export type Call = { to: Address; data: Hex }
export type Action = { route: string; does: string; calls: Call[] }

const encode = (to: string, abi: any, functionName: string, args: unknown[]): Call => ({
  to: to as Address,
  data: encodeFunctionData({ abi, functionName, args } as any),
})
const sessionCall = (s: Session, name: 'requestClose' | 'withdraw') =>
  s.version === 2 ? encode(s.escrow, Abis.tip20ChannelReserve, name, [s.descriptor]) : encode(s.escrow, legacyAbi, name, [s.channelId])

/** Tempo takes at most 32 calls in a transaction. */
const ALLOWANCES_PER_TRANSACTION = 20

export type PlanOptions = {
  /** Leave the owner's receive policy alone. By default one that is not "allow all" is reset, because it can divert income and block refunds. */
  keepReceivePolicy?: boolean | undefined
}

/** What still needs doing for this snapshot. Empty means every route is shut, or is a closing session inside its 15 minutes. */
export function plan(snapshot: Snapshot, options: PlanOptions = {}): Action[] {
  const actions: Action[] = []
  const allowances: Allowance[] = []
  const add = (route: Route, does: string, ...calls: Call[]) => actions.push({ route: label(route), does, calls })
  // Keys first: a live key can cancel a close request with a free $0 top-up.
  const order = ['key', 'receivePolicy', 'allowance', 'order', 'session']
  for (const route of [...snapshot.routes].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))) {
    switch (route.kind) {
      case 'key':
        add(route, 'revoke key', encode(Addresses.accountKeychain, Abis.accountKeychain, 'revokeKey', [route.id]))
        break
      case 'receivePolicy':
        if (!options.keepReceivePolicy)
          add(route, 'accept incoming money again', encode(Addresses.tip403Registry, Abis.tip403Registry, 'setReceivePolicy', [1n, 1n, snapshot.owner]))
        break
      case 'allowance':
        allowances.push(route)
        break
      case 'order':
        add(route, 'cancel exchange order', encode(Addresses.stablecoinDex, Abis.stablecoinDex, 'cancel', [route.orderId]))
        break
      case 'session':
        if (route.closeRequestedAt === 0) add(route, 'ask to close session', sessionCall(route, 'requestClose'))
        else if (snapshot.block.timestamp >= route.closeRequestedAt + CLOSE_GRACE_SECONDS) add(route, 'withdraw what is left', sessionCall(route, 'withdraw'))
        break
    }
  }
  // Clearing an allowance on a built-in token can't fail, so these can share transactions.
  const cancels: Action[] = []
  for (let i = 0; i < allowances.length; i += ALLOWANCES_PER_TRANSACTION) {
    const group = allowances.slice(i, i + ALLOWANCES_PER_TRANSACTION)
    cancels.push({
      route: group.map(label).join(' '),
      does: group.length === 1 ? 'cancel allowance' : `cancel ${group.length} allowances`,
      calls: group.map((a) => encode(a.token, Abis.tip20, 'approve', [a.spender, 0n])),
    })
  }
  // They can move money at once, so they go right after the keys and the receive policy.
  const start = snapshot.routes.filter((r) => r.kind === 'key' || (r.kind === 'receivePolicy' && !options.keepReceivePolicy)).length
  actions.splice(start, 0, ...cancels)
  return actions
}

/**
 * Burns access keys whose permission was signed but never used. `revokeKey` refuses them ("KeyNotFound"),
 * so this registers each one with no powers and revokes it in the same transaction. The key can then never be added.
 */
export function burnUnusedKey(id: Address, now: number): Action {
  const restrictions = { expiry: BigInt(now + 3600), enforceLimits: true, limits: [], allowAnyCalls: false, allowedCalls: [] }
  const keychain = Addresses.accountKeychain
  return {
    route: `unusedKey:${lower(id)}`,
    does: 'burn unused key permission',
    calls: [
      encode(keychain, Abis.accountKeychain, 'authorizeKey', [id, 0, restrictions]),
      encode(keychain, Abis.accountKeychain, 'revokeKey', [id]),
    ],
  }
}

export type StopOptions = ScannerOptions &
  PlanOptions & {
    /** Reads the chain. */
    client: Client
    /** Sends one transaction as the owner's main key and resolves once it is included. Rejects if it fails. */
    send: (calls: Call[]) => Promise<Hex>
    /** Access keys whose permission the owner signed but that were never used. The chain can't list these. */
    unusedKeys?: Address[] | undefined
    /** Give up after this many rounds. */
    maxRounds?: number | undefined
    onAction?: ((action: Action, result: { hash: Hex } | { error: unknown }) => void) | undefined
  }

export type StopResult = {
  snapshot: Snapshot
  /** True when nothing is left to shut: only closing sessions, if any, remain. */
  complete: boolean
  rounds: number
  done: { route: string; does: string; hash: Hex }[]
  failed: { route: string; does: string; error: string }[]
}

/** Shuts every route, re-reading the chain after each round so that a race or a sabotage attempt is caught. */
export async function stop(options: StopOptions): Promise<StopResult> {
  const { client, send } = options
  const scanner = new Scanner(client, options)
  const done: StopResult['done'] = []
  let failed: StopResult['failed'] = []
  let snapshot = await scanner.snapshot(undefined, { amounts: false })
  let unused = await openUnusedKeys(client, snapshot, options.unusedKeys ?? [])
  const maxRounds = options.maxRounds ?? 10
  let round = 0
  for (; round < maxRounds; round++) {
    const actions = [...unused.map((id) => burnUnusedKey(id, snapshot.block.timestamp)), ...plan(snapshot, options)]
    if (actions.length === 0) break
    failed = []
    await mapLanes(actions, async (action) => {
      try {
        const hash = await send(action.calls)
        done.push({ route: action.route, does: action.does, hash })
        options.onAction?.(action, { hash })
      } catch (error: any) {
        failed.push({ route: action.route, does: action.does, error: String(error?.shortMessage ?? error?.message ?? error).split('\n')[0]! })
        options.onAction?.(action, { error })
      }
    })
    // Fresh reads decide what is still open. A failed action whose route vanished on its own needs nothing.
    snapshot = await scanner.snapshot(undefined, { amounts: false })
    unused = await openUnusedKeys(client, snapshot, options.unusedKeys ?? [])
  }
  // Whatever could not be shut is reported with amounts.
  if (snapshot.routes.some((route) => route.kind !== 'session')) snapshot = await scanner.snapshot()
  const complete = unused.length === 0 && plan(snapshot, options).length === 0
  return { snapshot, complete, rounds: round, done, failed: complete ? [] : failed }
}

/** Of the declared unused keys, those the chain would still accept. Registered ones are handled as ordinary keys. */
async function openUnusedKeys(client: Client, snapshot: Snapshot, ids: Address[]): Promise<Address[]> {
  const open: Address[] = []
  for (const id of ids) {
    const info: any = await client.readContract({
      address: Addresses.accountKeychain,
      abi: Abis.accountKeychain,
      functionName: 'getKey',
      args: [snapshot.owner, id],
      blockNumber: snapshot.block.number,
    })
    if (!info.isRevoked && BigInt(info.expiry) === 0n) open.push(id)
  }
  return open
}
