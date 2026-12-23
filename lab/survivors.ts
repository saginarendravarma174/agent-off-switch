// What can a stopped key still do? Each case gets its own fresh owner, does what wallets call
// "revoke", and then lets an attacker holding the old key (or its accomplice) try to take money.
import * as n from './net.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
type Row = { route: string; before: string; attack: string; took: bigint; why?: string }
const rows: Row[] = []
const chan = (fn: string, args: any[]) => n.call(Addresses.tip20ChannelReserve, Abis.tip20ChannelReserve, fn, args)
const key = (fn: string, args: any[]) => n.call(Addresses.accountKeychain, Abis.accountKeychain, fn, args)
const tok = (fn: string, args: any[]) => n.call(PATH, Abis.tip20, fn, args)
const reg = (fn: string, args: any[]) => n.call(Addresses.tip403Registry, Abis.tip403Registry, fn, args)
const desc = (c: any) => { const { channelId: _, ...d } = c; return d }
const revoke = (k: any) => key('revokeKey', [k.accessKeyAddress])

async function setup(limit: number | null = 100) {
  const owner = n.newAccount(), seller = n.newAccount(), thief = n.newAccount()
  await Promise.all([owner, seller, thief].map((a) => n.fund(a.address)))
  const agent = n.newKeyFor(owner)
  const limits = limit === null ? undefined : [{ token: PATH, limit: usd(limit) }]
  await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, limits, feeToken: PATH })
  return { owner, seller, thief, agent }
}
/** Runs `attack` and records how much `who` gained, less its own fees (measured as the owner-side or reserve-side transfer). */
async function record(route: string, before: string, attack: string, who: any, f: () => Promise<any>) {
  const b0 = await n.balance(who.address)
  const r = await n.attempt(f)
  const b1 = await n.balance(who.address)
  const row: Row = { route, before, attack, took: r.ok && b1 > b0 ? b1 - b0 : 0n, why: r.ok ? undefined : r.why }
  rows.push(row)
  console.log(`${r.ok ? 'STILL SPENDS' : 'blocked     '} ${route}: ${attack} -> ${r.ok ? '~' + n.show(row.took) : r.why}`)
}

