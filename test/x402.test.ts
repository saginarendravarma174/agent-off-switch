// The off switch on x402's own contracts, on a local EVM chain. Needs anvil on X402_RPC_URL (default port 8546).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as n from '../lab/x402/net.ts'
import { x402Audit, x402Bound, x402Plan, x402Receipt, x402Scan, x402Stop, x402Verify } from '../src/x402.ts'

const { usd } = n
const stopFor = (owner: n.Acct, extra: object = {}) => x402Stop({ owner: owner.address, ...n.scope, client: n.pub, send: n.sender(owner), ...extra })

test('a stolen voucher key keeps spending from open channels; the stop caps it and the rest comes back', async () => {
  const owner = await n.newAccount(), agent = await n.newAccount(), honest = await n.newAccount(), crooked = await n.newAccount()
  await n.mint(owner.address, usd(100))
  const a = await n.openChannel({ payer: owner.address, authorizer: agent.address, receiver: honest, deposit: usd(20) })
  const b = await n.openChannel({ payer: owner.address, authorizer: agent.address, receiver: crooked, deposit: usd(8) })
  await n.claim(agent, honest, a, usd(3)) // work the agent really bought

  const before = await x402Scan(n.pub, { owner: owner.address, ...n.scope })
  assert.equal(before.routes.length, 2)
  assert.equal(x402Bound(before).withdrawableFrom, null, 'open channels have no end in sight')

  const result = await stopFor(owner)
  assert.equal(result.complete, true)
  const receipt = x402Receipt(result.snapshot)
  assert.deepEqual(receipt.atMost, { [n.token.toLowerCase()]: usd(25).toString() })
  assert.equal(receipt.withdrawableFrom, result.snapshot.routes.reduce((t, r) => Math.max(t, r.kind === 'channel' ? r.initiatedAt + 900 : 0), 0))
  assert.deepEqual(await x402Verify(n.pub, receipt), { ok: true, problems: [] })
  assert.equal((await x402Verify(n.pub, { ...receipt, atMost: {} })).ok, false, 'an edited receipt is caught')

  // During the wait: the honest seller collects $2 more that it is owed. The thief and the crooked seller take all of b.
  await n.claim(agent, honest, a, usd(5))
  await n.claim(agent, crooked, b, usd(8))
  assert.equal(await n.refused(() => n.claim(agent, crooked, b, usd(9))), 'ClaimExceedsBalance')

  await n.wait(901)
  const after = await stopFor(owner)
  assert.equal(after.snapshot.routes.length, 0)
  assert.equal(await n.balance(owner.address), usd(100 - 5 - 8))
  const audit = await x402Audit(n.pub, receipt)
  assert.equal(audit.withinLimit, true)
  assert.equal(audit.left[n.token.toLowerCase()], usd(2 + 8))
  // The stolen key is now worth nothing on either channel.
  assert.equal(await n.refused(() => n.claim(agent, honest, a, usd(20))), 'ClaimExceedsBalance')
})

test('a hold can be taken until it expires, and only then comes back', async () => {
  const owner = await n.newAccount(), operator = await n.newAccount(), shop = await n.newAccount()
  await n.mint(owner.address, usd(50))
  const expiry = (await n.now()) + 3600
  const info = await n.hold({ payer: owner.address, operator, receiver: shop.address, amount: usd(10), expiry })

  const result = await stopFor(owner)
  assert.equal(result.done.length, 0, 'nothing the payer can do before the hold expires')
  assert.equal(result.complete, true)
  const receipt = x402Receipt(result.snapshot)
  assert.equal(receipt.atMost[n.token.toLowerCase()], usd(10).toString())
  assert.equal(receipt.withdrawableFrom, expiry)

  await n.write(operator, n.holds, 'capture', [info, usd(4), 0n, shop.address])
  await n.wait(3601)
  assert.equal(await n.refused(() => n.write(operator, n.holds, 'capture', [info, usd(1), 0n, shop.address])), 'AfterAuthorizationExpiry')
  const after = await stopFor(owner)
  assert.deepEqual(after.done.map((d) => d.does), ['take back expired hold'])
  assert.equal(await n.balance(owner.address), usd(50 - 4))
  const audit = await x402Audit(n.pub, receipt)
  assert.equal(audit.withinLimit, true)
  assert.equal(audit.left[n.token.toLowerCase()], usd(4))
})

test('allowances are cleared, and --agent leaves other agents alone', async () => {
  const owner = await n.newAccount(), agent = await n.newAccount(), other = await n.newAccount(), seller = await n.newAccount(), spender = await n.newAccount()
  await n.mint(owner.address, usd(60))
  await n.write(owner, n.token, 'approve', [spender.address, 2n ** 256n - 1n])
  const mine = await n.openChannel({ payer: owner.address, authorizer: agent.address, receiver: seller, deposit: usd(10) })
  const theirs = await n.openChannel({ payer: owner.address, authorizer: other.address, receiver: seller, deposit: usd(10) })

  const one = await stopFor(owner, { agents: [agent.address] })
  assert.deepEqual(one.snapshot.routes.map((r) => r.kind === 'channel' && r.channelId), [mine.channelId])
  await n.claim(other, seller, theirs, usd(1)) // the other agent still works
  assert.equal(await n.refused(() => n.write(spender, n.token, 'transferFrom', [owner.address, spender.address, usd(1)])), false, 'and the allowance was not touched')

  const all = await stopFor(owner)
  assert.equal(all.complete, true)
  assert.ok(all.done.some((d) => d.does === 'cancel allowance'))
  assert.equal(await n.refused(() => n.write(spender, n.token, 'transferFrom', [owner.address, spender.address, usd(1)])), 'ERC20InsufficientAllowance')
})

