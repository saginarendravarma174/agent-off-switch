// Small helpers for running experiments against a local Tempo node.
import { type Address, type Hex, createClient, decodeErrorResult, encodeFunctionData, http, parseEventLogs, publicActions, walletActions } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { tempoLocalnet, tempoModerato } from 'viem/chains'
import { Abis, Account, Actions, Addresses } from 'viem/tempo'

export const RPC = process.env.TEMPO_RPC_URL ?? 'http://127.0.0.1:8545'
export const PATH = Addresses.pathUsd as Address
export const usd = (n: number) => BigInt(Math.round(n * 1e6))
export const show = (n: bigint) => '$' + (Number(n) / 1e6).toFixed(2)

// A local node, or the public test network (play money only). Never mainnet.
const chainId = await createClient({ transport: http(RPC) }).extend(publicActions).getChainId()
const network = [tempoLocalnet, tempoModerato].find((c) => c.id === chainId)
if (!network) throw new Error(`chain ${chainId} is not a Tempo test network`)
export const chain = (network as any).extend({ feeToken: PATH })
export const pub: any = createClient({ chain, transport: http(RPC), pollingInterval: 100 }).extend(publicActions)
/** Accounts made in this run can't have older history, so scans can start here. */
export const startBlock: bigint = await pub.getBlockNumber()

export type Acct = any
export const newAccount = (): Acct => Account.fromSecp256k1(generatePrivateKey())
export const newKeyFor = (parent: Acct, keyAuthorization?: any): Acct =>
  Account.fromSecp256k1(generatePrivateKey(), { access: parent, keyAuthorization })

export const clientFor = (account: Acct): any =>
  createClient({ account, chain, transport: http(RPC), pollingInterval: 100 }).extend(publicActions).extend(walletActions)

export const fund = (address: Address) => (Actions.faucet as any).fundSync(pub, { account: address })

/** Sends calls as `account` and returns the receipt. Throws if it did not succeed. */
export async function send(account: Acct, calls: any[], extra: any = {}): Promise<any> {
  const receipt = await clientFor(account).sendTransactionSync({ calls, feeToken: PATH, ...extra })
  if (receipt.status !== 'success') throw new Error('reverted: ' + receipt.transactionHash)
  return receipt
}

export const call = (to: Address, abi: any, functionName: string, args: any[]) => ({ to, data: encodeFunctionData({ abi, functionName, args }) })

export const balance = (who: Address, token = PATH): Promise<bigint> =>
  pub.readContract({ address: token, abi: Abis.tip20, functionName: 'balanceOf', args: [who] })

export async function openChannel(as: Acct, a: { payee: Address; deposit: bigint; authorizedSigner?: Address }) {
  const r = await (Actions.channel as any).openSync(clientFor(as), { token: PATH, feeToken: PATH, ...a })
  const { payer, payee, operator, token, salt, authorizedSigner, expiringNonceHash, channelId } = r
  return { payer, payee, operator, token, salt, authorizedSigner, expiringNonceHash, channelId }
}

export const voucher = (signer: Acct, channel: any, cumulativeAmount: bigint): Promise<Hex> =>
  (Actions.channel as any).signVoucher(pub, { account: signer, channel, cumulativeAmount })

/** Finds revert data anywhere in a viem error chain and names it. */
export function reason(e: any): string {
  for (let x = e, i = 0; x && i < 12; x = x.cause, i++) {
    const data = typeof x.data === 'string' ? x.data : x.data?.data ?? x.raw
    if (typeof data === 'string' && data.length >= 10) {
      for (const abi of Object.values(Abis) as any[]) {
        if (!Array.isArray(abi)) continue
        try { return decodeErrorResult({ abi, data: data as Hex }).errorName } catch {}
      }
      return 'revert ' + data.slice(0, 10)
    }
  }
  return [e?.shortMessage, e?.details ?? e?.message ?? String(e)].join(' ').replace(/\s+/g, ' ').slice(0, 260)
}
/** Outcome of an attack: did it go through, and if not, why. */
export async function attempt(f: () => Promise<any>): Promise<{ ok: boolean; why?: string }> {
  try {
    await f()
    return { ok: true }
  } catch (e: any) {
    return { ok: false, why: reason(e) }
  }
}
export { Abis, Account, Actions, Addresses, parseEventLogs }
