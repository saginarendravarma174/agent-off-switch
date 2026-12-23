// The seller side. A close request on the chain is the real stop signal: it is signed by the payer and can't be
// faked. The HTTP notice only says "look at the chain now", so it needs no signature and carries no authority.
import type { Address, Hex } from 'viem'
import { Abis, Addresses, type Client } from './chain.ts'
import type { Snapshot } from './scan.ts'

export const STOP_PATH = '/.well-known/mpp-stop'
const MAX_CHANNELS = 100

export type StopNotice = { chainId: number; channelIds: Hex[] }
export type StopAnswer = { channelId: Hex; outcome: string }

export type StopEndpointOptions = {
  client: Client
  /** Collects what was delivered and closes the session. `mppxClose` does this for sellers that use mppx. */
  close: (channelId: Hex) => Promise<string>
}

export type MppxCloseOptions = {
  /** `tempo.session.superviseCloses` from `mppx/server`. */
  superviseCloses: (parameters: any) => Promise<{ channels: { channelId: Hex; outcome: string }[] }>
  /** The same store the session handler uses. */
  store: any
  /** A viem client that signs as the payee or operator. */
  client: Client
  feeToken?: Address | undefined
}

/**
 * Closes a session for a seller that uses mppx. `superviseCloses` collects unpaid work, but leaves the session open
 * when there is nothing left to collect, so the payer's refund stays exposed for the whole 15 minutes. This also
 * closes that kind, at the amount already collected, which needs no IOU.
 */
export function mppxClose({ superviseCloses, store, client, feeToken }: MppxCloseOptions): StopEndpointOptions['close'] {
  return async (channelId) => {
    const fee = feeToken ? { feeToken } : {}
    const { channels } = await superviseCloses({ client, account: client.account, store, channelIds: [channelId], ...fee })
    const outcome = channels[0]?.outcome ?? 'missing'
    if (outcome !== 'closing') return outcome
    const session = await store.get(channelId)
    const state = await client.readContract({
      address: Addresses.tip20ChannelReserve,
      abi: Abis.tip20ChannelReserve,
      functionName: 'getChannelState',
      args: [channelId],
    })
    const settled = BigInt(state.settled)
    // `closing` can also mean that another close is on its way, so never give up work that is still unpaid.
    if (!session?.descriptor || BigInt(session.spent) > settled || BigInt(state.deposit) === 0n) return outcome
    const receipt = await client.writeContractSync({
      address: Addresses.tip20ChannelReserve,
      abi: Abis.tip20ChannelReserve,
      functionName: 'close',
      args: [session.descriptor, settled, settled, '0x'],
      ...fee,
    })
    return receipt.status === 'success' ? 'closed' : 'failed'
  }
}

/** Handles `POST /.well-known/mpp-stop`. Acts only on sessions whose payer has asked, on the chain, to close. */
export function stopEndpoint({ client, close }: StopEndpointOptions): (request: Request) => Promise<Response> {
  const running = new Map<Hex, Promise<string>>()
  return async (request) => {
    const notice = (await request.json().catch(() => null)) as StopNotice | null
    const ids = notice?.channelIds
    if (request.method !== 'POST' || !Array.isArray(ids) || ids.length === 0 || ids.length > MAX_CHANNELS || !ids.every((id) => /^0x[0-9a-f]{64}$/.test(id)))
      return Response.json({ error: 'expected { chainId, channelIds: [0x...] }' }, { status: 400 })
    if (notice!.chainId !== (await client.getChainId())) return Response.json({ error: 'different chain' }, { status: 400 })
    const states: any[] = await client.readContract({
      address: Addresses.tip20ChannelReserve,
      abi: Abis.tip20ChannelReserve,
      functionName: 'getChannelStatesBatch',
      args: [ids],
    })
    const answers: StopAnswer[] = await Promise.all(
      ids.map(async (channelId, i) => {
        if (BigInt(states[i].deposit) === 0n) return { channelId, outcome: 'closed' }
        if (Number(states[i].closeRequestedAt) === 0) return { channelId, outcome: 'no close request on the chain' }
        // Repeated notices share one close.
        if (!running.has(channelId)) running.set(channelId, close(channelId).finally(() => running.delete(channelId)))
        return { channelId, outcome: await running.get(channelId)!.catch(() => 'failed') }
      }),
    )
    return Response.json({ sessions: answers })
  }
}

/** Tells sellers to look at the chain. Send it after `stop`. `sellers` maps a payee address to the seller's base URL. */
export async function notifySellers(snapshot: Snapshot, sellers: Record<string, string>, fetcher: typeof fetch = fetch) {
  const urls = Object.fromEntries(Object.entries(sellers).map(([payee, url]) => [payee.toLowerCase(), url]))
  const byUrl = new Map<string, Hex[]>()
  const unreachable: Hex[] = []
  for (const route of snapshot.routes) {
    if (route.kind !== 'session' || route.closeRequestedAt === 0) continue
    const url = urls[route.payee]
    if (!url) unreachable.push(route.channelId)
    else byUrl.set(url, [...(byUrl.get(url) ?? []), route.channelId])
  }
  const answers: StopAnswer[] = []
  await Promise.all(
    [...byUrl].map(async ([url, ids]) => {
      for (let i = 0; i < ids.length; i += MAX_CHANNELS) {
        const part = ids.slice(i, i + MAX_CHANNELS)
        const got = await fetcher(new URL(STOP_PATH, url), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chainId: snapshot.chainId, channelIds: part } satisfies StopNotice),
          signal: AbortSignal.timeout(15_000),
        })
          .then(async (r) => (r.ok ? ((await r.json()) as { sessions: StopAnswer[] }).sessions : []))
          .catch(() => [] as StopAnswer[])
        for (const channelId of part) answers.push({ channelId, outcome: got.find((a) => a.channelId === channelId)?.outcome ?? 'no answer' })
      }
    }),
  )
  // Sellers without a notice address still see the close request on the chain.
  return { answers, unreachable }
}
