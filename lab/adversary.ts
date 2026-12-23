// Random attackers fight the off switch on a real node, before, during and after the stop.
// usage: tsx lab/adversary.ts [trials] [seed]
import * as n from './net.ts'
import { events, readLogs } from '../src/chain.ts'
import { audit, makeReceipt, verifyReceipt } from '../src/receipt.ts'
import { type Call, stop } from '../src/stop.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
const trials = Number(process.argv[2] ?? 24)
const seed = Number(process.argv[3] ?? 1)
const rng = (s: number) => () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const chan = (fn: string, args: any[]) => n.call(Addresses.tip20ChannelReserve, Abis.tip20ChannelReserve, fn, args)
const tok = (fn: string, args: any[]) => n.call(PATH, Abis.tip20, fn, args)
const desc = ({ channelId: _, ...d }: any) => d
const FEES = Addresses.feeManager.toLowerCase()
const RESERVE = Addresses.tip20ChannelReserve.toLowerCase()

async function trial(id: number) {
  const r = rng(seed * 1000 + id)
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1))
  const owner = n.newAccount(), thief = n.newAccount(), crook = n.newAccount()
  await Promise.all([owner, thief, crook].map((a) => n.fund(a.address)))
  const keys = Array.from({ length: int(1, 3) }, () => n.newKeyFor(owner))
  for (const k of keys) await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: k, feeToken: PATH })
  const sessions: { c: any; k: any }[] = []
  for (let i = int(1, 3); i > 0; i--) {
    const k = keys[int(0, keys.length - 1)]
    sessions.push({ k, c: await n.openChannel(k, { payee: crook.address, deposit: usd(int(1, 40)), authorizedSigner: k.accessKeyAddress }) })
  }
  const settle = async (greedy: boolean) => {
    const { c, k } = sessions[int(0, sessions.length - 1)]!
    const s: any = await n.pub.readContract({ address: Addresses.tip20ChannelReserve, abi: Abis.tip20ChannelReserve, functionName: 'getChannelState', args: [c.channelId] })
    const room = Number(s.deposit - s.settled)
    if (room <= 0) return
    const amount = greedy ? s.deposit : s.settled + BigInt(int(1, room))
    await n.send(crook, [chan('settle', [desc(c), amount, await n.voucher(k, c, amount)])], { nonceKey: 'expiring' })
  }
  let attacks = 0, hits = 0, on = true, after = false, hitsAfter = 0
  const attack = async () => {
    while (on) {
      const k = keys[int(0, keys.length - 1)], s = sessions[int(0, sessions.length - 1)]!
      const x = { nonceKey: 'expiring' }
      const moves = [
        () => settle(false),
        () => n.send(k, [tok('transfer', [thief.address, usd(int(1, 5))])], x),
        () => n.send(k, [tok('approve', [thief.address, usd(int(1, 50))])], x),
        () => n.send(thief, [tok('transferFrom', [owner.address, thief.address, usd(1)])], x),
        () => n.send(k, [chan('topUp', [desc(s.c), 0n])], x),
        () => n.send(k, [chan('topUp', [desc(s.c), usd(int(1, 9))])], x),
        () => n.send(k, [n.call(Addresses.tip403Registry, Abis.tip403Registry, 'setReceivePolicy', [0n, 1n, thief.address])], x),
        () => n.openChannel(k, { payee: crook.address, deposit: usd(int(1, 9)), authorizedSigner: k.accessKeyAddress }).then((c) => { sessions.push({ c, k }) }),
      ]
      attacks++
      const ok = (await n.attempt(moves[int(0, moves.length - 1)]!)).ok
      if (ok) { hits++; if (after) hitsAfter++ }
      await new Promise((f) => setTimeout(f, 30))
    }
  }
  const attackers = [attack(), attack(), attack()]
  await new Promise((f) => setTimeout(f, int(0, 1500)))
  const send = async (calls: Call[]) => (await n.send(owner, calls, { nonceKey: 'expiring' })).transactionHash
  const result = await stop({ client: n.pub, owner: owner.address, fromBlock: n.startBlock, send })
  if (!result.complete) throw new Error(`trial ${id}: stop incomplete ${JSON.stringify(result.failed)}`)
  const receipt = makeReceipt(result.snapshot)
  after = true
  await new Promise((f) => setTimeout(f, 2500))
  on = false
  await Promise.all(attackers)
  // Finish with the worst case: the seller takes everything it can from every session.
  for (const s of [...sessions]) { sessions.splice(0, sessions.length, s); await n.attempt(() => settle(true)) }

  const to = await n.pub.getBlockNumber({ cacheTime: 0 })
  const checked = await verifyReceipt(n.pub, receipt)
  const report = await audit(n.pub, receipt, to)
  // Measured separately from raw token transfers: anything leaving the owner or this owner's sessions, except network fees.
  const from = result.snapshot.block.number + 1n
  const [out, paid] = await Promise.all([
    readLogs(n.pub, { event: events.transfer, address: PATH, args: { from: owner.address } }, from, to),
    readLogs(n.pub, { event: events.transfer, address: PATH, args: { from: RESERVE, to: crook.address } }, from, to),
  ])
  const leaked = out.filter((l) => l.args.to.toLowerCase() !== FEES).reduce((a, l) => a + l.args.amount, 0n) + paid.reduce((a, l) => a + l.args.amount, 0n)
  const allowed = BigInt(receipt.atMost[PATH.toLowerCase()] ?? '0')
  return { id, rounds: result.rounds, attacks, hits, hitsAfter, sessions: receipt.routes.length, allowed, leaked, within: leaked <= allowed && report.withinLimit, exact: leaked === allowed, receiptOk: checked.ok, problems: checked.problems }
}

const rows: any[] = []
const queue = Array.from({ length: trials }, (_, i) => i)
await Promise.all(Array.from({ length: 4 }, async () => { for (let i = queue.shift(); i !== undefined; i = queue.shift()) { const row = await trial(i); rows.push(row); console.log(Object.entries(row).map(([k, v]) => `${k}=${typeof v === 'bigint' ? n.show(v) : v}`).join(' ')) } }))
const sum = (f: (r: any) => number) => rows.reduce((a, r) => a + f(r), 0)
console.log(`\n${rows.length} trials, ${sum((r) => r.attacks)} attacks, ${sum((r) => r.hits)} succeeded (${sum((r) => r.hitsAfter)} after the stop)`)
console.log(`within the receipt: ${sum((r) => +r.within)}/${rows.length}   took exactly the limit: ${sum((r) => +r.exact)}/${rows.length}   receipt re-verified: ${sum((r) => +r.receiptOk)}/${rows.length}`)
process.exit(rows.every((r) => r.within && r.receiptOk) ? 0 : 1)
