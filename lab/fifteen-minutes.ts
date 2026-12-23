// The whole life of a stop in real time, including the real 15-minute wait. Takes about 16 minutes.
import * as n from './net.ts'
import { audit, makeReceipt, verifyReceipt } from '../src/receipt.ts'
import { type Call, stop } from '../src/stop.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
const chan = (fn: string, args: any[]) => n.call(Addresses.tip20ChannelReserve, Abis.tip20ChannelReserve, fn, args)
const desc = ({ channelId: _, ...d }: any) => d
const log = (...a: any[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
const at = (r: any) => n.show(BigInt(r.atMost[PATH.toLowerCase()] ?? 0))

const [owner, honest, crook, silent] = [n.newAccount(), n.newAccount(), n.newAccount(), n.newAccount()]
await Promise.all([owner, honest, crook, silent].map((a) => n.fund(a!.address)))
const agent = n.newKeyFor(owner)
await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, feeToken: PATH })
const open = (payee: any, deposit: number) => n.openChannel(agent, { payee: payee.address, deposit: usd(deposit), authorizedSigner: agent.accessKeyAddress })
const [a, b, c] = [await open(honest, 20), await open(crook, 8), await open(silent, 30)]
const send = async (calls: Call[]) => (await n.send(owner, calls, { nonceKey: 'expiring' })).transactionHash
const first = await stop({ client: n.pub, owner: owner!.address, fromBlock: n.startBlock, send })
const receipt = makeReceipt(first.snapshot)
log('stopped. at most', at(receipt), 'withdrawable from', new Date(receipt.withdrawableFrom! * 1000).toISOString().slice(11, 19), 'verified', (await verifyReceipt(n.pub, receipt)).ok)

await n.send(honest, [chan('close', [desc(a), usd(5), usd(5), await n.voucher(agent, a, usd(5))])])
log('honest seller closed for the $5 it delivered. at most', at(makeReceipt((await stop({ client: n.pub, owner: owner!.address, fromBlock: n.startBlock, send })).snapshot)))
await n.send(crook, [chan('settle', [desc(b), usd(8), await n.voucher(agent, b, usd(8))])])
log('dishonest seller took its whole $8 with a fresh IOU from the dead key. at most', at(makeReceipt((await stop({ client: n.pub, owner: owner!.address, fromBlock: n.startBlock, send })).snapshot)))
const early = await n.attempt(() => n.send(owner, [chan('withdraw', [desc(c)])]))
log('owner tries to withdraw the silent seller\'s $30 early ->', early.ok ? 'worked' : early.why)

const chainNow = async () => Number((await n.pub.getBlock()).timestamp)
while ((await chainNow()) < receipt.withdrawableFrom!) await new Promise((r) => setTimeout(r, 5000))
const last = await stop({ client: n.pub, owner: owner!.address, fromBlock: n.startBlock, send })
const final = makeReceipt(last.snapshot)
log('after the wait:', last.done.map((d) => d.does).join(', '), '. at most', at(final), 'sessions left', final.routes.length)
const late = await n.attempt(async () => n.send(silent, [chan('settle', [desc(c), usd(30), await n.voucher(agent, c, usd(30))])]))
log('dead key + silent seller try after the withdrawal ->', late.ok ? 'WORKED' : late.why)
const report = await audit(n.pub, receipt)
log('left since the first receipt', n.show(report.left[PATH.toLowerCase()]!), 'of at most', at(receipt), 'within limit', report.withinLimit)
process.exit(report.withinLimit && !late.ok && final.routes.length === 0 ? 0 : 1)
