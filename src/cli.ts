#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { type Address, type Hex, createClient, defineChain, formatUnits, http, isAddress, publicActions, walletActions } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo, tempoLocalnet, tempoModerato } from 'viem/chains'
import { Account } from 'viem/tempo'
import { Abis } from './chain.ts'
import { type Receipt, type Reported, audit, makeReceipt, verifyReceipt } from './receipt.ts'
import { Scanner, label } from './scan.ts'
import { notifySellers } from './seller.ts'
import { type Call, burnUnusedKey, plan, stop } from './stop.ts'
import { readProbes, runProbes } from './probe.ts'
import { type X402Receipt, x402Audit, x402Plan, x402Receipt, x402Scan, x402Stop, x402Verify } from './x402.ts'

const HELP = `agent-off-switch: stop an AI agent's spending and prove the most that can still leave

  map     --rpc URL --owner 0x...            list every place money can still leave
  stop    --rpc URL --owner 0x... [--yes]    shut them all; without --yes it only shows the plan
  verify  --rpc URL RECEIPT.json             check a receipt against the chain (use any node you trust)
  audit   --rpc URL RECEIPT.json             show what has really left since the receipt
  probe   PROBES.json                        ask providers outside the chain whether a key still works

The chain behind --rpc decides the rules: a Tempo network (MPP sessions, access keys), or any other EVM chain,
which is read as x402 (prepaid channels, holds, allowances).

Options for map and stop
  --agent 0x...         Tempo: only what this access key created or can sign for. x402: only channels whose
                        IOUs this key signs. Repeatable; default: everything
  --from-block N        first block to read (default 0)
  --probes FILE         JSON list of checks outside the chain (cards, credits); the answers go into the receipt
  --reported FILE       JSON list of cards or credits to copy into the receipt as reported by their provider
  --out FILE            where to write the receipt (default receipt.json)

Options for stop
  --yes                 send the transactions
  --wait                keep running until what is closing can be withdrawn, then withdraw it

Tempo only
  --unused-key 0x...    an access key you signed a permission for that was never used (repeatable)
  --legacy-escrow 0x... contract-backed session escrow, if not the known one for this chain
  --sellers FILE        JSON { "payee address": "https://seller.example" }: tell sellers to close now
  --keep-receive-policy leave the account's receive policy alone
  --fee-token 0x...     token to pay fees with

x402 only
  --token 0x...         a token that counts (repeatable; default: USDC on Base and Base Sepolia)
  --sweep-to 0x...      also move everything the account holds to this address
  --channel-escrow 0x... the batch-settlement contract, if not the one the x402 specification names
  --hold-escrow 0x...   an auth-capture escrow, if not the two the specification names (repeatable)

Keys are read from the environment, never from arguments:
  OWNER_KEY             the account's main private key. For a passkey or multi-owner account, run without --yes
                        and give the printed calls to that wallet, one transaction per step.
  FEE_PAYER_KEY         Tempo, optional; pays the fees if the account was emptied`

