<h1 align="center">Agent off switch</h1>

<p align="center">
  <b>Stop an AI agent's spending, and prove the most that can still leave.</b><br>
  Revoking an agent's key does not stop its money. This tool finds every place the agent can still spend,<br>
  shuts them all, and writes a receipt that anyone can check against the chain.
</p>

<p align="center">
  <a href="https://github.com/saginarendravarma174/agent-off-switch/actions/workflows/ci.yml"><img src="https://github.com/saginarendravarma174/agent-off-switch/actions/workflows/ci.yml/badge.svg" alt="Build check"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-blue" alt="MIT licence"></a>
</p>

<p align="center">
  <img src="docs/img/overview.svg" width="100%" alt="An AI agent's key is stolen and the owner revokes it. New payments are blocked, but a payment session the key opened still pays the seller. The off switch asks the chain to close every session and shuts every other route. A receipt states the most that can still leave, and after a 15-minute wait the rest of the deposit comes back.">
</p>

> **Version 0.2.0. Not audited, and never used with real money.** Nobody outside the project has reviewed the code. Everything below was run on local test chains and on Tempo's public test network, with play money. What has been tested is under [Tested](#tested), what it does not cover is under [What it stops, and what it does not](#what-it-stops-and-what-it-does-not), and the terms are in the [Disclaimer](#disclaimer).

It works on two payment systems for agents: **Tempo** (the Machine Payments Protocol, MPP) and **x402** on EVM chains such as Base.

## Contents