test('sweeping moves what the account holds; tokens that are not named do not count', async () => {
  const owner = await n.newAccount(), safe = await n.newAccount(), seller = await n.newAccount()
  await n.mint(owner.address, usd(12))
  await n.openChannel({ payer: owner.address, authorizer: owner.address, receiver: seller, deposit: usd(2) })
  const snapshot = await x402Scan(n.pub, { owner: owner.address, ...n.scope, tokens: [safe.address] }).catch((e) => e)
  assert.deepEqual(snapshot.routes ?? [], [], 'a channel in a token that was not named is ignored')
  assert.equal(x402Plan(await x402Scan(n.pub, { owner: owner.address, ...n.scope })).length, 1)

  const result = await stopFor(owner, { sweepTo: safe.address })
  assert.equal(result.complete, true)
  assert.equal(await n.balance(safe.address), usd(10))
  assert.equal(x402Receipt(result.snapshot).balances[n.token.toLowerCase()], '0')
})

test('the command line maps, stops, checks and audits an x402 account, with a check outside the chain', async () => {
  const { spawn } = await import('node:child_process')
  const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs')
  const { createServer } = await import('node:http')
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts')
  const key = generatePrivateKey()
  const owner = privateKeyToAccount(key), agent = await n.newAccount(), seller = await n.newAccount(), spender = await n.newAccount()
  await n.pub.setBalance({ address: owner.address, value: 10n ** 18n })
  await n.mint(owner.address, usd(40))
  await n.write(owner, n.token, 'approve', [spender.address, usd(7)])
  const ch = await n.openChannel({ payer: owner.address, authorizer: agent.address, receiver: seller, deposit: usd(15) })

  // A pretend credits provider: the agent's key was deleted there, so it answers 401.
  const provider = createServer((_, response) => response.writeHead(401).end())
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done))
  const dir = mkdtempSync('/tmp/x402-cli-')
  writeFileSync(`${dir}/probes.json`, JSON.stringify([{ name: 'Model credits', url: `http://127.0.0.1:${(provider.address() as any).port}/key`, secretEnv: 'AGENT_API_KEY' }]))
  // Not spawnSync: the pretend provider lives in this process and has to answer while the tool runs.
  const run = (...args: string[]) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, OWNER_KEY: key, AGENT_API_KEY: 'sk-test' } })
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (out += d))
      child.on('close', (code) => done({ code, out }))
    })
  const where = ['--rpc', n.RPC, '--owner', owner.address, '--token', n.token, '--channel-escrow', n.settlement, '--hold-escrow', n.holds]
  try {
    const map = await run('map', ...where)
    assert.match(map.out, /Channel with .*: up to 15 TUSD, OPEN/)
    assert.match(map.out, /Allowance to .*: OPEN, 7 TUSD/)
    assert.match(map.out, /NO END IN SIGHT/)

    const dry = await run('stop', ...where)
    assert.match(dry.out, /Plan \(nothing sent\)/)
    assert.equal((await x402Scan(n.pub, { owner: owner.address, ...n.scope })).routes.length, 2, 'a dry run changes nothing')

    const stop = await run('stop', ...where, '--yes', '--probes', `${dir}/probes.json`, '--out', `${dir}/receipt.json`)
    assert.equal(stop.code, 0, stop.out)
    assert.match(stop.out, /done {3}cancel allowance/)
    assert.match(stop.out, /done {3}ask to withdraw from channel/)
    assert.match(stop.out, /Model credits: stopped \(asked 127\.0\.0\.1:\d+ at .*; an answer, not proof\)/)
    assert.match(stop.out, /Most that can still leave: 15 TUSD/)
    assert.ok(!readFileSync(`${dir}/receipt.json`, 'utf8').includes('sk-test'), 'the key is not in the receipt')

    assert.match((await run('verify', '--rpc', n.RPC, `${dir}/receipt.json`)).out, /The receipt matches the chain/)
    await n.claim(agent, seller, ch, usd(6))
    const audit = await run('audit', '--rpc', n.RPC, `${dir}/receipt.json`)
    assert.match(audit.out, /6 TUSD left of at most 15 TUSD/)
    assert.match(audit.out, /Everything is within the receipt/)

    const receipt = JSON.parse(readFileSync(`${dir}/receipt.json`, 'utf8'))
    writeFileSync(`${dir}/forged.json`, JSON.stringify({ ...receipt, atMost: {} }))
    const forged = await run('verify', '--rpc', n.RPC, `${dir}/forged.json`)
    assert.equal(forged.code, 1)
    assert.match(forged.out, /The receipt is WRONG/)

    const probe = await run('probe', `${dir}/probes.json`)
    assert.equal(probe.code, 0)
    assert.match(probe.out, /Model credits: stopped/)
  } finally {
    provider.close()
  }
})
