import assert from 'node:assert/strict'
import { test } from 'node:test'
import { events, readAccountLogs } from '../src/chain.ts'

const owner = ('0x' + '11'.repeat(20)) as any
/** A node that answers with one marker per range and refuses some ranges. */
const node = (refuses: (from: number, to: number) => boolean, seen: [number, number][]) => ({
  request: async ({ params: [{ fromBlock, toBlock }] }: any) => {
    const [from, to] = [Number(fromBlock), Number(toBlock)]
    if (refuses(from, to)) throw new Error('502')
    seen.push([from, to])
    return []
  },
})

test('ranges a node refuses are split, and every block is still read exactly once', async () => {
  const seen: [number, number][] = []
  const busy = node((from, to) => to >= 230_000 && from <= 240_000 && to - from > 3_000, seen)
  await readAccountLogs(busy, [events.approval], owner, 1, 7n, 512_345n, 100_000n)
  let next = 7
  for (const [from, to] of seen.sort((a, b) => a[0] - b[0])) {
    assert.equal(from, next)
    next = to + 1
  }
  assert.equal(next, 512_346)
})

test('a block that can not be read stops the scan instead of being skipped', async () => {
  await assert.rejects(readAccountLogs(node((from, to) => from <= 5_000 && to >= 5_000, []), [events.approval], owner, 1, 0n, 99_999n, 100_000n))
})
