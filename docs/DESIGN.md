# Agent off switch: design

This page explains why the off switch is built the way it is: what it has to shut, the order it works in, what the number on the receipt means, and what it trusts. The [README](../README.md) is the short version.

## What it is for

A person lets an agent pay for things: a paid API, a report, compute by the second. The agent gets its own key, with limits. One day the key is stolen, or the agent goes wrong, and the owner revokes the key.

Revoking answers one question: can this key start something new? It does not answer the other one: what did this key already start that is still running? On Tempo there are five such things, and each needs a different answer.

| What the key left behind | Who can still take money | What answers it here |
|---|---|---|
| An open session with a seller | That seller, with IOUs the revoked key signs | A close request; a limit of what is unclaimed; 15 minutes |
| An allowance | The spender it named | Set to zero |
| A permission that was signed and never used | Whoever holds the signed permission | Register the key and revoke it in the same transaction |
| A receive policy that redirects income | Whoever the policy names | Reset to "accept everything" |
| An exchange order | Anyone who fills it | Cancelled |
| A second live key | That key, and it can undo the rest | Revoked first |

Two decisions follow from that table.

**Stop on the chain, not at the seller.** One could tell every seller "this agent is dead, stop serving it". But a message can be faked, can arrive late, and can be ignored by a seller working with the thief. A close request on the chain can only come from the payer, and the chain itself enforces it. So the stop is made of chain transactions, and the message to sellers is only a nudge to look.

**State a limit, not a promise of zero.** After the stop, money can still leave: a seller can collect from a closing session during the wait. Hiding that would make the tool useless at exactly the moment it matters. So the tool says the largest amount that can still leave, shows how to check it, and proves that no smaller true number exists.

## The pieces

```mermaid
flowchart LR
  subgraph you [The owner]
    K[Main key]
    C[Command line]
  end
  subgraph tool [Off switch]
    S[scan: find every route]
    B[bound: the most that can leave]
    P[stop: shut them, look again]
    R[receipt: write and verify]
  end
  N[(Chain node)]
  V[Anyone with a second node]
  E[Seller's stop endpoint]
  C --> S --> B --> R
  S --> P
  P -- one transaction per step, signed by --> K
  S <-. reads logs and state .-> N
  P -. sends .-> N
  P -. nudge: look at the chain .-> E
  R -- receipt.json --> V
  V -. rebuilds it from .-> N
```

| File | Job |
|---|---|
| `src/chain.ts` | Addresses, event definitions, and log reading in pages that a public node accepts. No decisions are made here |
| `src/scan.ts` | The map: every route out of an account at one block, read from logs and then confirmed against current state |
| `src/bound.ts` | The limit, as pure arithmetic over a snapshot. This is the part `proof/OffSwitch.lean` proves |
| `src/stop.ts` | `plan()` turns a snapshot into actions; `stop()` sends them and reads the chain again until nothing is left |
| `src/receipt.ts` | Builds the receipt, checks one against the chain, and audits what really left afterwards |
| `src/seller.ts` | The seller's side: an endpoint that closes a session once the payer has asked on the chain |
| `src/x402.ts` | The same four jobs for x402 on EVM chains |
| `src/probe.ts` | Asks a provider outside the chain whether a key still answers |
| `src/cli.ts` | The command line. The only file that reads a private key |

`scan`, `bound` and `plan` only read. The single place that signs is the `send` function handed to `stop`, so the library can be driven by any wallet: the command line passes one that signs with `OWNER_KEY`, and a passkey wallet can be given the planned calls instead.

## The life of a stop

```mermaid
sequenceDiagram
  participant You
  participant Tool as Off switch
  participant Chain
  participant Seller
  You->>Tool: stop this account
  Tool->>Chain: every key, session, allowance, order and policy of this account?
  Chain-->>Tool: 1 key, 3 sessions, 1 allowance
  Tool->>Chain: revoke the key
  Tool->>Chain: clear the allowance
  Tool->>Chain: ask to close each session
  Tool->>Chain: anything new?
  Chain-->>Tool: nothing
  Tool-->>You: receipt: at most $58, withdrawable from 23:25
  Tool-->>Seller: look at the chain (optional nudge)
  Seller->>Chain: close with the $5 I am owed
  Note over Chain: 15 minutes pass
  Tool->>Chain: withdraw what is left
  Chain-->>You: $45
```

