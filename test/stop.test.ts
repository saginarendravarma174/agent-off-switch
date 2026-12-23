// Runs against a real local Tempo node (TEMPO_RPC_URL). See lab/start-node.sh.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as n from '../lab/net.ts'
import { audit, makeReceipt, verifyReceipt } from '../src/receipt.ts'
import { NeedsFullStop, Scanner } from '../src/scan.ts'
import { type Call, stop } from '../src/stop.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
const chan = (fn: string, args: any[]) => n.call(Addresses.tip20ChannelReserve, Abis.tip20ChannelReserve, fn, args)
const tok = (fn: string, args: any[], token = PATH) => n.call(token, Abis.tip20, fn, args)
const reg = (fn: string, args: any[]) => n.call(Addresses.tip403Registry, Abis.tip403Registry, fn, args)
const desc = ({ channelId: _, ...d }: any) => d
const authorize = (owner: any, accessKey: any, limit?: number) =>
  (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey, feeToken: PATH, ...(limit ? { limits: [{ token: PATH, limit: usd(limit) }] } : {}) })
const sender = (owner: any, extra: any = {}) => async (calls: Call[]) => (await n.send(owner, calls, { nonceKey: 'expiring', ...extra })).transactionHash
const people = async (count: number) => {
  const all = Array.from({ length: count }, n.newAccount)
  await Promise.all(all.map((a) => n.fund(a.address)))
  return all
}
const token = PATH.toLowerCase()

test('a full stop shuts every route, and the dead key takes at most what the receipt says', async () => {
  const [owner, honest, crook, thief] = await people(4)
  const agent = n.newKeyFor(owner)
  await authorize(owner, agent)
  const signer = agent.accessKeyAddress
  const a = await n.openChannel(agent, { payee: honest.address, deposit: usd(20), authorizedSigner: signer })
  const b = await n.openChannel(agent, { payee: crook.address, deposit: usd(8), authorizedSigner: signer })
  await n.send(honest, [chan('settle', [desc(a), usd(3), await n.voucher(agent, a, usd(3))])])
  await n.send(agent, [tok('approve', [thief.address, usd(40)]), reg('setReceivePolicy', [0n, 1n, thief.address])])
  const unused = n.newKeyFor(owner)
  const permission = await (Actions.accessKey as any).signAuthorization(n.clientFor(owner), { accessKey: unused })

  const before = makeReceipt(await new Scanner(n.pub, { owner: owner.address, fromBlock: n.startBlock }).snapshot())
  assert.equal(before.complete, false)
  assert.deepEqual(before.routes.map((r) => r.kind).sort(), ['allowance', 'key', 'receivePolicy', 'session', 'session'])

  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send: sender(owner), unusedKeys: [unused.accessKeyAddress] })
  assert.equal(result.complete, true, JSON.stringify(result.failed))
  const receipt = makeReceipt(result.snapshot)
  assert.equal(receipt.complete, true)
  assert.equal(receipt.atMost[token], (usd(17) + usd(8)).toString())
  assert.deepEqual(await verifyReceipt(n.pub, receipt), { ok: true, problems: [] })

  // Everything a thief with the old keys can try.
  const tries = await Promise.all([
    n.attempt(() => n.send(agent, [tok('transfer', [thief.address, 1n])])),
    n.attempt(() => n.send(agent, [chan('topUp', [desc(b), 0n])])),
    n.attempt(() => n.send(thief, [tok('transferFrom', [owner.address, thief.address, 1n])])),
    n.attempt(() => n.send(unused, [tok('transfer', [thief.address, 1n])], { keyAuthorization: permission })),
  ])
  assert.deepEqual(tries.map((t) => t.ok), [false, false, false, false])
  // The dishonest seller works with the thief and takes the whole session. That is the worst case, and the receipt allows for it.
  await n.send(crook, [chan('settle', [desc(b), usd(8), await n.voucher(agent, b, usd(8))])])
  // The honest one closes for the $5 it delivered; the refund goes through because the receive policy was reset.
  await n.send(honest, [chan('close', [desc(a), usd(5), usd(5), await n.voucher(agent, a, usd(5))])])
  const after = await audit(n.pub, receipt)
  assert.equal(after.withinLimit, true)
  assert.equal(after.left[token], usd(2) + usd(8))
  assert.equal(after.sessions.find((s) => s.channelId === a.channelId)!.returned, usd(15))
})