| Understand it | Use it | Trust it |
|---|---|---|
| [The problem](#the-problem) | [Try it](#try-it) | [What it stops, and what it does not](#what-it-stops-and-what-it-does-not) |
| [How it works](#how-it-works) | [The receipt](#the-receipt) | [Scorecard](#scorecard) |
| [Where it fits](#where-it-fits) | [x402 on EVM chains](#x402-on-evm-chains) | [Tested](#tested) |
| [Related work](#related-work) | [Cards and credits outside the chain](#cards-and-credits-outside-the-chain) | [Scope](#scope) |
| [Design notes](docs/DESIGN.md) | [For sellers](#for-sellers) | [Security](#security) |
| | [Development](#development) | [Disclaimer](#disclaimer) |

## The problem

An AI agent that pays does so with its own key. When that key is stolen, or the agent starts misbehaving, the owner revokes it. Every wallet offers that button, and it feels like the end of the matter.

It is not. Before it was revoked, the key set things up that keep working without it:

- **A payment session stays open.** The agent put a deposit aside for a seller. The revoked key can still sign IOUs for that deposit, and the seller can still cash them, up to the whole amount.
- **An allowance stays valid.** Anyone the key allowed to pull money can still pull it.
- **A permission that was signed but never used still works.** The chain has never seen it, so there is nothing to revoke. Whoever holds it can switch the key on later.
- **Incoming money stays redirected.** If the key changed where payments to the account go, they keep going there.
- **An exchange order stays open** until someone cancels it.

<p align="center">
  <img src="docs/img/survivors.svg" width="100%" alt="Left, revoking the key and nothing else: a new payment with the key is blocked, but an open session still pays, an allowance still spends, an unused key permission still works, redirected income stays redirected and an exchange order stays open. Right, after the off switch: every key is revoked, every session is closing and capped at its deposit, allowances are cleared, the unused permission is burned, the receive policy is reset and orders are cancelled.">
</p>

The session case is allowed on purpose. A seller holds signed IOUs that the chain has not seen yet. If revoking a key cancelled them, a buyer could take the goods and then cancel the payment. So a stop has to give honest sellers time to collect, and that is why there is a wait. The same reasoning is behind [`proof/OffSwitch.lean`](proof/OffSwitch.lean), which shows that no rule that sees only the chain can do better without cheating an honest seller.

Moving the account to new owners does not fix it either. The old main key can still sign for sessions that were already open, and any extra key it planted earlier still works.

## How it works

The off switch does three things: it **maps** every route out of the account, it **stops** them in an order that cannot be undone halfway, and it writes a **receipt**.

<p align="center">
  <img src="docs/img/steps.svg" width="100%" alt="Five steps in order: revoke every access key first, because a live key could undo the rest; reset the receive policy; clear every allowance; cancel exchange orders; ask the chain to close every session. Then the chain is read again and the steps repeat until nothing new turns up. Last, the receipt is written.">
</p>

| Step | What it does | Why |
|---|---|---|
| 1. Revoke keys | Revokes every access key. Burns a signed, unused permission if you name its key. | Keys go first. A live key can cancel a close request with a free $0 top-up. |
| 2. Reset income | Puts the receive policy back to "accept everything". | Otherwise money sent to you can be held back for someone else, and refunds can fail. |
| 3. Clear allowances | Sets every allowance on Tempo's built-in tokens to zero. | An old approval lets someone pull money at any time. |
| 4. Cancel orders | Cancels the account's open exchange orders. | An open order can swap your money for a worthless token. |
| 5. Close sessions | Asks the chain to close every session, including the older contract-backed kind. | Sellers get 15 minutes to collect what they are owed. The rest returns to you. |
| Then | Reads the chain again and repeats until nothing new turns up. | This catches a thief who reopens something while the stop is running. |

Every action is its own transaction, except that allowances are cleared in groups of 20. One big transaction would be simpler, but a seller closing at the wrong moment would make the whole stop fail.

### The fifteen minutes

After a complete stop, the only money still at risk is what sits in sessions that are closing. A seller can collect from a closing session for 15 minutes. Then the owner withdraws whatever is left.

<p align="center">
  <img src="docs/img/timeline.svg" width="100%" alt="A real run on Tempo's public test network. Three sessions are open at the stop: 20 dollars with an honest seller, 8 dollars with a dishonest seller and 30 dollars with a silent seller. The receipt says at most 58 dollars can still leave. During the 15 minutes the honest seller collects the 5 dollars it delivered and the dishonest seller takes its whole 8 dollars with a fresh IOU from the dead key. Then 45 dollars come back, and the stolen key is refused.">
</p>

So the limit is **bounded, not zero**. A thief who works with the seller can still take what is in that seller's session. Small deposits keep that small.

## Try it

You need Node 22 or later. Nothing is published to npm yet, so it runs from a clone.

```bash
git clone https://github.com/saginarendravarma174/agent-off-switch.git
cd agent-off-switch
npm install --ignore-scripts
npm run build
```

Looking needs no key. `map` lists every place money can still leave an account. This is from a local test node, with the addresses shortened:

```
$ node dist/cli.js map --rpc http://127.0.0.1:8545 --owner 0xc992…f7e9

Account 0xc992…f7e9
Chain 1337, block 1607, 2026-12-24 06:52:30 UTC

  Allowance to 0x6cac…a54a: OPEN, 40 pathUSD
  Key 0xe781…084a: LIVE, no spending limit
  Session with 0x3262…b61c: up to 20 pathUSD, OPEN

  Most that can still leave: NO FIXED LIMIT while the routes marked OPEN or LIVE remain
```

`stop` without `--yes` shows the plan and sends nothing. With `--yes` it does it:

```bash
# Show what the stop would do. Sends nothing.
node dist/cli.js stop --rpc $RPC --owner 0xYourAccount

# Do it, wait out the 15 minutes, and bring the rest back.
OWNER_KEY=0x... node dist/cli.js stop --rpc $RPC --owner 0xYourAccount --yes --wait

# Anyone can check the receipt, on any node they trust.
node dist/cli.js verify --rpc $RPC receipt.json

# Later: what really left, compared with the receipt.
node dist/cli.js audit --rpc $RPC receipt.json
```

The key is read from the `OWNER_KEY` environment variable, never from an argument, and it is not written anywhere.

| Situation | What to do |
|---|---|
| Passkey or multi-owner account | Run `stop` without `--yes` and give the printed calls to that wallet, one transaction per step. |
| The account was already emptied | Set `FEE_PAYER_KEY` so another account pays the fees. |
| Only one of several agents went wrong | Add `--agent 0xItsKey`. The other agents keep working. |
| The main key itself may be stolen | Move the account to new owners first, then stop. |
| You signed a key permission that was never used | Add `--unused-key 0xThatKey`. The chain cannot list these for you. |

A full walk-through on the public test network, with the real 15-minute wait, is in [TESTNET.md](TESTNET.md). `node dist/cli.js --help` lists every option.

## The receipt

The receipt is a small JSON file. It says which block it describes, what is still closing, the most that can still leave, and from when the rest can be withdrawn. It also lists, in plain words, what it does not cover.

<p align="center">
  <img src="docs/img/receipt.svg" width="100%" alt="A receipt with the owner, block, routes, limit, withdrawal time and digest. Anyone can verify it on any node: the digest shows the file was not edited, the block hash shows it describes this chain's history, the routes are read again from the account's whole history so none is hidden, and the limit is worked out again from those routes.">
</p>

Nobody has to trust whoever wrote it. `verify` rebuilds the receipt from the chain on a node of your choice and compares:

- **Edited afterwards?** The digest no longer matches.
- **Hides a session, or starts late to skip an older one?** The check reads the account's whole history, so the routes no longer match. On the public test network (about 50 million blocks) that took about 11 seconds.
- **From another chain history?** The block hash differs.

The number on it is backed three ways:

- **Proved.** [`proof/OffSwitch.lean`](proof/OffSwitch.lean) shows, for a model of Tempo's rules, that no order of moves by the thief and the sellers takes more than the limit, that a dishonest seller can reach it exactly, and that leaving out any part of the stop breaks it. [`proof/X402.lean`](proof/X402.lean) does the same for x402's channels and holds. The Tempo model covers keys, unused permissions, allowances and sessions. Exchange orders and redirected income are covered by tests, not by the proof.
- **Attacked.** On Tempo, 64 random trials on local nodes (6,844 attack attempts): the thief never took more than the receipt said, and a dishonest seller took exactly the limit every time, so a smaller number would have been false. On x402, 46 trials (709 attempts) with the same result.
- **Run for real.** The run in the picture above, on Tempo's public test network with the full wait.

## x402 on EVM chains

Point `--rpc` at a chain that is not a Tempo network and the tool reads it as x402. A payer there has no access keys to revoke, so the routes are different:

| Way out | Why revoking nothing helps | What the stop does |
|---|---|---|
| **Prepaid channel** (the `batch-settlement` scheme) | The seller can claim up to the whole balance with IOUs from the channel's voucher key. | Asks to withdraw everything. The loss is capped at what is unclaimed, and ends after the channel's own delay, which is between 15 minutes and 30 days. |
| **Payment hold** (the `auth-capture` scheme) | Its operator can take the held money until the hold expires. | Nothing can shorten a hold. The receipt gives the amount and the end, and the money is taken back when it expires. |
| **Allowance**, including the one Permit2 payments draw on | A spender can pull money at any time. | Sets it to zero. |
| **One-off payment** (the `exact` scheme) | The account's own key signs these, and nothing can switch that key off. | `--sweep-to 0xSafeAddress` moves what the account holds somewhere else. If the key is stolen this is a race against the thief, not a limit. |

```bash
node dist/cli.js map  --rpc $BASE_RPC --owner 0xYourAccount
OWNER_KEY=0x... node dist/cli.js stop --rpc $BASE_RPC --owner 0xYourAccount --yes --wait
```

- **Only tokens you name count.** USDC is the default on Base and Base Sepolia; add others with `--token`. A token is a contract that can report anything, so one that nobody named is ignored. Otherwise a thief could hold up the stop with fake ones.
- **`--agent 0xVoucherKey`** limits the stop to the channels that key signs for.
- The x402 part has been run on a local chain with the projects' own contract code, not on a public network. See [Tested](#tested).

## Cards and credits outside the chain

An agent often also holds things no chain can show: a prepaid balance with a model provider, a virtual card, an API key. The only check available is to ask the provider, using the key itself, whether it still answers.

```json
[
  { "preset": "openrouter", "secretEnv": "AGENT_OPENROUTER_KEY" },
  { "name": "Agent card", "url": "https://api.example.com/v1/cards/card_123", "secretEnv": "CARD_API_KEY",
    "stoppedIf": { "path": "status", "in": ["canceled", "inactive"] } }
]
```

`node dist/cli.js probe probes.json` asks each one and prints a line per answer, in this form:

```
  OpenRouter credits: stopped (asked openrouter.ai at 2026-12-24T06:35:24.040Z; an answer, not proof)
  Agent card: open (asked api.example.com at 2026-12-24T06:35:24.112Z; an answer, not proof)
```

Pass the same file to `stop` with `--probes` and the answers go into the receipt. They are marked as **asked**, never as proved: they show what one provider said at one moment. The key is read from the environment variable you name, sent only to the host you name over https, never follows a redirect, and is not written to the receipt. `--reported FILE` still copies statements you got some other way, marked as not checked.

The `openrouter` entry follows OpenRouter's published API reference. It has been tested against a stand-in server, not against OpenRouter itself.

## What it stops, and what it does not

| Stops or caps | How |
|---|---|
| A revoked or stolen agent key spending from an open session | Every session is asked to close. The loss is capped at what is left in it, for 15 minutes. |
| Someone pulling money with an old allowance | Cleared. |
| A signed key permission that was never used | Burned, when you name the key. |
| Income redirected by the key | The receive policy is reset. |
| An open exchange order | Cancelled. |
| A thief reopening something during the stop | The chain is read again after every round until nothing new turns up. |
| A thief stalling the stop with fake tokens or thousands of allowances | Only Tempo's built-in tokens count, keys go first, and amounts are read only when needed. |
| A receipt that was edited, hides a route or starts late | `verify` rebuilds it from the whole history. |

Does not cover:

- **Anything signed with the account's main key itself.** If that key may be stolen, move the account to new owners first, then stop. On x402 there is no such move: the account's own key signs every one-off payment.
- **Key permissions that were signed, never used, and that you do not know about.** The chain cannot show them. Only new owners cancel them all.
- **What a dishonest seller takes from its own session during the wait.** That is the limit on the receipt, not a failure of it.
- **Money already moved** to another account, zone or chain, and access keys on a zone.
- **Tokens that are not built into Tempo**, and on x402 tokens you did not name.
- **Contracts that hold the account's money under their own rules**, such as vaults, and on x402 permissions a smart account gave to other keys.
- **A node that lies.** The stop believes the node you point it at. Use one you trust, and verify the receipt on a second one.
- **Cards and credits** beyond what a provider answers when asked.

## Scorecard

The same attacks, against "revoke the key" and against the off switch. `npm run lab` repeats the left column on a local Tempo node and on the public test network; the tests cover the right one. Results on 2026-12-24, local node, today's rules (T14):

| # | After the key is revoked | Revoking alone | After the off switch |
|---|---|---|---|
| 1 | The key sends a new payment of $10 | not paid | not paid |
| 2 | The key signs a new $50 IOU on its open session, and the seller cashes it | paid $50 | **at most what was unclaimed, for 15 minutes; then refused** |
| 3 | A spender uses a $40 allowance the key gave | paid $40 | **refused** |
| 4 | A key permission that was signed and never used is switched on, and sends $10 | paid $10 | **refused**, when the key was named |
| 5 | A customer pays the owner $25 and the thief claims it through the receive policy | taken $25 | **arrives** |
| 6 | The account moves to new owners, and the old key signs a new $50 IOU | paid $50 | **capped the same way as row 2** |
| 7 | The account moves to new owners, and an extra key the old one planted sends $20 | paid $20 | **refused** |

Read it plainly. Row 1 is what revoking already does; the off switch adds nothing there. In rows 2 and 6 money can still leave after the stop, up to the limit on the receipt, because the chain lets sellers collect during the wait.

## For sellers

A close request on the chain is the real stop signal, because only the payer can make it. A seller that already watches the chain needs nothing else.

A seller can also accept a nudge, so that it closes in seconds and the buyer's money is not left at risk for the whole wait:

```ts
import { mppxClose, stopEndpoint } from 'agent-off-switch'
import { tempo } from 'mppx/server'

const onStop = stopEndpoint({
  client, // reads the chain
  close: mppxClose({ superviseCloses: tempo.session.superviseCloses, client: payeeClient, store }),
})
// POST /.well-known/mpp-stop  { "chainId": 4217, "channelIds": ["0x..."] }
```

The nudge carries no authority. The endpoint looks at the chain and does nothing unless the payer has asked to close. The owner sends it with `--sellers sellers.json`, a file that maps each seller's address to its URL. The path is this project's own choice and not part of any standard.

## Where it fits

<p align="center">
  <img src="docs/img/where-it-fits.svg" width="100%" alt="Left: the life of an agent that pays. While it runs, limits and approvals hold it back. When something goes wrong the owner revokes its key. The off switch is the step after: it shuts what is still open and proves the limit. Right: coverage. Tempo is checked on the chain, proved and run on the public test network. x402 on EVM chains is proved and run on a local chain only. Cards and credits outside any chain are asked about, which is an answer and not a proof. The account's own main key and vaults are not covered.">
</p>

Most protection for agents works while the agent runs: spending limits, approvals, a wallet such as [Tagout](https://github.com/saginarendravarma174/tagout) that keeps the key away from the agent. Those decide what an agent may spend. This project is about the moment after the decision to end it: what is still open, how to shut it, and what the worst case is from now on.

## Tested

- **Tempo, 15 tests on a real node** (`npm run test:tempo`), on local nodes with today's rules (T14) and the next version's (T15), and on the public test network: a full stop with a real MPP seller and client; a seller closing in the middle of the stop; a leftover key that cancels a close; one agent stopped while others keep working; an emptied account with someone else paying fees; older contract-backed sessions; fake tokens and a flood of allowances; edited, late and hiding receipts.
- **x402, 5 tests on a local chain** (`npm run test:x402`), with the contract code of [x402's batch-settlement channel](https://github.com/x402-foundation/x402/tree/main/contracts/evm) and of the [auth-capture escrow](https://github.com/base/commerce-payments): channels, holds, allowances, one agent among several, sweeping, and the command line from `map` to `audit`.
- **4 tests with no network** (`npm run test:offline`): the checks outside the chain against a stand-in provider, and reading logs from a node that refuses busy ranges.
- **Random attacks.** `lab/adversary.ts`: 64 trials, 6,844 attempts on Tempo. `lab/x402/adversary.ts`: 46 trials, 709 attempts on x402. No attacker took more than the receipt said, and every greedy one took exactly the limit.
- **Proofs.** `npm run proof` checks both Lean files with Lean 4.37.1 and no extra libraries.
- **A real 15-minute run on Tempo's public test network**, through the library and again through the command line. [TESTNET.md](TESTNET.md) has the steps and the results.
- **Not done:** no run on Tempo mainnet or on any public EVM network, no run against a real card or credits provider, and no outside review.

## Development

```bash
npm run typecheck
npm run test:offline   # 4 tests, no network
npm run test:x402      # 5 tests; needs Foundry's anvil on port 8546
npm run test:tempo     # 15 tests; needs a local Tempo node on port 8545, or TEMPO_RPC_URL
npm run proof          # needs Lean 4
```

- About 1,700 lines of TypeScript in `src/`, in 10 files. `scan.ts` finds the routes, `bound.ts` works out the limit, `stop.ts` shuts them, `receipt.ts` writes and checks the receipt, `seller.ts` is the seller side, `x402.ts` is the same for x402, `probe.ts` asks providers outside the chain, and `cli.ts` is the command line.
- One package at runtime: viem.
- No telemetry. The only network use is the chain endpoint you pass, the seller addresses you list, and the providers you name in a probes file.
- The diagrams on this page are hand-written SVG files in `docs/img/`, animated with CSS only: no script, no outside fonts or links.

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to start the two local chains.

## Scope

Version 0.2 does one job: after the decision to stop an agent, shut what it can still spend from and state the limit. It does not decide when to stop an agent, and it does not limit an agent while it runs.

- Tempo: mainnet, the Moderato test network and local nodes are recognised. Only the test network and local nodes have been used.
- x402: EVM chains with the batch-settlement contract and the two auth-capture escrows that the x402 specification names. Other x402 networks (Solana and the rest) are outside this version.

## Related work

The parts of this exist elsewhere, and this project does not claim the idea is new. As of December 2026:

- Tempo's own design accepts that a revoked key can still sign for an open session, and says so. The MPP session specification has open proposals on sellers watching the chain for close requests and on rotated owners.
- Approval revokers for ordinary wallets, such as Revoke.cash, clear token allowances. They do not know about agent sessions, access keys or holds.
- A study posted on ethresear.ch (topic 26358) found that 359 of 406 tokens still honour old keys after a key change, and GhostKey looks at the same problem. Neither covers agent payment sessions.
- RelPay (arXiv 2612.20927) tests how agent payment protocols behave under failure, including silent closes that leave sellers unpaid. It is why the stop here lets honest sellers collect.

What this project tries to add is the whole job in one place for someone who has just revoked an agent's key: every route found, all of them shut, and a limit that can be checked and is proved.

## Security

See [SECURITY.md](SECURITY.md) for how to report a problem. Please do not open a public issue for anything that could put a user's funds at risk.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

- **Experimental and unaudited.** This software has had no independent security review. It may contain mistakes that lose funds, or that report a limit that is wrong.
- **No warranty.** It is provided "as is" under the [MIT licence](LICENSE), without warranty of any kind. You use it at your own risk, and you alone are responsible for your keys, your funds and what your agents do.
- **Not financial, legal or security advice.**
- **Test networks first.** It has never been run with real money. Try it with play money before you rely on it.
- **A personal project.** It is not affiliated with, endorsed by or supported by any company, including the author's employer and the makers of the protocols, wallets, libraries and agents it works with. Their names belong to their owners.

## License

[MIT](LICENSE).