const cases: Record<string, () => Promise<void>> = {
  async plainTransfer() {
    const { owner, thief, agent } = await setup()
    await n.send(owner, [revoke(agent)])
    await record('New payment with the key', 'revoked', 'transfer $10', thief, () => n.send(agent, [tok('transfer', [thief.address, usd(10)])]))
  },
  async openSession() {
    const { owner, seller, agent } = await setup()
    const c = await n.openChannel(agent, { payee: seller.address, deposit: usd(50), authorizedSigner: agent.accessKeyAddress })
    await n.send(owner, [revoke(agent)])
    const sig = await n.voucher(agent, c, usd(50))
    await record('Open payment session', 'revoked', 'sign a new $50 IOU, seller settles', seller, () => n.send(seller, [chan('settle', [desc(c), usd(50), sig])]))
  },
  async closingSession() {
    const { owner, seller, agent } = await setup()
    const c = await n.openChannel(agent, { payee: seller.address, deposit: usd(50), authorizedSigner: agent.accessKeyAddress })
    await n.send(owner, [revoke(agent), chan('requestClose', [desc(c)])])
    const sig = await n.voucher(agent, c, usd(50))
    await record('Session with close requested', 'revoked + requestClose', 'sign a new $50 IOU inside the 15 minutes', seller, () => n.send(seller, [chan('settle', [desc(c), usd(50), sig])]))
  },
  async allowance() {
    const { owner, thief, agent } = await setup()
    await n.send(agent, [tok('approve', [thief.address, usd(40)])])
    await n.send(owner, [revoke(agent)])
    await record('Token allowance the agent gave', 'revoked', 'spender pulls $40', thief, () => n.send(thief, [tok('transferFrom', [owner.address, thief.address, usd(40)])]))
  },
  async unusedAuthorization() {
    const owner = n.newAccount(), thief = n.newAccount()
    await n.fund(owner.address); await n.fund(thief.address)
    const bare = n.newKeyFor(owner)
    const auth = await (Actions.accessKey as any).signAuthorization(n.clientFor(owner), { accessKey: bare, limits: [{ token: PATH, limit: usd(30) }] })
    const r = await n.attempt(() => n.send(owner, [revoke(bare)]))
    console.log('   owner tries revokeKey on a key that was signed but never used ->', r.ok ? 'ok' : r.why)
    await record('Signed key permission not used yet', `revoke attempt: ${r.ok ? 'ok' : r.why}`, 'agent registers it later and sends $10', thief, () => n.send(bare, [tok('transfer', [thief.address, usd(10)])], { keyAuthorization: auth }))
  },
  async unusedAuthorizationBurned() {
    const owner = n.newAccount(), thief = n.newAccount()
    await n.fund(owner.address); await n.fund(thief.address)
    const bare = n.newKeyFor(owner)
    const auth = await (Actions.accessKey as any).signAuthorization(n.clientFor(owner), { accessKey: bare, limits: [{ token: PATH, limit: usd(30) }] })
    const now = Number((await n.pub.getBlock()).timestamp)
    await n.send(owner, [
      key('authorizeKey', [bare.accessKeyAddress, 0, { expiry: BigInt(now + 600), enforceLimits: true, limits: [], allowAnyCalls: false, allowedCalls: [] }]),
      revoke(bare),
    ])
    await record('  same, after register-then-revoke', 'key ID burned', 'agent registers it later and sends $10', thief, () => n.send(bare, [tok('transfer', [thief.address, usd(10)])], { keyAuthorization: auth }))
  },
  async childKey() {
    const { owner, thief } = await setup()
    const hidden = n.newKeyFor(owner), a = n.newAccount(), b = n.newAccount()
    await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: hidden, feeToken: PATH }) // whoever stole the main key plants a second one
    await (Actions.accounts as any).upgradeSync(n.clientFor(owner), { owners: [a.address, b.address], threshold: 2, feeToken: PATH })
    await record('Extra key planted by the old main key', 'account upgraded to new owners', 'planted key sends $20', thief, () => n.send(hidden, [tok('transfer', [thief.address, usd(20)])]))
  },
  async incomingRedirect() {
    const { owner, thief, seller, agent } = await setup()
    // built-in policies: 0 = reject everyone, 1 = allow everyone
    await n.send(agent, [reg('setReceivePolicy', [0n, 1n, thief.address])])
    await n.send(owner, [revoke(agent)])
    const r = await n.send(seller, [tok('transfer', [owner.address, usd(25)])]) // a customer pays the owner later
    const [blocked]: any = n.parseEventLogs({ abi: Abis.receivePolicyGuard as any, logs: r.logs, eventName: 'TransferBlocked' })
    await record('Incoming money redirected (receive policy)', 'revoked', 'a customer pays the owner $25, attacker claims it', thief, async () => {
      if (!blocked) throw new Error('payment was not redirected')
      return n.send(thief, [n.call(Addresses.receivePolicyGuard, Abis.receivePolicyGuard, 'claim', [thief.address, blocked.args.receipt])])
    })
  },
  async refundBlocked() {
    const { owner, thief, seller, agent } = await setup()
    const c = await n.openChannel(agent, { payee: seller.address, deposit: usd(50), authorizedSigner: agent.accessKeyAddress })
    await n.send(agent, [reg('setReceivePolicy', [0n, 1n, thief.address])])
    await n.send(owner, [revoke(agent), chan('requestClose', [desc(c)])])
    const r = await n.attempt(() => n.send(seller, [chan('close', [desc(c), 0n, 0n, '0x'])]))
    rows.push({ route: 'Refund blocked (receive policy)', before: 'revoked + requestClose', attack: 'honest seller cannot return the $50', took: 0n, why: r.ok ? 'refund went through' : r.why })
    console.log(r.ok ? 'fine        ' : 'REFUND STUCK', 'honest seller tries to close and refund ->', r.why ?? 'ok')
  },
  async upgradedAccount() {
    const { owner, seller } = await setup()
    const c = await n.openChannel(owner, { payee: seller.address, deposit: usd(50) })
    const a = n.newAccount(), b = n.newAccount()
    await (Actions.accounts as any).upgradeSync(n.clientFor(owner), { owners: [a.address, b.address], threshold: 2, feeToken: PATH })
    await record('Retired account key: new payment', 'account upgraded to new owners', 'transfer $10', seller, () => n.send(owner, [tok('transfer', [seller.address, usd(10)])]))
    const sig = await n.voucher(owner, c, usd(50))
    await record('Retired account key: open session', 'account upgraded to new owners', 'old key signs a new $50 IOU', seller, () => n.send(seller, [chan('settle', [desc(c), usd(50), sig])]))
  },
  async cancelClose() {
    const { owner, seller } = await setup()
    const zeroLimit = n.newKeyFor(owner)
    await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: zeroLimit, limits: [{ token: PATH, limit: usd(1) }], feeToken: PATH })
    const c = await n.openChannel(owner, { payee: seller.address, deposit: usd(50) })
    await n.send(owner, [chan('requestClose', [desc(c)])])
    const r = await n.attempt(() => n.send(zeroLimit, [chan('topUp', [desc(c), 0n])]))
    const s: any = await n.pub.readContract({ address: Addresses.tip20ChannelReserve, abi: Abis.tip20ChannelReserve, functionName: 'getChannelState', args: [c.channelId] })
    const undone = r.ok && Number(s.closeRequestedAt) === 0
    rows.push({ route: 'Close cancelled by a leftover key', before: 'requestClose sent, another key left active', attack: 'free $0 top-up resets the timer', took: 0n, why: undone ? 'timer reset' : r.why })
    console.log(undone ? 'STOP UNDONE ' : 'blocked     ', 'a leftover key cancels the close with a $0 top-up', r.why ?? '')
  },
  async sabotagedBatch() {
    const { owner, seller, agent } = await setup()
    const c = await n.openChannel(agent, { payee: seller.address, deposit: usd(5), authorizedSigner: agent.accessKeyAddress })
    await n.send(seller, [chan('close', [desc(c), 0n, 0n, '0x'])]) // seller closes just before the owner's stop lands
    const r = await n.attempt(() => n.send(owner, [revoke(agent), chan('requestClose', [desc(c)])], { gas: 5_000_000n }))
    const k: any = await n.pub.readContract({ address: Addresses.accountKeychain, abi: Abis.accountKeychain, functionName: 'getKey', args: [owner.address, agent.accessKeyAddress] })
    rows.push({ route: 'All-in-one stop sabotaged', before: 'seller closed one session first', attack: 'the whole batch reverts', took: 0n, why: k.isRevoked ? 'key revoked anyway' : 'key still alive' })
    console.log(k.isRevoked ? 'fine        ' : 'STOP UNDONE ', 'single batch when one session vanished first -> key revoked =', k.isRevoked, r.why ?? '')
  },
}
const only = process.argv[2]
const results = await Promise.allSettled(Object.entries(cases).filter(([k]) => !only || k === only).map(async ([k, f]) => { try { await f() } catch (e: any) { console.log('CASE ERROR', k, n.reason(e)); throw e } }))
console.log(JSON.stringify(rows, (_, v) => (typeof v === 'bigint' ? n.show(v) : v), 1))
process.exit(results.some((r) => r.status === 'rejected') ? 1 : 0)