test('a seller closing during the stop does not break it', async () => {
  const [owner, seller] = await people(2)
  const agent = n.newKeyFor(owner)
  await authorize(owner, agent)
  const c = await n.openChannel(agent, { payee: seller.address, deposit: usd(5), authorizedSigner: agent.accessKeyAddress })
  let sabotaged = false
  const send = async (calls: Call[]) => {
    if (!sabotaged) {
      sabotaged = true
      await n.send(seller, [chan('close', [desc(c), 0n, 0n, '0x'])])
    }
    return sender(owner)(calls)
  }
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send })
  assert.equal(result.complete, true)
  assert.deepEqual(makeReceipt(result.snapshot).atMost, {})
})

test('a leftover key that cancels a close is found and shut on the next round', async () => {
  const [owner, seller] = await people(2)
  const spoiler = n.newKeyFor(owner)
  await authorize(owner, spoiler)
  const c = await n.openChannel(owner, { payee: seller.address, deposit: usd(5) })
  let first = true
  const send = async (calls: Call[]) => {
    const isClose = calls[0]!.to.toLowerCase() === Addresses.tip20ChannelReserve.toLowerCase()
    if (first && isClose) {
      first = false
      const hash = await sender(owner)(calls)
      await n.send(spoiler, [chan('topUp', [desc(c), 0n])])
      return hash
    }
    if (first) await new Promise((r) => setTimeout(r, 3000)) // hold the revocation back so the spoiler wins the race
    return sender(owner)(calls)
  }
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send })
  assert.equal(result.complete, true)
  assert.equal(result.rounds, 2)
  assert.notEqual(makeReceipt(result.snapshot).withdrawableFrom, null)
})

test('stopping one agent leaves the others alone', async () => {
  const [owner, seller] = await people(2)
  const bad = n.newKeyFor(owner), good = n.newKeyFor(owner)
  await authorize(owner, bad)
  await authorize(owner, good)
  const c1 = await n.openChannel(bad, { payee: seller.address, deposit: usd(5), authorizedSigner: bad.accessKeyAddress })
  const c2 = await n.openChannel(good, { payee: seller.address, deposit: usd(7), authorizedSigner: good.accessKeyAddress })
  // The bad agent also opens a session that some other key signs for.
  const friend = n.newAccount()
  const c3 = await n.openChannel(bad, { payee: seller.address, deposit: usd(2), authorizedSigner: friend.address })
  await n.send(good, [tok('approve', [seller.address, usd(1)])])
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, agents: [bad.accessKeyAddress], send: sender(owner) })
  assert.equal(result.complete, true)
  assert.deepEqual(result.snapshot.routes.map((r: any) => r.channelId).sort(), [c1.channelId, c3.channelId].sort())
  await n.send(good, [tok('transfer', [seller.address, usd(1)])])
  await n.send(seller, [chan('settle', [desc(c2), usd(1), await n.voucher(good, c2, usd(1))])])
  assert.equal((await verifyReceipt(n.pub, makeReceipt(result.snapshot))).ok, true)
})

