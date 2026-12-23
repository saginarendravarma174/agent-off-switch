// Addresses, event definitions and paged log reading. No decisions are made here.
import { type Address, type Hex, getAbiItem, parseAbi } from 'viem'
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
  'struct Channel { address payer; address payee; address token; address authorizedSigner; uint128 deposit; uint128 settled; uint64 closeRequestedAt; bool finalized; }',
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

/** Any viem client with public actions. Kept loose so it works with every transport and chain type. */
export type Client = any

/** Reads logs over any range, split into pages the public RPC accepts. */
export async function readLogs(
  client: Client,
  query: { event: any; args?: Record<string, unknown>; address?: Address | undefined },
  fromBlock: bigint,
  toBlock: bigint,
  page: bigint = LOG_PAGE,
): Promise<any[]> {
  const ranges: [bigint, bigint][] = []
  for (let from = fromBlock; from <= toBlock; from += page) ranges.push([from, from + page - 1n < toBlock ? from + page - 1n : toBlock])
  const out: any[] = []
  const lanes = 8
  for (let i = 0; i < ranges.length; i += lanes) {
    const pages = await Promise.all(
      ranges.slice(i, i + lanes).map(([from, to]) => client.getLogs({ ...query, strict: true, fromBlock: from, toBlock: to })),
    )
    out.push(...pages.flat())
  }
  return out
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
