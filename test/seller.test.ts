// A real mppx seller and a real mppx client whose key has been stolen.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { sessionManager } from 'mppx/client'
import { Mppx, Request as NodeRequest, Store, tempo } from 'mppx/server'
import * as n from '../lab/net.ts'
import { audit, makeReceipt } from '../src/receipt.ts'
import { STOP_PATH, mppxClose, notifySellers, stopEndpoint } from '../src/seller.ts'
import { stop } from '../src/stop.ts'

const { Abis, Actions, Addresses, PATH, usd } = n

test('a real MPP seller keeps serving a revoked key until the stop, then refuses it and is paid in full', async () => {
  const owner = n.newAccount(), seller = n.newAccount()
  await n.fund(owner.address); await n.fund(seller.address)
  const agent = n.newKeyFor(owner)
  await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, feeToken: PATH })

  const store = Store.memory()
  const sellerClient = n.clientFor(seller)
  const mppx = Mppx.create({
    realm: '127.0.0.1',
    secretKey: 'test-only-secret-key-for-the-local-lab',
    methods: [tempo.session({ getClient: () => sellerClient, account: seller, recipient: seller.address, currencies: [PATH], chainId: n.chain.id, store } as any)],
  } as any) as any
  let served = 0
  const before = await n.balance(seller.address)
  const onStop = stopEndpoint({
    client: n.pub,
    close: mppxClose({ superviseCloses: (tempo as any).session.superviseCloses, client: sellerClient, store, feeToken: PATH }),
  })
  const server = createServer(NodeRequest.toNodeListener(async (request: Request) => {
    if (new URL(request.url).pathname === STOP_PATH) return onStop(request)
    const result = await mppx.session({ amount: '1', unitType: 'request', suggestedDeposit: '20' })(request)
    if (result.status === 402) return result.challenge
    served++
    return result.withReceipt(Response.json({ answer: 42 }))
  }))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as any).port}`
  try {
    const wallet = sessionManager({ account: agent, getClient: () => n.clientFor(agent), maxDeposit: '20', bootstrap: false } as any)
    for (let i = 0; i < 3; i++) assert.equal((await wallet.fetch(url + '/work')).status, 200)
    assert.equal(served, 3)

    // What wallets do today: revoke the key.
    await n.send(owner, [n.call(Addresses.accountKeychain, Abis.accountKeychain, 'revokeKey', [agent.accessKeyAddress])])
    for (let i = 0; i < 2; i++) assert.equal((await wallet.fetch(url + '/work')).status, 200, 'the seller still serves the revoked key')
    assert.equal(served, 5)

    // The off switch.
    const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send: async (calls) => (await n.send(owner, calls, { nonceKey: 'expiring' })).transactionHash })
    assert.equal(result.complete, true)
    const receipt = makeReceipt(result.snapshot)
    assert.ok(BigInt(receipt.atMost[PATH.toLowerCase()]!) <= usd(20))
    console.log('receipt: at most', n.show(BigInt(receipt.atMost[PATH.toLowerCase()]!)))

    const late = await n.attempt(async () => {
      const response = await wallet.fetch(url + '/work')
      if (response.status !== 200) throw new Error('refused with ' + response.status)
    })
    console.log('dead key asks for one more ->', late)
    assert.equal(late.ok, false)
    assert.equal(served, 5)

    const { answers } = await notifySellers(result.snapshot, { [seller.address]: url })
    assert.equal(answers[0]!.outcome, 'closed')
    const after = await audit(n.pub, receipt)
    assert.equal(await n.balance(seller.address) - before > usd(4.9), true)
    assert.equal(after.sessions[0]!.returned, usd(15), 'everything not delivered comes back')
    assert.equal(after.sessions[0]!.open, false)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('a stop notice does nothing unless the payer asked to close on the chain', async () => {
  const owner = n.newAccount(), seller = n.newAccount()
  await n.fund(owner.address)
  const c = await n.openChannel(owner, { payee: seller.address, deposit: usd(3) })
  let closes = 0
  const handle = stopEndpoint({ client: n.pub, close: async () => { closes++; return 'closed' } })
  const post = (body: unknown) => handle(new Request('http://x' + STOP_PATH, { method: 'POST', body: JSON.stringify(body) }))
  const answer: any = await (await post({ chainId: n.chain.id, channelIds: [c.channelId] })).json()
  assert.equal(answer.sessions[0].outcome, 'no close request on the chain')
  assert.equal(closes, 0)
  assert.equal((await post({ chainId: 1, channelIds: [c.channelId] })).status, 400)
  assert.equal((await post({ chainId: n.chain.id, channelIds: ['nope'] })).status, 400)
})