## The rules of the stop

Each rule below came from an experiment in `lab/` that broke a simpler version.

**Keys first.** While any key is alive, a close request is not safe. A live key can add $0 to a session, which cancels its close request and resets the clock, at no cost. So every key is revoked before anything else is asked to close.

**One transaction per action.** Tempo lets an account batch calls, and one batch for the whole stop would be faster. But a batch fails as a whole. A seller that closes its session a moment earlier makes the "close" call in the batch fail, and then the key revocation in the same batch never happens either. The lab reproduces this. So each action stands alone, and many are sent at once. Allowances are the exception: clearing one on a built-in token cannot fail, so they share transactions, 20 at a time, because Tempo takes at most 32 calls per transaction.

**Look again until nothing changes.** A thief watching the chain can react during the stop: open a new session, give a new allowance. After every round the tool reads the chain again from the same starting block. It ends only when a fresh read finds nothing to do. A route that disappeared by itself, such as a session the seller closed, is not an error.

**Only built-in tokens count.** An allowance or an older session can be in any token, and a token is a contract that can answer anything. A thief can deploy one that claims the owner gave an allowance that can never be cleared, and then the stop would never finish. Tempo's own tokens (TIP-20) are part of the chain and cannot lie, so only those count. Everything else is listed as not covered.

**Amounts are read late.** With thousands of dust allowances, reading every amount before acting gives the thief time. During the stop the tool only asks whether a route exists. Amounts are read once, for whatever is left at the end.

**Unused permissions are burned, not revoked.** A key whose permission was signed but never registered is unknown to the chain, so `revokeKey` answers `KeyNotFound`. The tool registers it with no powers and revokes it in the same transaction. After that the chain refuses to register it ever again. The owner has to name such keys, because the chain cannot list what it has never seen.

**The receive policy is reset.** A policy that blocks incoming money also blocks a seller's refund, and lets a named party claim what was blocked. Unless told otherwise, the stop puts it back to "accept everything".

## The limit

After a complete stop, the most that can leave is:

> the sum, over sessions that are closing, of the deposit minus what the seller has already collected

Nothing else can move money without the main key, and each closing session can pay only its own seller, only up to its deposit, and only until the owner withdraws.

`proof/OffSwitch.lean` checks this for a model of the rules: one token, any number of sessions, keys, signed permissions and allowances, and an attacker who holds every old key, every IOU signer and every seller and may act in any order for any length of time.

| Theorem | In plain words |
|---|---|
| `ceiling` | After a complete stop, no sequence of steps takes more than the limit |
| `tight` | Sellers working with the thief can reach it exactly, so a smaller honest number is impossible |
| `shrinks` | The limit never goes back up |
| `needs_revoked_keys`, `needs_no_allowance`, `needs_burned_permissions` | Leaving out any one part of the stop breaks the limit |
| `no_free_lunch` | Any rule that sees only the chain and always lets an honest seller cash what it earned also lets a thief take the whole remaining deposit |

The last one is why the stop cannot be instant. The chain cannot tell an IOU the agent signed before the stop from one a thief signed after. The only ways to lose less are a seller that agrees to close, or smaller deposits.

What the proof does not cover: exchange orders and redirected income, which are checked by tests; the code itself, which is tied to the model only by having the same arithmetic in `bound.ts`; and Tempo's own implementation of its rules.

## The receipt

| Field | Meaning |
|---|---|
| `owner`, `chainId`, `agents` | Which account, on which chain, and whether the stop was limited to some agents |
| `block` | Number, hash and time of the block the receipt describes |
| `fromBlock` | Where the scan started |
| `routes` | Everything still open at that block. After a complete stop: closing sessions only |
| `complete` | True when every route is shut or closing, so `atMost` is a hard limit |
| `atMost` | The limit, per token, in base units |
| `withdrawableFrom` | The time from which the owner can withdraw everything left |
| `openEnded` | Routes with no fixed ceiling. Empty when `complete` |
| `reported` | Answers from providers outside the chain, each marked as asked or as copied |
| `notCovered` | The limits of the receipt, in plain sentences |
| `digest` | Hash of everything above, with keys sorted |

