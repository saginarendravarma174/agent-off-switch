// Random attackers fight the x402 off switch on a local chain, before, during and after the stop.
// usage: tsx lab/x402/adversary.ts [trials] [seed]
import { x402Audit, x402Receipt, x402Stop, x402Verify } from '../../src/x402.ts'
import * as n from './net.ts'

const { usd } = n
const trials = Number(process.argv[2] ?? 24)
const seed = Number(process.argv[3] ?? 1)
const rng = (s: number) => () => {
  s = (s + 0x6d2b79f5) | 0
  let t = Math.imul(s ^ (s >>> 15), 1 | s)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const getHash = [{ type: 'function', name: 'getHash', stateMutability: 'view', inputs: (n.abi.find((x: any) => x.name === 'reclaim') as any).inputs, outputs: [{ type: 'bytes32' }] }]

async function trial(id: number) {
  const r = rng(seed * 1000 + id)
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1))
  const owner = await n.newAccount(), thief = await n.newAccount(), crook = await n.newAccount(), operator = await n.newAccount(), spender = await n.newAccount()
  await n.mint(owner.address, usd(500))
  const start = await n.balance(owner.address)
  const channels: Awaited<ReturnType<typeof n.openChannel>>[] = []
  for (let i = int(1, 3); i > 0; i--) channels.push(await n.openChannel({ payer: owner.address, authorizer: thief.address, receiver: crook, deposit: usd(int(1, 40)), delay: int(900, 3600) }))
  const holds: any[] = []
  for (let i = int(0, 2); i > 0; i--) holds.push(await n.hold({ payer: owner.address, operator, receiver: crook.address, amount: usd(int(1, 20)), expiry: (await n.now()) + int(600, 5000) }))
  if (int(0, 1)) await n.write(owner, n.token, 'approve', [spender.address, int(0, 1) ? 2n ** 256n - 1n : usd(int(1, 50))])

  const state = (c: (typeof channels)[number]) => n.pub.readContract({ address: n.settlement, abi: n.abi, functionName: 'channels', args: [c.channelId] }) as Promise<[bigint, bigint]>
  const capturable = async (info: any): Promise<bigint> => {
    const hash = await n.pub.readContract({ address: n.holds, abi: getHash, functionName: 'getHash', args: [info] })
    return ((await n.pub.readContract({ address: n.holds, abi: n.abi, functionName: 'paymentState', args: [hash] })) as any)[1]
  }
  let attacks = 0, hits = 0
  /** One random move by the thief and its friends. `greedy` takes as much as the contracts allow. */
  const attack = async (greedy: boolean) => {
    attacks++
    const move = int(0, 5)
    const c = channels[int(0, channels.length - 1)]!
    const h = holds[int(0, Math.max(0, holds.length - 1))]
    const size = int(1, 1_000_000)
    const failed = await n.refused(async () => {
      if (move <= 1) {
        const [balance, claimed] = await state(c)
        await n.claim(thief, crook, c, greedy || claimed + BigInt(size) > balance ? balance : claimed + BigInt(size))
      } else if (move === 2 && h) {
        const left = await capturable(h)
        await n.write(operator, n.holds, 'capture', [h, greedy || BigInt(size) > left ? left : BigInt(size), 0n, crook.address])
      } else if (move === 3) await n.write(spender, n.token, 'transferFrom', [owner.address, spender.address, BigInt(size)])
      else if (move === 4) await n.write(thief, n.settlement, 'initiateWithdraw', [c.config, BigInt(int(1, 1000))])
      else await n.write(thief, n.settlement, 'finalizeWithdraw', [c.config])
    })
    if (!failed) hits++
  }
  const stop = () => x402Stop({ owner: owner.address, ...n.scope, client: n.pub, send: n.sender(owner) })
  /** What has left the account for good: what it started with, minus what it holds, minus what is still in escrow. */
  const gone = async () => {
    let inEscrow = 0n
    for (const c of channels) {
      const [balance, claimed] = await state(c)
      inEscrow += balance - claimed
    }
    for (const h of holds) inEscrow += await capturable(h)
    return start - (await n.balance(owner.address)) - inEscrow
  }

  for (let i = int(0, 4); i > 0; i--) await attack(false) // before anyone notices
  // A thief may have a small withdrawal waiting, which holds the owner's own request back. Wait it out and ask again.
  let result = await stop()
  for (let i = 0; i < 6 && !result.complete; i++) {
    await attack(false)
    await n.wait(3601)
    result = await stop()
  }
  if (!result.complete) throw new Error(`trial ${id}: the stop never completed`)
  const receipt = x402Receipt(result.snapshot)
  if (!(await x402Verify(n.pub, receipt)).ok) throw new Error(`trial ${id}: the receipt does not match the chain`)
  const limit = Object.values(receipt.atMost).reduce((sum, v) => sum + BigInt(v), 0n)
  const goneBefore = await gone()

  const greedy = id % 2 === 0
  for (let i = int(4, 14); i > 0; i--) await attack(greedy) // while the stop waits
  if (greedy) {
    for (const c of channels) await n.refused(async () => n.claim(thief, crook, c, (await state(c))[0]))
    for (const h of holds) await n.refused(async () => n.write(operator, n.holds, 'capture', [h, await capturable(h), 0n, crook.address]))
  }
  // Everything has a known end. Wait past it, finish, and count.
  for (let i = 0; i < 4; i++) {
    await n.wait(5001)
    if ((await stop()).snapshot.routes.length === 0) break
  }
  for (let i = int(2, 6); i > 0; i--) await attack(true) // after the end
  const end = await stop()
  if (end.snapshot.routes.length) throw new Error(`trial ${id}: routes are still open at the end`)
  const lost = (await gone()) - goneBefore
  const audit = await x402Audit(n.pub, receipt)
  if (lost > limit || !audit.withinLimit) throw new Error(`trial ${id}: LOST ${lost} WITH A LIMIT OF ${limit}`)
  if (greedy && lost !== limit) throw new Error(`trial ${id}: a greedy attacker took ${lost}, not the limit ${limit}`)
  return { attacks, hits, lost, limit, greedy }
}

let attacks = 0, hits = 0, exact = 0
for (let id = 0; id < trials; id++) {
  const t = await trial(id)
  attacks += t.attacks
  hits += t.hits
  if (t.greedy) exact++
  console.log(`trial ${id}: ${t.greedy ? 'greedy' : 'random'} attacker took $${Number(t.lost) / 1e6} of a limit of $${Number(t.limit) / 1e6}`)
}
console.log(`\n${trials} trials, ${attacks} attack attempts, ${hits} went through. None took more than the receipt said, and all ${exact} greedy attackers took exactly the limit.`)
