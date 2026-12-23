// Sets up a compromised agent on the local node and prints what the command-line tool needs.
import { writeFileSync } from 'node:fs'
import { generatePrivateKey } from 'viem/accounts'
import * as n from './net.ts'

const { Abis, Actions, Addresses, PATH, usd } = n
const ownerKey = generatePrivateKey()
const owner = n.Account.fromSecp256k1(ownerKey), honest = n.newAccount(), crook = n.newAccount(), thief = n.newAccount()
await Promise.all([owner, honest, crook, thief].map((a) => n.fund(a.address)))
const agent = n.newKeyFor(owner)
await (Actions.accessKey as any).authorizeSync(n.clientFor(owner), { accessKey: agent, feeToken: PATH })
await n.openChannel(agent, { payee: honest.address, deposit: usd(20), authorizedSigner: agent.accessKeyAddress })
await n.openChannel(agent, { payee: crook.address, deposit: usd(8), authorizedSigner: agent.accessKeyAddress })
await n.send(agent, [
  n.call(PATH, Abis.tip20, 'approve', [thief.address, usd(40)]),
  n.call(Addresses.tip403Registry, Abis.tip403Registry, 'setReceivePolicy', [0n, 1n, thief.address]),
])
const unused = n.newKeyFor(owner)
writeFileSync(process.argv[2] ?? 'demo.env', `OWNER=${owner.address}\nexport OWNER_KEY=${ownerKey}\nUNUSED=${unused.accessKeyAddress}\nRPC=${n.RPC}\n`)
