// Writes a local genesis with a chosen Tempo rule set, from the dev genesis in the tempo repository.
// usage: tsx lab/make-genesis.ts <tempo>/crates/chainspec/src/genesis/dev.json 14 dev-t14.json
import { readFileSync, writeFileSync } from 'node:fs'

const [source, last, target] = process.argv.slice(2)
if (!source || !last || !target) throw new Error('usage: make-genesis.ts <dev.json> <last rule set, such as 14> <output file>')
const genesis = JSON.parse(readFileSync(source, 'utf8'))
for (const name of Object.keys(genesis.config)) {
  const fork = /^t(\d+)[a-z]?Time$/.exec(name)
  if (fork && Number(fork[1]) > Number(last)) delete genesis.config[name]
}
writeFileSync(target, JSON.stringify(genesis, null, 2))
