// The loss limit, as pure arithmetic over a snapshot. This is the part that proof/OffSwitch.lean proves.
import type { Address } from 'viem'
import { CLOSE_GRACE_SECONDS, PRICE_SCALE } from './chain.ts'
import type { Route, Snapshot } from './scan.ts'

export type Exposure = {
  token: Address
  /** Most that can still leave through this route, in base units. */
  atMost: bigint
  /** True when the route has no fixed ceiling, such as an unlimited key or allowance: it can also take money that arrives later. */
  openEnded: boolean
}

/** What one route can still pay out, ignoring every other route. */
export function exposure(route: Route, balances: Record<string, bigint>): Exposure[] {
  const held = (token: string) => balances[token.toLowerCase()] ?? 0n
  switch (route.kind) {
    case 'session':
      // Only the seller can be paid, and only the part of the deposit it has not collected.
      return [{ token: route.token, atMost: route.deposit - route.settled, openEnded: false }]
    case 'allowance': {
      const unlimited = route.amount >= 2n ** 255n
      return [{ token: route.token, atMost: unlimited ? held(route.token) : route.amount, openEnded: unlimited }]
    }
    case 'key':
      return route.limits
        .filter((l) => l.remaining === null || l.remaining > 0n || l.renews)
        .map((l) => ({
          token: l.token,
          atMost: l.remaining === null ? held(l.token) : l.remaining < held(l.token) ? l.remaining : held(l.token),
          // Even a one-off limit can be spent from money that arrives later, but never past the limit.
          openEnded: l.remaining === null || l.renews || l.remaining > held(l.token),
        }))
    case 'order': {
      // A bid can buy a worthless token at full price, so everything locked in the order counts.
      const locked = route.isBid ? (route.remaining * (PRICE_SCALE + BigInt(route.tick)) + PRICE_SCALE - 1n) / PRICE_SCALE : route.remaining
      return [{ token: route.isBid ? route.quote : route.base, atMost: locked, openEnded: false }]
    }
    case 'receivePolicy':
      return [] // takes future income, not money the account has now; reported through `openEnded`
  }
}

export type Bound = {
  /** Most that can still leave, per token. Meaningful as a hard ceiling only when `openEnded` is empty. */
  atMost: Record<string, bigint>
  /** Routes without a fixed ceiling. Empty after a complete stop. */
  openEnded: Route[]
  /** Unix time from which the owner can withdraw everything left in closing sessions; null if a session has no close request. */
  withdrawableFrom: number | null
}

export function bound(snapshot: Pick<Snapshot, 'routes' | 'balances'>): Bound {
  const atMost: Record<string, bigint> = {}
  const openEnded: Route[] = []
  let withdrawableFrom: number | null = 0
  for (const route of snapshot.routes) {
    const parts = exposure(route, snapshot.balances)
    for (const part of parts) {
      const token = part.token.toLowerCase()
      atMost[token] = (atMost[token] ?? 0n) + part.atMost
    }
    if (route.kind === 'receivePolicy' || route.kind === 'key' || parts.some((p) => p.openEnded)) openEnded.push(route)
    if (route.kind === 'session') {
      if (route.closeRequestedAt === 0) withdrawableFrom = null
      else if (withdrawableFrom !== null) withdrawableFrom = Math.max(withdrawableFrom, route.closeRequestedAt + CLOSE_GRACE_SECONDS)
    }
  }
  return { atMost, openEnded, withdrawableFrom }
}