`verify` does not trust any of it. It reads the account again from block 0 at the receipt's block, builds a fresh receipt and compares field by field. Reading from block 0 matters: a receipt that starts at a later block could leave out an older session, and an account can look unused at a given block without being unused, because Tempo transactions with expiring nonces do not raise the account's nonce.

`audit` reads what happened after the receipt: how much each seller collected and how much came back. If more left than the receipt allowed, it says so and exits with an error.

## x402 on EVM chains

The same idea, with different parts. A payer on an EVM chain has no access keys, so there is nothing to revoke. What an agent leaves behind is money sitting in escrow contracts, and approvals.

| Tempo | x402 on EVM | Difference that matters |
|---|---|---|
| Session in the built-in escrow | Channel in `x402BatchSettlement` | The wait is set per channel, from 15 minutes to 30 days, not fixed at 15 minutes |
| `requestClose`, then `withdraw` | `initiateWithdraw`, then `finalizeWithdraw` | Same two steps, under other names |
| Nothing like it | Hold in the `AuthCaptureEscrow` of base/commerce-payments | Cannot be shortened; ends at `authorizationExpiry`, then `reclaim` |
| Allowance on a built-in token | ERC-20 allowance, including the one to Permit2 | Only tokens the owner names count |
| Access key | The account's own key | Cannot be revoked; the only answer is to move the balance |

Two things are worth knowing.

**Neither escrow indexes the payer.** `ChannelCreated` and `PaymentAuthorized` carry the payer inside the event data, not as a searchable field. So the scan reads every such event the contract ever emitted and filters. On a busy chain, pass `--from-block` with a block from before the account's first use; `verify` still reads everything.

**The limit is the same arithmetic.** For channels: balance minus what was claimed. For holds: what can still be captured. `proof/X402.lean` proves the ceiling and that it is exact, for a model with channels, holds and allowances. The limit holds whether or not a withdrawal is waiting; asking to withdraw decides when the exposure ends, not how large it is.

## Checks outside the chain

A prepaid balance, a card or an API key cannot be read from any chain. `probe.ts` does the only thing available: it sends one read-only request to the provider, with the key itself, and records what came back.

- A 401 or 403 means the key is dead. For providers that answer 200 for a cancelled card, a JSON field can be named instead.
- The key is read from an environment variable named in the probes file. It is sent to the named host only, over https only, and a redirect is treated as a failure so the key cannot be forwarded.
- The answer goes into the receipt as `asked`, with the host and the time. It is not part of `atMost` and not part of `complete`.

This is deliberately weak evidence, labelled as such. It tells the reader of a receipt what one provider said at one moment.

## What it trusts

| Trusted | For what | If it is wrong |
|---|---|---|
| The node behind `--rpc` | Every read, and delivering the transactions | A lying node can hide a route. Verify the receipt on a second node |
| Tempo's built-in contracts | Enforcing close requests, revocations and the wait | Outside this tool's reach |
| The x402 and commerce-payments escrow contracts | The same, on EVM chains | Outside this tool's reach |
| The main key's holder | Being the real owner | Anything signed with the main key is not covered |
| A provider asked by a probe | Its own answer | The receipt says it is an answer, not a proof |

Not trusted: sellers, the agent, any old key, any token that is not built in or named, the author of a receipt, and the stop notice sent to sellers.

## Choices and their costs

- **A wait instead of an instant stop.** Honest sellers keep what they earned. The cost is up to 15 minutes in which a dishonest seller can take its whole deposit.
- **Many transactions instead of one.** The stop cannot be sabotaged by one failing call. The cost is more fees, and a moment in which some routes are shut and others not yet; keys go first to make that moment harmless.
- **Reading the whole history when checking.** A late-starting receipt cannot hide anything. The cost is time: about 11 seconds on the public test network, more on a slower node.
- **Ignoring tokens that are not built in or named.** A fake token cannot stall the stop. The cost is that a real allowance in such a token is not shut, and the receipt says so.
- **Naming unused keys by hand.** The chain cannot list them. The cost is that one you forgot stays usable until the account moves to new owners.
- **No message standard.** The stop notice is a path of this project's own choosing. Sellers that watch the chain need nothing from it.