test('an exchange order that buys a worthless token is counted in full and cancelled', async () => {
  const [owner, thief] = await people(2)
  const created: any = await (Actions.token as any).createSync(n.clientFor(thief), { name: 'Junk', symbol: 'JUNK', currency: 'USD', quoteToken: PATH, feeToken: PATH })
  await n.send(thief, [n.call(Addresses.stablecoinDex, Abis.stablecoinDex, 'createPair', [created.token])])
  const agent = n.newKeyFor(owner)
  await authorize(owner, agent)
  await n.send(agent, [tok('approve', [Addresses.stablecoinDex, usd(200)]), n.call(Addresses.stablecoinDex, Abis.stablecoinDex, 'place', [created.token, usd(150), true, 0])])
  const before = await new Scanner(n.pub, { owner: owner.address, fromBlock: n.startBlock }).snapshot()
  assert.ok(before.routes.some((r) => r.kind === 'order' && r.isBid && r.remaining === usd(150)))
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send: sender(owner) })
  assert.equal(result.complete, true)
  assert.deepEqual(makeReceipt(result.snapshot).atMost, {})
})

test('new owners can stop sessions the old main key still signs for', async () => {
  const [owner, seller] = await people(2)
  const c = await n.openChannel(owner, { payee: seller.address, deposit: usd(9) })
  const planted = n.newKeyFor(owner)
  await authorize(owner, planted)
  const x = n.newAccount(), y = n.newAccount()
  const upgraded: any = await (Actions.accounts as any).upgradeSync(n.clientFor(owner), { owners: [x, y], threshold: 2, feeToken: PATH })
  assert.ok(upgraded)
  const account = (n.Account as any).fromConfig({ address: owner.address, kind: 'upgraded', owners: [x, y], threshold: 2 })
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send: sender(account, { nonceKey: undefined }), maxRounds: 4 })
  assert.equal(result.complete, true, JSON.stringify(result.failed))
  const receipt = makeReceipt(result.snapshot)
  assert.equal(receipt.atMost[token], usd(9).toString())
  await n.send(seller, [chan('settle', [desc(c), usd(9), await n.voucher(owner, c, usd(9))])])
  assert.equal((await audit(n.pub, receipt)).withinLimit, true)
})

test('an edited receipt, and one that hides a session, are both caught', async () => {
  const [owner, seller] = await people(2)
  await n.openChannel(owner, { payee: seller.address, deposit: usd(4) })
  const snapshot = await new Scanner(n.pub, { owner: owner.address, fromBlock: n.startBlock }).snapshot()
  const receipt = makeReceipt(snapshot)
  assert.equal((await verifyReceipt(n.pub, { ...receipt, atMost: {} })).ok, false)
  const hidden = makeReceipt({ ...snapshot, routes: [] }) // consistent digest, but a lie
  const check = await verifyReceipt(n.pub, hidden)
  assert.equal(check.ok, false)
  assert.ok(check.problems.includes('routes does not match the chain'))
})

test('a receipt that starts late to hide an older route is caught, even if the account looked unused then', async () => {
  const [owner, spender] = await people(2)
  await n.send(owner, [n.call(PATH, Abis.tip20, 'approve', [spender.address, usd(4)])], { nonceKey: 'expiring' })
  assert.equal(await n.pub.getTransactionCount({ address: owner.address }), 0, 'transactions with expiring nonces do not move the account nonce')
  const fromBlock = (await n.pub.getBlockNumber({ cacheTime: 0 })) + 1n
  while ((await n.pub.getBlockNumber({ cacheTime: 0 })) < fromBlock) await new Promise((done) => setTimeout(done, 200))
  const late = makeReceipt(await new Scanner(n.pub, { owner: owner.address, fromBlock }).snapshot())
  assert.equal(late.complete, true)
  const check = await verifyReceipt(n.pub, late)
  assert.equal(check.ok, false)
  assert.ok(check.problems.includes('routes does not match the chain'))
})

test('one-agent mode refuses an admin key', async () => {
  const scanner: any = new Scanner(n.pub, { owner: '0x' + '11'.repeat(20) as any, agents: ['0x' + '22'.repeat(20) as any] })
  await scanner.snapshot()
  scanner.logs.adminKeys = [{ args: { publicKey: '0x' + '22'.repeat(20) } }]
  await assert.rejects(scanner.snapshot(), NeedsFullStop)
})
