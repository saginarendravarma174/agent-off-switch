// Helpers for the x402 experiments. They run on a local EVM chain (Foundry's anvil) with the real contract code of
// x402's batch-settlement channel and of the auth-capture escrow, built from the commits named in contracts.json.
import { readFileSync } from 'node:fs'
import { type Address, type Hex, createClient, encodeAbiParameters, http, parseAbi, publicActions, testActions, walletActions } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { foundry } from 'viem/chains'
import { type ChannelConfig, x402Abi } from '../../src/x402.ts'
import type { Call } from '../../src/stop.ts'

export const RPC = process.env.X402_RPC_URL ?? 'http://127.0.0.1:8546'
const options = { chain: foundry, transport: http(RPC), pollingInterval: 50 }
export const pub: any = createClient(options).extend(publicActions).extend(testActions({ mode: 'anvil' }))
if ((await pub.getChainId()) !== foundry.id) throw new Error('the x402 lab only runs on a local anvil chain')

export const usd = (n: number) => BigInt(Math.round(n * 1e6))
export type Acct = ReturnType<typeof privateKeyToAccount>
export const clientFor = (account: Acct): any => createClient({ account, ...options }).extend(publicActions).extend(walletActions)

const bytecode: Record<string, Hex> = JSON.parse(readFileSync(new URL('./contracts.json', import.meta.url), 'utf8'))
const labAbi = parseAbi([
  'struct ChannelConfig { address payer; address payerAuthorizer; address receiver; address receiverAuthorizer; address token; uint40 withdrawDelay; bytes32 salt; }',
  'struct Voucher { ChannelConfig channel; uint128 maxClaimableAmount; }',
  'struct VoucherClaim { Voucher voucher; bytes signature; uint128 totalClaimed; }',
  'struct PaymentInfo { address operator; address payer; address receiver; address token; uint120 maxAmount; uint48 preApprovalExpiry; uint48 authorizationExpiry; uint48 refundExpiry; uint16 minFeeBps; uint16 maxFeeBps; address feeReceiver; uint256 salt; }',
  'constructor(string name, string symbol, uint8 decimals)',
  'function mint(address to, uint256 amount)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function getChannelId(ChannelConfig config) view returns (bytes32)',
  'function deposit(ChannelConfig config, uint128 amount, address collector, bytes collectorData)',
  'function claim(VoucherClaim[] voucherClaims)',
  'function settle(address receiver, address token)',
  'function refund(ChannelConfig config, uint128 amount)',
  'function authorize(PaymentInfo paymentInfo, uint256 amount, address tokenCollector, bytes collectorData)',
  'function capture(PaymentInfo paymentInfo, uint256 amount, uint256 feeAmount, address feeReceiver)',
  'error ClaimExceedsBalance()',
  'error WithdrawalAlreadyPending()',
  'error AfterAuthorizationExpiry(uint48 timestamp, uint48 expiry)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
])
export const abi = [...x402Abi, ...labAbi] as any

export async function newAccount(): Promise<Acct> {
  const account = privateKeyToAccount(generatePrivateKey())
  await pub.setBalance({ address: account.address, value: 10n ** 18n })
  return account
}
/** Sends one call and waits for it. Throws with the contract's own error name if it fails. */
export async function write(as: Acct, address: Address, functionName: string, args: unknown[]): Promise<Hex> {
  const client = clientFor(as)
  const hash = await client.writeContract({ address, abi, functionName, args })
  const receipt = await client.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('reverted: ' + hash)
  return hash
}
/** The `send` that the off switch needs: the owner's calls, in order. */
export const sender = (owner: Acct) => async (calls: Call[]): Promise<Hex> => {
  const client = clientFor(owner)
  let hash: Hex = '0x'
  for (const call of calls) {
    hash = await client.sendTransaction(call)
    if ((await client.waitForTransactionReceipt({ hash })).status !== 'success') throw new Error('reverted: ' + hash)
  }
  return hash
}
async function deploy(as: Acct, name: string, types: string[] = [], values: unknown[] = []): Promise<Address> {
  const client = clientFor(as)
  const args = encodeAbiParameters(types.map((type) => ({ type })), values).slice(2)
  const hash = await client.sendTransaction({ data: (bytecode[name] + args) as Hex })
  return (await client.waitForTransactionReceipt({ hash })).contractAddress
}

