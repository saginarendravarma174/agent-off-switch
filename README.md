# Agent off switch

An AI agent on Tempo pays with its own key. When that key is stolen, or the agent misbehaves, the owner revokes it.
**Revoking the key does not stop the money.** This tool finds every place the agent can still spend, shuts them all,
and writes a receipt showing the most that can still leave. Anyone can check the receipt against the chain.

Status: tested on local Tempo nodes and on Tempo's public test network (Moderato). Not used on mainnet, and not audited.

## What a revoked key can still do

Every row except the last was run on Tempo's public test network, and on local nodes with today's rules (T14) and the next
version's (T15). `npm run lab` repeats them. The tests cover the last one.

| Way out | After revoking the key |
| --- | --- |
| New payment with the key | Blocked |
| Open payment session | **Still spends**, up to the whole deposit, to that session's seller |
| Allowance the key gave to someone | **Still spends**, up to the allowance |
| Key permission that was signed but never used | **Still works**. `revokeKey` answers `KeyNotFound` |
| Incoming payments redirected by the key (receive policy) | **Still redirected** |
| Exchange order the key placed | Stays open until it is cancelled |

Moving the account to new owners does not fix this either. The old main key can still sign for sessions that were
already open, and any extra key it planted earlier still works.

Tempo allows the session case on purpose. A seller holds signed IOUs that the chain has not seen yet. If revoking a key
cancelled them, a buyer could take the goods and then cancel the payment. So the stop has to give honest sellers time
to collect, and that is why there is a 15-minute wait.

## Use it

Needs Node 22 or newer. From this folder:

```sh
npm install && npm run build

# See every place money can still leave. Needs no key.
node dist/cli.js map --rpc $RPC --owner 0xYourAccount

# Show what the stop would do. Sends nothing.
node dist/cli.js stop --rpc $RPC --owner 0xYourAccount

# Do it, then wait out the 15 minutes and bring the rest back.
OWNER_KEY=0x... node dist/cli.js stop --rpc $RPC --owner 0xYourAccount --yes --wait

# Anyone can check the receipt, on any node they trust.
node dist/cli.js verify --rpc $RPC receipt.json

# Later: see what really left, compared with the receipt.
node dist/cli.js audit --rpc $RPC receipt.json
```

- **Passkey or multi-owner account:** run `stop` without `--yes` and give the printed calls to that wallet.
- **Account already emptied:** set `FEE_PAYER_KEY` so another account pays the fees.
- **Only one of several agents:** add `--agent 0xItsKey`. The other agents keep working.
- **Main key may be stolen:** move the account to new owners first, then stop.
- `node dist/cli.js --help` lists the rest.

## What the stop does

1. Revokes every access key.
2. Asks the chain to close every open session. Honest sellers collect what they earned, and the rest comes back.
3. Sets allowances to zero, cancels exchange orders and clears the receive policy.
4. Looks again, and repeats until nothing new turns up. This catches a thief who reopens something during the stop.
5. Writes the receipt.

Every action is its own transaction, except that allowances are cleared in groups. In one big transaction, a seller closing at the wrong moment would make the whole
stop fail.

## The limit on the receipt

After a complete stop, the most that can leave is the sum, over sessions still closing, of the deposit minus what the
seller has already collected. After 15 minutes the owner withdraws whatever is left.

- **Proved.** [`proof/OffSwitch.lean`](proof/OffSwitch.lean) shows, for a model of the rules, that no order of moves by
  the thief and the sellers can take more than this, that a dishonest seller can reach it exactly, and that no rule that sees
  only the chain could do better without cheating an honest seller. The model covers keys, unused permissions,
  allowances and sessions. It does not cover exchange orders or redirected income, which are checked by tests.
- **Attacked.** In 64 random trials on local nodes (6,844 attack attempts) the thief never took more than the receipt said. A crooked
  seller took exactly the limit every time, so a smaller number would have been false.
- **Run for real.** On the public test network, with the full 15-minute wait: the receipt said at most $58. An honest
  seller took its $5, a crooked one took its whole $8, and the other $45 came back to the owner. After that the stolen
  key could take nothing.
- **Bounded, not zero.** A thief working with the seller can still take what is in the session. Small deposits keep that small.

## For sellers

A close request on the chain is the real stop signal, because only the payer can make it. Sellers that already watch the chain need nothing else.
A seller can also accept a nudge, so it closes in seconds and the buyer's money is not left at risk:

```ts
import { mppxClose, stopEndpoint } from 'agent-off-switch'
import { tempo } from 'mppx/server'

const onStop = stopEndpoint({
  client, // reads the chain
  close: mppxClose({ superviseCloses: tempo.session.superviseCloses, client: payeeClient, store }),
})
// POST /.well-known/mpp-stop  { "chainId": 4217, "channelIds": ["0x..."] }
```

The nudge has no authority. The endpoint looks at the chain and does nothing unless the payer has asked to close.
The owner sends it with `--sellers sellers.json`, a file that maps each seller's address to its URL. The path is this project's own choice, not part of any standard.

## What it does not cover

- Anything signed with the main key itself.
- Key permissions that were signed, never used, and that you do not know about. The chain cannot show them. If you know
  the key, pass `--unused-key`. Otherwise only new owners cancel them all.
- Money already moved to another account, zone or chain, and access keys on a zone.
- Allowances and older sessions in tokens that are not built into Tempo (TIP-20). A thief can deploy a fake token that
  claims an allowance forever, so counting them would let the thief hold up the stop.
- Contracts holding the account's money under their own rules, such as vaults.
- Cards, prepaid credits and subscriptions outside Tempo. `--reported` copies what a provider says into the receipt,
  marked as not checked.
- The stop needs a node that gives honest answers. Use one you trust, and verify the receipt on a second one.
- Checking reads the account's whole history, because a receipt that starts late could hide an older route. On the public
  test network (50 million blocks) that took about 11 seconds.

## Run the tests

You need the [Tempo node](https://github.com/tempoxyz/tempo/releases) (tested with 1.19.4) and a genesis file from the
same repository:

```sh
npx tsx lab/make-genesis.ts <tempo>/crates/chainspec/src/genesis/dev.json 14 dev-t14.json
lab/start-node.sh dev-t14.json 8545      # leave it running
npm test                                 # another node: TEMPO_RPC_URL=https://rpc.moderato.tempo.xyz
npx tsx lab/adversary.ts 8 1             # random attacks: trials, seed
npx tsx lab/fifteen-minutes.ts           # the real wait, about 16 minutes
npx tsx lab/command-line.ts              # the same through the command line
lean proof/OffSwitch.lean                # Lean 4.37.1, no extra libraries
```

## Code map

`scan.ts` finds the routes, `bound.ts` works out the limit, `stop.ts` shuts them, `receipt.ts` writes and checks the
receipt, `seller.ts` is the seller side, and `cli.ts` is the command line.
