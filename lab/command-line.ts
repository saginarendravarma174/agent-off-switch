// Runs the command-line tool the way an owner would: emptied account, someone else paying the fees, one seller that
// answers the stop notice, one that never does, and the real 15-minute wait. Takes about 16 minutes.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Request as NodeRequest } from 'mppx/server'
import { generatePrivateKey } from 'viem/accounts'
import { stopEndpoint } from '../src/seller.ts'
import * as n from './net.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
const ownerKey = generatePrivateKey(), feePayerKey = generatePrivateKey()
const owner = n.Account.fromSecp256k1(ownerKey), feePayer = n.Account.fromSecp256k1(feePayerKey)
const seller = n.newAccount(), silent = n.newAccount(), thief = n.newAccount()
await Promise.all([owner, feePayer, seller].map((a) => n.fund(a.address)))
const agent = n.newKeyFor(owner)
await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, feeToken: PATH })
const open = (payee: any, deposit: number) => n.openChannel(agent, { payee: payee.address, deposit: usd(deposit), authorizedSigner: agent.accessKeyAddress })
const [answering] = [await open(seller, 20), await open(silent, 30)]

// The thief empties the account, so the owner can't pay a fee.
const { channelId: _, ...descriptor } = answering
await n.send(agent, [n.call(PATH, Abis.tip20, 'transfer', [thief.address, await n.balance(owner.address)])], { feePayer })

const iou = await n.voucher(agent, answering, usd(5))
const onStop = stopEndpoint({
  client: n.pub,
  close: async () => {
    await n.send(seller, [n.call(Addresses.tip20ChannelReserve, Abis.tip20ChannelReserve, 'close', [descriptor, usd(5), usd(5), iou])])
    return 'closed'
  },
})
const server = createServer(NodeRequest.toNodeListener(onStop))
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))

const dir = mkdtempSync(join(tmpdir(), 'off-switch-'))
const file = (name: string, data: unknown) => (writeFileSync(join(dir, name), JSON.stringify(data)), join(dir, name))
const args = [
  'dist/cli.js', 'stop', '--rpc', n.RPC, '--owner', owner.address, '--from-block', String(n.startBlock), '--yes', '--wait', '--out', join(dir, 'receipt.json'),
  '--sellers', file('sellers.json', { [seller.address]: `http://127.0.0.1:${(server.address() as any).port}` }),
  '--reported', file('reported.json', [{ name: 'Virtual card', state: 'stopped', source: 'the card provider', asOf: new Date().toISOString() }]),
]
const cli = spawn(process.execPath, args, { env: { ...process.env, OWNER_KEY: ownerKey, FEE_PAYER_KEY: feePayerKey }, stdio: 'inherit' })
const code = await new Promise((done) => cli.on('exit', done))
const receipt = JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'))
const back = await n.balance(owner.address)
console.log('exit code', code, '| sessions left', receipt.routes.length, '| back with the owner', n.show(back), '(expected $45.00)')
server.close()
process.exit(code === 0 && receipt.routes.length === 0 && back === usd(45) ? 0 : 1)
