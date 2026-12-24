# Contributing

Thanks for looking. This is a small personal project, and the code is meant to stay small enough to read in an afternoon.

## Before you write code

- **A security problem** does not go in an issue or a pull request. See [SECURITY.md](SECURITY.md).
- **A bug or an idea**: open an issue first. A failing test is the most useful bug report.
- **A new dependency** needs a strong reason. The library needs only viem at runtime.

## Running it

You need Node 22 or later. Some tests need a chain to talk to, and each kind has its own.

```bash
npm install --ignore-scripts
npm run typecheck
npm run test:offline     # no network
```

### The x402 tests

They need a local EVM chain from [Foundry](https://getfoundry.sh) (developed with 1.5.1):

```bash
anvil --port 8546 --silent &
npm run test:x402
```

The contract code they deploy is in `lab/x402/contracts.json`, compiled from the commits that file names. To build it again, clone those two repositories at those commits, run `forge build` with solc 0.8.28, and copy each contract's creation bytecode into the file.

### The Tempo tests

They need a Tempo node. Either use the public test network:

```bash
TEMPO_RPC_URL=https://rpc.moderato.tempo.xyz npm run test:tempo
```

or run a local node, which is faster. Download the [Tempo node](https://github.com/tempoxyz/tempo/releases) (developed with 1.19.4) and the development genesis file, `crates/chainspec/src/genesis/dev.json`, from the same tag of that repository. Then:

```bash
npx tsx lab/make-genesis.ts dev.json 14 dev-t14.json   # 14 = today's rules; 15 = the next version's
lab/start-node.sh dev-t14.json 8545                    # leave it running
npm run test:tempo
```

### The proofs

```bash
npm run proof    # Lean 4.37.1, no extra libraries
```

### The longer experiments

```bash
npm run lab                        # what survives a revoked key
npx tsx lab/adversary.ts 8 1       # random attacks on Tempo: trials, seed
npx tsx lab/x402/adversary.ts 8 1  # random attacks on x402
npx tsx lab/fifteen-minutes.ts     # the real wait, about 16 minutes
npx tsx lab/command-line.ts        # the same through the command line; run `npm run build` first
```

The lab scripts refuse to run on anything but a test network.

## What a change needs

- A test that fails without it. For a rule of the stop, remove the rule and confirm a test fails.
- If it changes the limit, the Lean model changes with it, and `npm run proof` still passes.
- Plain comments that say why, and what the limit of the approach is.
- Honest wording. If something is asked rather than proved, or run locally rather than on a public network, the documentation says so.

## What will not be merged

- Anything that reads a private key from an argument or writes one anywhere.
- Anything that makes the receipt claim more than the chain can show.
- A lab script that can run against mainnet.
- Telemetry.