const deployer = await newAccount()
export const token = await deploy(deployer, 'MockERC3009Token', ['string', 'string', 'uint8'], ['Test dollar', 'TUSD', 6])
export const settlement = await deploy(deployer, 'x402BatchSettlement')
const depositCollector = await deploy(deployer, 'ERC3009DepositCollector', ['address'], [settlement])
export const holds = await deploy(deployer, 'AuthCaptureEscrow')
const paymentCollector = await deploy(deployer, 'ERC3009PaymentCollector', ['address', 'address'], [holds, deployer.address])
/** What every scan in the lab is told: this token counts, and these are the escrows. */
export const scope = { tokens: [token], batchSettlement: settlement, authCaptureEscrows: [holds] }

export const mint = (to: Address, amount: bigint) => write(deployer, token, 'mint', [to, amount])
export const balance = (who: Address): Promise<bigint> => pub.readContract({ address: token, abi, functionName: 'balanceOf', args: [who] })
export const now = async () => Number((await pub.getBlock()).timestamp)
/** Moves the chain's clock forward. */
export async function wait(seconds: number) {
  await pub.increaseTime({ seconds })
  await pub.mine({ blocks: 1 })
}

let salt = 0n
/** Opens a prepaid channel the way a seller's facilitator would. The test token moves money without checking a signature. */
export async function openChannel(a: { payer: Address; authorizer: Address; receiver: Acct; deposit: bigint; delay?: number }): Promise<{ config: ChannelConfig; channelId: Hex }> {
  const config: ChannelConfig = {
    payer: a.payer,
    payerAuthorizer: a.authorizer,
    receiver: a.receiver.address,
    receiverAuthorizer: a.receiver.address,
    token,
    withdrawDelay: a.delay ?? 900,
    salt: `0x${(++salt).toString(16).padStart(64, '0')}`,
  }
  const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }], [0n, 2n ** 48n, salt, '0x'])
  await write(a.receiver, settlement, 'deposit', [config, a.deposit, depositCollector, data])
  const channelId = await pub.readContract({ address: settlement, abi, functionName: 'getChannelId', args: [config] })
  return { config, channelId }
}
/** An IOU: the voucher key promises the seller up to `upTo` in total. The seller then claims it. */
export async function claim(signer: Acct, receiver: Acct, channel: { config: ChannelConfig; channelId: Hex }, upTo: bigint) {
  const signature = await signer.signTypedData({
    domain: { name: 'x402 Batch Settlement', version: '1', chainId: foundry.id, verifyingContract: settlement },
    types: { Voucher: [{ name: 'channelId', type: 'bytes32' }, { name: 'maxClaimableAmount', type: 'uint128' }] },
    primaryType: 'Voucher',
    message: { channelId: channel.channelId, maxClaimableAmount: upTo },
  })
  await write(receiver, settlement, 'claim', [[{ voucher: { channel: channel.config, maxClaimableAmount: upTo }, signature, totalClaimed: upTo }]])
  await write(receiver, settlement, 'settle', [receiver.address, token])
}
/** Places a hold on the payer's money for `receiver`, which `operator` can take until `expiry`. */
export async function hold(a: { payer: Address; operator: Acct; receiver: Address; amount: bigint; expiry: number }) {
  const info = {
    operator: a.operator.address, payer: a.payer, receiver: a.receiver, token, maxAmount: a.amount,
    preApprovalExpiry: a.expiry, authorizationExpiry: a.expiry, refundExpiry: a.expiry + 3600,
    minFeeBps: 0, maxFeeBps: 0, feeReceiver: '0x0000000000000000000000000000000000000000' as Address, salt: ++salt,
  }
  await write(a.operator, holds, 'authorize', [info, a.amount, paymentCollector, '0x'])
  return info
}
/** Whether a call fails, and with which contract error. */
export async function refused(run: () => Promise<unknown>): Promise<string | false> {
  try {
    await run()
    return false
  } catch (error: any) {
    for (let e = error; e; e = e.cause) if (e.data?.errorName) return e.data.errorName
    return String(error?.shortMessage ?? error?.message ?? error).split('\n')[0]!
  }
}