const fail = (message: string): never => {
  console.error(message)
  process.exit(2)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      rpc: { type: 'string' }, owner: { type: 'string' }, agent: { type: 'string', multiple: true }, 'unused-key': { type: 'string', multiple: true },
      'from-block': { type: 'string' }, 'legacy-escrow': { type: 'string' }, yes: { type: 'boolean' }, wait: { type: 'boolean' },
      sellers: { type: 'string' }, reported: { type: 'string' }, 'keep-receive-policy': { type: 'boolean' }, 'fee-token': { type: 'string' },
      out: { type: 'string', default: 'receipt.json' }, help: { type: 'boolean', short: 'h' },
      token: { type: 'string', multiple: true }, 'sweep-to': { type: 'string' }, probes: { type: 'string' },
      'channel-escrow': { type: 'string' }, 'hold-escrow': { type: 'string', multiple: true },
    },
  })
  const command = positionals[0]
  if (values.help || !command) return console.log(HELP)
  const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
  const asked = (r: Reported) => `  ${r.name}: ${r.state}${r.atMost ? `, at most ${r.atMost}` : ''} (${r.how === 'asked' ? `asked ${r.source} at ${r.asOf}; an answer, not proof` : `reported by ${r.source}, not checked`})`
  if (command === 'probe') {
    const answers = await runProbes(readProbes(readJson(positionals[1] ?? fail('give the probes file'))))
    for (const r of answers) console.log(asked(r))
    if (answers.some((r) => r.state !== 'stopped')) process.exitCode = 1
    return
  }
  if (!values.rpc) fail('--rpc is required')
  const address = (name: string, value: string) => (isAddress(value, { strict: false }) ? (value as Address) : fail(`${name} is not an address: ${value}`))
  const probe = createClient({ transport: http(values.rpc) }).extend(publicActions)
  const chainId = await probe.getChainId()
  const tempoChain = [tempo, tempoModerato, tempoLocalnet].find((c) => c.id === chainId)
  const evm = defineChain({ id: chainId, name: `chain ${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [values.rpc!] } } })
  const chain: any = tempoChain ?? evm
  const client = createClient({ chain, transport: http(values.rpc) }).extend(publicActions)
  const reportedNow = async (): Promise<Reported[]> => [
    ...(values.reported ? (readJson(values.reported) as Reported[]).map((r) => ({ ...r, how: 'copied' as const })) : []),
    ...(values.probes ? await runProbes(readProbes(readJson(values.probes))) : []),
  ]

  const names = new Map<string, Promise<{ symbol: string; decimals: number }>>()
  const money = async (token: string, amount: bigint) => {
    if (!names.has(token)) {
      const read = (functionName: 'symbol' | 'decimals') => (client as any).readContract({ address: token, abi: Abis.tip20, functionName })
      names.set(token, Promise.all([read('symbol'), read('decimals')]).then(([symbol, decimals]) => ({ symbol: String(symbol).replace(/[^\w.$-]/g, '?').slice(0, 16), decimals: Number(decimals) })).catch(() => ({ symbol: token, decimals: 0 })))
    }
    const { symbol, decimals } = await names.get(token)!
    return amount >= 2n ** 255n ? `unlimited ${symbol}` : `${formatUnits(amount, decimals)} ${symbol}`
  }
  const time = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', ' UTC').replace('T', ' ')

  async function show(receipt: Receipt) {
    console.log(`\nAccount ${receipt.owner}${receipt.agents ? `, agent ${receipt.agents.join(', ')}` : ''}\nChain ${receipt.chainId}, block ${receipt.block.number}, ${time(receipt.block.timestamp)}\n`)
    if (receipt.routes.length === 0) console.log('  Nothing is open.')
    for (const r of receipt.routes) {
      if (r.kind === 'session') {
        const left = await money(r.token, BigInt(r.deposit) - BigInt(r.settled))
        console.log(`  Session with ${r.payee}: up to ${left}, ${r.closeRequestedAt ? `closing, withdraw from ${time(r.closeRequestedAt + 900)}` : 'OPEN'}`)
      } else if (r.kind === 'key') console.log(`  Key ${r.id}: LIVE${r.admin ? ', admin' : ''}${r.limited ? ', limited' : ', no spending limit'}`)
      else if (r.kind === 'allowance') console.log(`  Allowance to ${r.spender}: OPEN, ${await money(r.token, BigInt(r.amount))}`)
      else if (r.kind === 'receivePolicy') console.log(`  Receive policy: OPEN, blocked income can be claimed by ${r.recoveryAuthority}`)
      else if (r.kind === 'order') console.log(`  Exchange order ${r.orderId}: OPEN`)
    }
    for (const r of receipt.reported) console.log(asked(r))
    const totals = await Promise.all(Object.entries(receipt.atMost).map(([token, amount]) => money(token, BigInt(amount))))
    console.log(`\n  Most that can still leave: ${receipt.openEnded.length ? 'NO FIXED LIMIT while the routes marked OPEN or LIVE remain' : totals.join(' + ') || 'nothing'}`)
    if (receipt.complete && receipt.routes.length) console.log(`  The rest can be withdrawn from ${time(receipt.withdrawableFrom!)}`)
    console.log(`\n  Not covered:\n${receipt.notCovered.map((line) => `   - ${line}`).join('\n')}\n`)
  }

  async function showX402(receipt: X402Receipt) {
    console.log(`\nAccount ${receipt.owner}${receipt.agents ? `, voucher key ${receipt.agents.join(', ')}` : ''}\nChain ${receipt.chainId} (x402), block ${receipt.block.number}, ${time(receipt.block.timestamp)}\n`)
    if (receipt.routes.length === 0) console.log('  Nothing is open.')
    for (const r of receipt.routes) {
      if (r.kind === 'channel') {
        const left = await money(r.token, BigInt(r.balance) - BigInt(r.totalClaimed))
        const due = time(r.initiatedAt + r.config.withdrawDelay)
        const state = receipt.openEnded.includes(`channel:${r.channelId}`) ? (r.initiatedAt ? `OPEN, a smaller withdrawal is in the way until ${due}` : 'OPEN') : `closing, withdraw from ${due}`
        console.log(`  Channel with ${r.config.receiver}: up to ${left}, ${state}`)
      } else if (r.kind === 'hold') console.log(`  Hold for ${r.info.receiver}: up to ${await money(r.token, BigInt(r.capturable))}, can be taken until ${time(r.authorizationExpiry)}`)
      else console.log(`  Allowance to ${r.spender}: OPEN, ${await money(r.token, BigInt(r.amount))}`)
    }
    for (const r of receipt.reported) console.log(asked(r))
    const totals = await Promise.all(Object.entries(receipt.atMost).map(([token, amount]) => money(token, BigInt(amount))))
    console.log(`\n  Most that can still leave: ${receipt.openEnded.length ? 'NO END IN SIGHT while the routes marked OPEN remain' : totals.join(' + ') || 'nothing'}`)
    if (receipt.complete && receipt.routes.length) console.log(`  The rest can be taken back from ${time(receipt.withdrawableFrom!)}`)
    const held = await Promise.all(Object.entries(receipt.balances).filter(([, amount]) => BigInt(amount) > 0n).map(([token, amount]) => money(token, BigInt(amount))))
    if (held.length) console.log(`  Still in the account itself: ${held.join(' + ')}. Its own key can sign this away.`)
    console.log(`\n  Not covered:\n${receipt.notCovered.map((line) => `   - ${line}`).join('\n')}\n`)
  }

  if ((command === 'verify' || command === 'audit') && readJson(positionals[1] ?? fail('give the receipt file')).protocol === 'x402') {
    const receipt = readJson(positionals[1]!) as X402Receipt
    const check = await x402Verify(client, receipt)
    console.log(check.ok ? 'The receipt matches the chain.' : `The receipt is WRONG:\n${check.problems.map((p) => `  - ${p}`).join('\n')}`)
    if (command === 'audit' && check.ok) {
      const result = await x402Audit(client, receipt)
      for (const r of result.routes) {
        const token = receipt.routes.find((x) => r.route.endsWith(x.channelId ?? x.paymentInfoHash)).token
        console.log(`  ${r.route}: ${await money(token, r.left)} left of at most ${await money(token, r.allowed)}`)
      }
      console.log(result.withinLimit ? '  Everything is within the receipt.' : '  MORE LEFT THAN THE RECEIPT ALLOWS')
      if (!result.withinLimit) process.exitCode = 1
      if (!receipt.complete) console.log('  This receipt was made before the stop was complete, so it is not a limit.')
    }
    if (!check.ok) process.exitCode = 1
    return
  }
  if (command === 'verify' || command === 'audit') {
    const receipt = readJson(positionals[1] ?? fail('give the receipt file')) as Receipt
    const check = await verifyReceipt(client, receipt)
    console.log(check.ok ? 'The receipt matches the chain.' : `The receipt is WRONG:\n${check.problems.map((p) => `  - ${p}`).join('\n')}`)
    if (command === 'audit' && check.ok) {
      const result = await audit(client, receipt)
      for (const s of result.sessions) {
        const token = receipt.routes.find((r) => r.channelId === s.channelId).token
        console.log(`  Session ${s.channelId}: ${await money(token, s.left)} left of at most ${await money(token, s.allowed)}, ${await money(token, s.returned)} returned, ${s.open ? 'still closing' : 'closed'}`)
      }
      console.log(result.withinLimit ? '  Everything is within the receipt.' : '  MORE LEFT THAN THE RECEIPT ALLOWS')
      if (!result.withinLimit) process.exitCode = 1
      if (!receipt.complete) console.log('  This receipt was made before the stop was complete, so it is not a limit.')
    }
    if (!check.ok) process.exitCode = 1
    return
  }
  if (command !== 'map' && command !== 'stop') return fail(`unknown command: ${command}\n\n${HELP}`)

  const owner = address('--owner', values.owner ?? fail('--owner is required'))
  const ownerKey = () => {
    const value = process.env.OWNER_KEY ?? fail('set OWNER_KEY, or run without --yes to get the calls for another wallet')
    return /^0x[0-9a-fA-F]{64}$/.test(value) ? (value as Hex) : fail('OWNER_KEY is not a private key')
  }

  if (!tempoChain) {
    const options = {
      owner,
      tokens: values.token?.map((t) => address('--token', t)),
      agents: values.agent?.map((k) => address('--agent', k)),
      fromBlock: values['from-block'] ? BigInt(values['from-block']) : undefined,
      sweepTo: values['sweep-to'] ? address('--sweep-to', values['sweep-to']) : undefined,
      batchSettlement: values['channel-escrow'] ? address('--channel-escrow', values['channel-escrow']) : undefined,
      authCaptureEscrows: values['hold-escrow']?.map((e) => address('--hold-escrow', e)),
    }
    if (command === 'map' || !values.yes) {
      const snapshot = await x402Scan(client, options)
      await showX402(x402Receipt(snapshot, await reportedNow()))
      if (command === 'map') return
      console.log('Plan (nothing sent). Each call is one transaction from the account, in this order:')
      console.log(JSON.stringify(x402Plan(snapshot, options), null, 2))
      return console.log('\nRun again with --yes and OWNER_KEY set to do this.')
    }
    const account = privateKeyToAccount(ownerKey())
    if (account.address.toLowerCase() !== owner.toLowerCase()) fail(`OWNER_KEY belongs to ${account.address}, not to ${owner}`)
    const wallet: any = createClient({ account, chain, transport: http(values.rpc) }).extend(publicActions).extend(walletActions)
    const send = async (calls: Call[]) => {
      let hash: Hex = '0x'
      for (const call of calls) {
        hash = await wallet.sendTransaction(call)
        if ((await wallet.waitForTransactionReceipt({ hash })).status !== 'success') throw new Error(`transaction ${hash} failed`)
      }
      return hash
    }
    const run = () => x402Stop({ ...options, client, send, onAction: (action, result) => console.log(`  ${'hash' in result ? 'done  ' : 'failed'} ${action.does} (${action.route})`) })
    const reported = await reportedNow()
    const save = async (result: Awaited<ReturnType<typeof run>>) => {
      const receipt = x402Receipt(result.snapshot, reported)
      writeFileSync(values.out, `${JSON.stringify(receipt, null, 2)}\n`)
      await showX402(receipt)
      console.log(`Receipt written to ${values.out}`)
      if (!result.complete) {
        console.error(`THE STOP IS NOT COMPLETE:\n${[...result.failed.map((f) => `  - ${f.does} (${f.route}): ${f.error}`), ...receipt.openEnded.map((route) => `  - still open: ${route}`)].join('\n')}`)
        process.exitCode = 1
      }
    }
    let result = await run()
    await save(result)
    // Waits for what has a known end, including a smaller withdrawal that stands in the way of the owner's own.
    while (values.wait && result.snapshot.routes.some((r) => r.kind !== 'allowance')) {
      const due = Math.min(...result.snapshot.routes.map((r) => (r.kind === 'channel' && r.initiatedAt ? r.initiatedAt + r.config.withdrawDelay : r.kind === 'hold' ? r.authorizationExpiry : Infinity)))
      if (due === Infinity) break
      await new Promise((done) => setTimeout(done, Math.max(5, Math.min(60, due - Math.floor(Date.now() / 1000))) * 1000))
      const before = JSON.stringify(result.snapshot.routes, (_, v) => (typeof v === 'bigint' ? v.toString() : v))
      result = await run()
      if (JSON.stringify(result.snapshot.routes, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) !== before) await save(result)
    }
    return
  }
  const unusedKeys = (values['unused-key'] ?? []).map((k) => address('--unused-key', k))
  const legacyEscrow = values['legacy-escrow'] ? address('--legacy-escrow', values['legacy-escrow']) : undefined
  const scope = {
    owner,
    agents: values.agent?.map((k) => address('--agent', k)),
    fromBlock: values['from-block'] ? BigInt(values['from-block']) : undefined,
    legacyEscrow,
  }
  const planOptions = { keepReceivePolicy: values['keep-receive-policy'] }
  if (command === 'map' || !values.yes) {
    const snapshot = await new Scanner(client, scope).snapshot()
    await show(makeReceipt(snapshot, { legacyEscrow, reported: await reportedNow() }))
    if (command === 'map') return
    const actions = [...unusedKeys.map((k) => burnUnusedKey(k, snapshot.block.timestamp)), ...plan(snapshot, planOptions)]
    console.log('Plan (nothing sent). Each step is one transaction from the main key:')
    console.log(JSON.stringify(actions, null, 2))
    return console.log('\nRun again with --yes and OWNER_KEY set to do this.')
  }

  const key = (name: string) => {
    const value = process.env[name]
    if (value === undefined) return undefined
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) return fail(`${name} is not a private key`)
    return Account.fromSecp256k1(value as Hex)
  }
  const account = Account.fromSecp256k1(ownerKey())
  if (account.address.toLowerCase() !== owner.toLowerCase()) fail(`OWNER_KEY belongs to ${account.address}, not to ${owner}`)
  const feePayer = key('FEE_PAYER_KEY')
  const wallet = createClient({ account, chain, transport: http(values.rpc) }).extend(walletActions) as any
  const fees = { ...(values['fee-token'] ? { feeToken: address('--fee-token', values['fee-token']) } : {}), ...(feePayer ? { feePayer } : {}) }
  const send = async (calls: Call[]) => {
    const receipt = await wallet.sendTransactionSync({ calls, nonceKey: 'expiring', ...fees })
    if (receipt.status !== 'success') throw new Error(`transaction ${receipt.transactionHash} failed`)
    return receipt.transactionHash as Hex
  }
  const run = () =>
    stop({
      ...scope,
      ...planOptions,
      client,
      send,
      unusedKeys,
      onAction: (action, result) => console.log(`  ${'hash' in result ? 'done  ' : 'failed'} ${action.does} (${action.route})`),
    })
  const reported = await reportedNow()
  const save = async (result: Awaited<ReturnType<typeof run>>) => {
    const receipt = makeReceipt(result.snapshot, { reported, burnedUnusedKeys: unusedKeys, legacyEscrow })
    writeFileSync(values.out, `${JSON.stringify(receipt, null, 2)}\n`)
    await show(receipt)
    console.log(`Receipt written to ${values.out}`)
    if (!result.complete) {
      console.error(`THE STOP IS NOT COMPLETE:\n${result.failed.map((f) => `  - ${f.does} (${f.route}): ${f.error}`).join('\n')}`)
      process.exitCode = 1
    }
  }

  let result = await run()
  await save(result)
  if (values.sellers && result.complete) {
    const { answers, unreachable } = await notifySellers(result.snapshot, readJson(values.sellers))
    for (const a of answers) console.log(`  seller answered for ${a.channelId}: ${a.outcome.replace(/[^\w ]/g, '?').slice(0, 60)}`)
    for (const id of unreachable) console.log(`  no address for the seller of ${id}; it still sees the close request on the chain`)
    result = await run()
    await save(result)
  }
  while (values.wait && result.complete && result.snapshot.routes.some((r) => label(r).startsWith('session:'))) {
    const due = Math.max(...result.snapshot.routes.map((r) => (r.kind === 'session' ? r.closeRequestedAt + 900 : 0)))
    await new Promise((done) => setTimeout(done, Math.max(5, Math.min(60, due - Math.floor(Date.now() / 1000))) * 1000))
    const before = result.snapshot.routes.length
    result = await run()
    if (result.snapshot.routes.length !== before || !result.complete) await save(result)
  }
}

main().catch((error) => {
  console.error(String(error?.shortMessage ?? error?.message ?? error))
  process.exit(1)
})
