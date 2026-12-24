# Security policy

The off switch is the tool someone reaches for after a key is stolen, and its receipt states a limit that people will rely on. Reports of problems are welcome and taken seriously.

## Status

This is version 0.2.0. The code has not been audited or reviewed by anyone outside the project, and it has never been used with real money. It has been run on local test chains and on Tempo's public test network.

## Reporting a problem

Please report privately first, using the "Report a vulnerability" button on the repository's Security tab (GitHub private vulnerability reporting). Do not open a public issue for something that could put a user's funds at risk.

Useful to include: what you did, what you expected, what happened, and the commit you tested. A failing test is the best report.

This is a personal project maintained in spare time. Expect a first answer within a week.

## What counts

- More money leaving an account after a complete stop than the receipt's `atMost`.
- A route out of an account that `map` does not list and that the receipt's "not covered" list does not name.
- A receipt that `verify` accepts although it was edited, hides a route, or describes another block.
- A way for someone other than the owner to keep the stop from finishing, such as an action that always fails or a scan that never ends.
- A stop that reports `complete` while an action failed or a route is still open.
- The stop endpoint for sellers acting on a notice when the payer has not asked to close on the chain.
- A private key or a provider key written to a receipt, a log or an argument list, or a provider key sent to a host other than the one named in the probes file.
- A gap between the Lean model and the chain's real rules that makes a proved statement false in practice.

## Known limits, already documented

These are described in the README and in every receipt, and are not new findings, though better answers are welcome:

- Anything signed with the account's main key. On x402, that includes every one-off payment.
- What a dishonest seller takes from its own session during the wait. That is the limit, not a breach of it.
- Key permissions that were signed, never used, and that the owner does not know about.
- A chain node that lies to the tool.
- Tokens that are not built into Tempo, or that the owner did not name on x402.
- Answers from providers outside the chain, which are answers and not proof.

## Problems in other projects

If what you found is in Tempo, in an x402 contract, in a payment library or in a dependency rather than in this code, please report it to that project through its own security process.
