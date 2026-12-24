# Trying the off switch on a test network

Everything here uses play money. Nothing on this page touches Tempo mainnet or any real funds.

There are three ways to try it, from quickest to most complete:

| What | Where it runs | Time |
|---|---|---|
| [See what survives a revoked key](#1-see-what-survives-a-revoked-key) | Tempo's public test network, or a local node | 2 minutes |
| [A whole stop, with the real wait](#2-a-whole-stop-with-the-real-wait) | The same | 16 minutes |
| [The x402 side](#4-the-x402-side) | A local EVM chain | 1 minute |

## What these runs do not show

They do not show behaviour on mainnet, with real sellers, or under real network load. The sellers here are scripts on the same machine. The x402 part has not been run on any public network.

## Setup

You need Node 22 or later.

```bash
git clone https://github.com/saginarendravarma174/agent-off-switch.git
cd agent-off-switch
npm install --ignore-scripts
npm run build
export TEMPO_RPC_URL=https://rpc.moderato.tempo.xyz   # Tempo's public test network, Moderato
```

The scripts create fresh accounts each time and fill them from the test network's own faucet. They refuse to run on any chain that is not a Tempo test network.

To use a local node instead, see [CONTRIBUTING.md](CONTRIBUTING.md) and leave `TEMPO_RPC_URL` unset.

## 1. See what survives a revoked key

```bash
npm run lab
```

This opens each kind of route with an agent key, revokes the key the way a wallet would, then tries to spend. It prints one row per attempt: what was done before, what the attacker tried, and how much it took. Rows that end in `$0.00` were refused, and the reason is shown.

Results on a local node with today's rules (T14), 2026-12-24. The public test network gave the same answers on 2026-12-23.

| Route | Done beforehand | Attack | Taken |
|---|---|---|---|
| New payment with the key | revoked | transfer $10 | $0, refused: `KeyAlreadyRevoked` |
| Open payment session | revoked | sign a new $50 IOU, seller settles | **$50** |
| Session with close requested | revoked, close requested | sign a new $50 IOU inside the 15 minutes | **$50** |
| Token allowance the agent gave | revoked | spender pulls $40 | **$40** |
| Signed key permission not used yet | revoke attempt answers `KeyNotFound` | agent registers it later and sends $10 | **$10** |
| The same, after register-then-revoke | key burned | agent registers it later and sends $10 | $0, refused: `KeyAlreadyRevoked` |
| Incoming money redirected | revoked | a customer pays the owner $25, attacker claims it | **$25** |
| Refund blocked by the receive policy | revoked, close requested | honest seller cannot return the $50 | refused: `PolicyForbids` |
| Retired main key: new payment | account moved to new owners | transfer $10 | $0, refused |
| Retired main key: open session | account moved to new owners | old key signs a new $50 IOU | **$50** |
| Extra key planted by the old main key | account moved to new owners | planted key sends $20 | **$20** |
| Close cancelled by a leftover key | close requested, another key left alive | free $0 top-up | the 15-minute clock starts again |
| All-in-one stop sabotaged | seller closed one session first | the whole batch fails | the key stays alive |

The last two rows are why the stop revokes keys first and sends each action as its own transaction.

## 2. A whole stop, with the real wait

```bash
npx tsx lab/fifteen-minutes.ts
```

One owner, one agent key, three sessions: $20 with an honest seller, $8 with a dishonest one, $30 with one that never answers. The script stops the account, lets the sellers act during the wait, then withdraws.

What to expect, with the times of the run on the public test network on 2026-12-23 (UTC):

| When | What happens | Limit on the receipt |
|---|---|---|
| Stop | Key revoked, three close requests sent. The receipt verifies against the chain | at most $58 |
| Shortly after | The honest seller closes for the $5 it delivered | at most $38 |
| Shortly after | The dishonest seller takes its whole $8 with a fresh IOU from the dead key | at most $30 |
| Before the wait ends | The owner tries to withdraw the silent seller's $30 early | refused |
| 15 minutes after the stop | The owner withdraws what is left | nothing open |
| Afterwards | The dead key and the silent seller try to take the $30 | refused: `ChannelNotFound` |

The audit at the end reported $13 left of at most $58, within the limit, and $45 back with the owner.

## 3. The same through the command line

```bash
npx tsx lab/command-line.ts
```

This runs `dist/cli.js stop --yes --wait` the way an owner would, in a harder setting: the thief has emptied the account, so another account pays the fees (`FEE_PAYER_KEY`); one seller answers the stop notice and closes at once; another never answers. It ends by printing the exit code and what came back.

On the public test network on 2026-12-23 it ended with exit code 0, no sessions left, and the expected $45.00 back with the owner.

To do the same by hand on an account of your own, on a test network:

```bash
node dist/cli.js map  --rpc $TEMPO_RPC_URL --owner 0xYourTestAccount
node dist/cli.js stop --rpc $TEMPO_RPC_URL --owner 0xYourTestAccount            # the plan, nothing sent
OWNER_KEY=0x... node dist/cli.js stop --rpc $TEMPO_RPC_URL --owner 0xYourTestAccount --yes --wait
node dist/cli.js verify --rpc $TEMPO_RPC_URL receipt.json
node dist/cli.js audit  --rpc $TEMPO_RPC_URL receipt.json
```

## 4. The x402 side

The x402 part runs on a local EVM chain, with the contract code of x402's batch-settlement channel and of the auth-capture escrow. You need [Foundry](https://getfoundry.sh) for `anvil`.

```bash
anvil --port 8546 --silent &
npm run test:x402
npx tsx lab/x402/adversary.ts 8 1     # random attacks: trials, seed
```

The tests open channels and holds for a payer, stop, let sellers and a thief act during the wait, move the chain's clock forward, and check that what left is within the receipt. The last test drives the command line from `map` to `audit`.

The random attacks print one line per trial:

```
trial 0: greedy attacker took $32.619439 of a limit of $32.619439
trial 1: random attacker took $0.441655 of a limit of $10.152906
```

A greedy attacker takes as much as the contracts allow, and always lands exactly on the limit. That is the point: the limit is not a loose estimate.

## Worth noting as you go

- **`map` needs no key.** You can point it at any account.
- **The stop prints each action as it is confirmed.** If one fails, the reason is printed, the stop carries on, and the result says it is not complete.
- **The receipt is rewritten when something changes**, so the file always describes the latest state.
- **Reading a long history takes a moment.** On the public test network, a check from block 0 over about 50 million blocks took about 11 seconds.

## If something looks wrong

| You see | Likely cause |
|---|---|
| `chain N is not a Tempo test network` | A lab script was pointed at mainnet or at another chain. They refuse on purpose |
| `OWNER_KEY belongs to 0x…, not to 0x…` | The key in the environment is not the main key of the account given with `--owner` |
| `THE STOP IS NOT COMPLETE` | An action failed or a route is still open. The lines below it name each one. Running `stop` again is safe |
| `The receipt is WRONG` | The file was edited, or it describes another chain or another block history |
| The x402 tests cannot connect | `anvil` is not running on port 8546, or `X402_RPC_URL` points elsewhere |

## Afterwards

Nothing needs cleaning up on a public test network: the accounts were made for the run and hold play money. Stop a local node or `anvil` with Ctrl-C.
