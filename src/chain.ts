// Addresses, event definitions and paged log reading. No decisions are made here.
import { type Address, type Hex, formatLog, getAbiItem, numberToHex, pad, parseAbi, parseEventLogs, toEventSelector } from 'viem'
import { Abis, Addresses } from 'viem/tempo'

export { Abis, Addresses }

/** Seconds between a payer's close request and the moment it may withdraw. */
export const CLOSE_GRACE_SECONDS = 15 * 60
/** Widest log query the public Tempo RPC accepts. */
export const LOG_PAGE = 100_000n
/** DEX price scale: price = (PRICE_SCALE + tick) / PRICE_SCALE. */
export const PRICE_SCALE = 100_000n

/** Contract-backed session escrows that predate the built-in one ("v1" in the MPP session spec). */
export const legacyEscrow: Record<number, Address> = {
  4217: '0x33b901018174DDabE4841042ab76ba85D4e24f25',
  42431: '0xe1c4d3dce17bc111181ddf716f75bae49e61a336',
}

export const legacyAbi = parseAbi([
  // Field order of the deployed contract. The interface printed in the MPP session spec lists the same fields in another order.
  'struct Channel { bool finalized; uint64 closeRequestedAt; address payer; address payee; address token; address authorizedSigner; uint128 deposit; uint128 settled; }',
  'function getChannel(bytes32 channelId) view returns (Channel)',
  'function requestClose(bytes32 channelId)',
  'function withdraw(bytes32 channelId)',
  'event ChannelOpened(bytes32 indexed channelId, address indexed payer, address indexed payee, address token, address authorizedSigner, bytes32 salt, uint256 deposit)',
  'event Settled(bytes32 indexed channelId, address indexed payer, address indexed payee, uint256 cumulativeAmount, uint256 deltaPaid, uint256 newSettled)',
  'event ChannelClosed(bytes32 indexed channelId, address indexed payer, address indexed payee, uint256 settledToPayee, uint256 refundedToPayer)',
])

const event = (abi: any, name: string): any => getAbiItem({ abi, name } as any)
export const events = {
  channelOpened: event(Abis.tip20ChannelReserve, 'ChannelOpened'),
  channelSettled: event(Abis.tip20ChannelReserve, 'Settled'),
  channelClosed: event(Abis.tip20ChannelReserve, 'ChannelClosed'),
  legacyOpened: event(legacyAbi, 'ChannelOpened'),
  legacySettled: event(legacyAbi, 'Settled'),
  legacyClosed: event(legacyAbi, 'ChannelClosed'),
  keyAuthorized: event(Abis.accountKeychain, 'KeyAuthorized'),
  adminKeyAuthorized: event(Abis.accountKeychain, 'AdminKeyAuthorized'),
  approval: event(Abis.tip20, 'Approval'),
  transfer: event(Abis.tip20, 'Transfer'),
  receivePolicyUpdated: event(Abis.tip403Registry, 'ReceivePolicyUpdated'),
  orderPlaced: event(Abis.stablecoinDex, 'OrderPlaced'),
  orderFlipped: event(Abis.stablecoinDex, 'OrderFlipped'),
}

/**
 * Tempo's built-in tokens (TIP-20) all start with this. Their code is the chain's own, so their events and answers can be
 * believed. Any other token is a contract someone wrote, which can claim allowances that do not exist or never clear.
 */
const TIP20_PREFIX = '0x20c000000000000000000000'
export const isTip20 = (token: string) => token.toLowerCase().startsWith(TIP20_PREFIX)

/** Any viem client with public actions. Kept loose so it works with every transport and chain type. */
export type Client = any

/** How many requests or transactions are in flight at once. */
export const LANES = 24
/** Maps over a list with a limited number of calls at a time. Starts them in order and keeps the order of the results. */
export async function mapLanes<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(LANES, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await run(items[i]!)
      }
    }),
  )
  return out
}
/** A refused range is halved down to this size before the error counts. */
const SMALLEST_PAGE = 1_000n
/**
 * Calls `read` for every page of a block range, a few at a time, and joins the results in order. Public nodes refuse
 * some busy ranges whatever the page size, so a failing page is halved and read again. It never skips a block:
 * a small page that still fails throws. `last` tells `read` that no smaller page will be tried.
 */
async function paged(fromBlock: bigint, toBlock: bigint, page: bigint, read: (from: bigint, to: bigint, last: boolean) => Promise<any[]>): Promise<any[]> {
  const split = async (from: bigint, to: bigint): Promise<any[]> => {
    const last = to - from < SMALLEST_PAGE
    try {
      return await read(from, to, last)
    } catch (error) {
      if (last) throw error
      const middle = from + (to - from) / 2n
      return [...(await split(from, middle)), ...(await split(middle + 1n, to))]
    }
  }
  const pages: bigint[] = []
  for (let from = fromBlock; from <= toBlock; from += page) pages.push(from)
  const found = await mapLanes(pages, (from) => split(from, from + page - 1n < toBlock ? from + page - 1n : toBlock))
  return found.flat()
}

/** Reads one event over any range, split into pages the public RPC accepts. */
export const readLogs = (
  client: Client,
  query: { event: any; args?: Record<string, unknown>; address?: Address | undefined },
  fromBlock: bigint,
  toBlock: bigint,
): Promise<any[]> => paged(fromBlock, toBlock, LOG_PAGE, (from, to) => client.getLogs({ ...query, strict: true, fromBlock: from, toBlock: to }))

/** Reads several events that all name `account` as their first or second indexed field, in one query per page. */
export async function readAccountLogs(client: Client, abi: any[], account: Address, position: 1 | 2, fromBlock: bigint, toBlock: bigint, page: bigint): Promise<any[]> {
  const topics = [[...new Set(abi.map((e) => toEventSelector(e)))], ...(position === 2 ? [null] : []), pad(account)]
  const logs = await paged(fromBlock, toBlock, page, (from, to, last) =>
    client.request({ method: 'eth_getLogs', params: [{ topics, fromBlock: numberToHex(from), toBlock: numberToHex(to) }] }, last ? {} : { retryCount: 0 }),
  )
  return parseEventLogs({ abi, logs: logs.map((l) => formatLog(l)), strict: true }) as any[]
}

/** The access key that signed a transaction, or undefined when the account's own key signed it. */
export async function signingKey(client: Client, hash: Hex): Promise<Address | undefined> {
  const tx = await client.request({ method: 'eth_getTransactionByHash', params: [hash] })
  if (!tx) throw new Error('transaction not found: ' + hash)
  const id = tx.signature?.keyId
  return typeof id === 'string' ? (id.toLowerCase() as Address) : undefined
}

export const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
export const lower = (a: string) => a.toLowerCase() as Address
