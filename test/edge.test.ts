import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { parseAbi } from 'viem'
import * as n from '../lab/net.ts'
import { legacyEscrow } from '../src/chain.ts'
import { audit, makeReceipt, verifyReceipt } from '../src/receipt.ts'
import { type Call, stop } from '../src/stop.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
const tok = (fn: string, args: any[]) => n.call(PATH, Abis.tip20, fn, args)
const token = PATH.toLowerCase()

const legacyWrites = parseAbi([
  'function open(address payee, address token, uint128 deposit, bytes32 salt, address authorizedSigner) returns (bytes32)',
  'function settle(bytes32 channelId, uint128 cumulativeAmount, bytes signature)',
])
/** A local node has no contract-backed escrow, so tests there use the stand-in. The public test network has the real one. */
async function deploy(from: any, name: string) {
  const solc = createRequire(import.meta.url)('solc')
  const source = readFileSync(new URL(`../lab/${name}.sol`, import.meta.url), 'utf8')
  const out = JSON.parse(solc.compile(JSON.stringify({ language: 'Solidity', sources: { a: { content: source } }, settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'paris', viaIR: true, outputSelection: { '*': { '*': ['abi', 'evm.bytecode'] } } } })))
  const contract = out.contracts?.a?.[name]
  assert.ok(contract, JSON.stringify(out.errors))
  return (await n.clientFor(from).sendTransactionSync({ data: '0x' + contract.evm.bytecode.object, feeToken: PATH })).contractAddress
}

test('older contract-backed sessions are found, closed and counted', async () => {
  const owner = n.newAccount(), seller = n.newAccount(), agent = n.newAccount()
  await n.fund(owner.address); await n.fund(seller.address)
  const escrow = legacyEscrow[n.chain.id] ?? (await deploy(seller, 'LegacyEscrow'))
  await n.send(owner, [tok('approve', [escrow, usd(100)]), n.call(escrow, legacyWrites, 'open', [seller.address, PATH, usd(12), '0x' + '01'.repeat(32), agent.address])])
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, legacyEscrow: escrow, send: async (calls: Call[]) => (await n.send(owner, calls, { nonceKey: 'expiring' })).transactionHash })
  assert.equal(result.complete, true, JSON.stringify(result.failed))
  assert.deepEqual(result.done.map((d) => d.does).sort(), ['ask to close session', 'cancel allowance'])
  const receipt = makeReceipt(result.snapshot, { legacyEscrow: escrow })
  assert.equal(receipt.atMost[token], usd(12).toString())
  assert.equal((await verifyReceipt(n.pub, receipt)).ok, true)
  const id = (receipt.routes[0] as any).channelId
  const signature = await agent.signTypedData({
    domain: { name: 'Tempo Stream Channel', version: '1', chainId: n.chain.id, verifyingContract: escrow },
    types: { Voucher: [{ name: 'channelId', type: 'bytes32' }, { name: 'cumulativeAmount', type: 'uint128' }] },
    primaryType: 'Voucher',
    message: { channelId: id, cumulativeAmount: usd(12) },
  })
  await n.send(seller, [n.call(escrow, legacyWrites, 'settle', [id, usd(12), signature])])
  const after = await audit(n.pub, receipt)
  assert.equal(after.left[token], usd(12))
  assert.equal(after.withinLimit, true)
})

test('an owner whose account was emptied can still stop, with someone else paying the fees', async () => {
  const owner = n.newAccount(), helper = n.newAccount(), thief = n.newAccount(), seller = n.newAccount()
  await Promise.all([owner, helper].map((a) => n.fund(a.address)))
  const agent = n.newKeyFor(owner)
  await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, feeToken: PATH })
  await n.openChannel(agent, { payee: seller.address, deposit: usd(10), authorizedSigner: agent.accessKeyAddress })
  // Empty every token the account could pay fees with, leaving less than one fee.
  const alpha = '0x20c0000000000000000000000000000000000001'
  const held = await n.balance(owner.address, alpha as any)
  if (held > 0n) await n.send(agent, [n.call(alpha as any, Abis.tip20, 'transfer', [thief.address, held])])
  await n.fund(thief.address)
  await n.send(agent, [tok('approve', [thief.address, 2n ** 256n - 1n])])
  await n.send(thief, [tok('transferFrom', [owner.address, thief.address, await n.balance(owner.address)])])
  assert.equal(await n.balance(owner.address), 0n)
  const alone = await n.attempt(() => n.send(owner, [n.call(Addresses.accountKeychain, Abis.accountKeychain, 'revokeKey', [agent.accessKeyAddress])]))
  assert.equal(alone.ok, false, 'with nothing left, the owner cannot pay its own fee')
  const send = async (calls: Call[]) => (await n.send(owner, calls, { nonceKey: 'expiring', feePayer: helper })).transactionHash
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send })
  assert.equal(result.complete, true, JSON.stringify(result.failed))
  assert.equal(makeReceipt(result.snapshot).atMost[token], usd(10).toString())
})

test('moving to new owners cancels every permission the old main key ever signed', async () => {
  const owner = n.newAccount(), thief = n.newAccount()
  await n.fund(owner.address)
  const unused = n.newKeyFor(owner)
  const permission = await (Actions.accessKey as any).signAuthorization(n.clientFor(owner), { accessKey: unused })
  const x = n.newAccount()
  await (Actions.accounts as any).upgradeSync(n.clientFor(owner), { owners: [x], threshold: 1, feeToken: PATH })
  const late = await n.attempt(() => n.send(unused, [tok('transfer', [thief.address, usd(1)])], { keyAuthorization: permission }))
  assert.equal(late.ok, false)
  assert.match(late.why!, /retired/i)
})

test('a thief can not hold up the stop with fake tokens or a flood of allowances', async () => {
  const owner = n.newAccount(), thief = n.newAccount(), seller = n.newAccount()
  await Promise.all([owner, thief].map((a) => n.fund(a.address)))
  const agent = n.newKeyFor(owner)
  await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, feeToken: PATH })
  await n.openChannel(agent, { payee: seller.address, deposit: usd(10), authorizedSigner: agent.accessKeyAddress })
  const fake = await deploy(thief, 'LyingToken')
  await n.send(thief, [n.call(fake, parseAbi(['function claim(address owner, uint160 count)']), 'claim', [owner.address, 300n])])
  for (let k = 0; k < 4; k++)
    await n.send(agent, Array.from({ length: 30 }, (_, i) => tok('approve', ['0x' + (k * 30 + i + 1).toString(16).padStart(40, 'a'), usd(1)])))
  const sent: Call[][] = []
  const send = async (calls: Call[]) => {
    sent.push(calls)
    return (await n.send(owner, calls, { nonceKey: 'expiring' })).transactionHash
  }
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send })
  assert.equal(result.complete, true, JSON.stringify(result.failed.slice(0, 3)))
  assert.equal(sent[0]![0]!.to.toLowerCase(), Addresses.accountKeychain.toLowerCase(), 'the key goes first, however much else there is')
  assert.equal(sent.length, 8, 'one for the key, six for 120 allowances, one for the session')
  const receipt = makeReceipt(result.snapshot)
  assert.deepEqual(receipt.atMost, { [token]: usd(10).toString() })
  assert.equal((await verifyReceipt(n.pub, receipt, { trustFromBlock: true })).ok, true)
})
