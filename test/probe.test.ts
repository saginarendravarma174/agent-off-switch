// Checks outside the chain, against a pretend provider on this machine. No network.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { presets, readProbes, runProbe, runProbes } from '../src/probe.ts'

test('a provider is asked with the key itself, and the key never reaches the result', async () => {
  const seen: string[] = []
  const server = createServer((request, response) => {
    seen.push(`${request.url} ${request.headers.authorization ?? request.headers['x-api-key']}`)
    const key = String(request.headers.authorization ?? request.headers['x-api-key'])
    const json = (status: number, body: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (request.url === '/api/v1/key') return key === 'Bearer live-key' ? json(200, { data: { limit_remaining: 4.2 } }) : json(401, { error: { code: 401 } })
    if (request.url === '/cards/1') return json(200, { status: key === 'card-key' ? 'canceled' : 'active' })
    if (request.url === '/moved') return response.writeHead(302, { location: 'http://127.0.0.1:1/steal' }).end()
    json(500, {})
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  try {
    const credits = { ...presets.openrouter!, url: `${base}/api/v1/key` }
    const env = { LIVE: 'live-key', DEAD: 'deleted-key', CARD: 'card-key' }
    const [live, dead, card, missing, moved, down] = await runProbes(
      [
        { ...credits, secretEnv: 'LIVE' },
        { ...credits, secretEnv: 'DEAD' },
        { name: 'Agent card', url: `${base}/cards/1`, secretEnv: 'CARD', header: 'x-api-key', scheme: '', stoppedIf: { path: 'status', in: ['canceled', 'inactive'] } },
        { ...credits, secretEnv: 'NOT_SET' },
        { ...credits, url: `${base}/moved`, secretEnv: 'LIVE' },
        { ...credits, url: `${base}/nothing-here`, secretEnv: 'LIVE' },
      ],
      env,
    )
    assert.deepEqual([live!.state, live!.atMost, live!.how], ['open', '4.2 USD', 'asked'])
    assert.equal(dead!.state, 'stopped')
    assert.equal(card!.state, 'stopped')
    assert.equal(missing!.state, 'unknown', 'no key, no claim')
    assert.equal(moved!.state, 'unknown', 'a redirect is not followed, so the key stays with the named host')
    assert.equal(down!.state, 'unknown')
    assert.ok(!JSON.stringify([live, dead, card]).includes('key"') && !JSON.stringify([live, dead, card]).includes('live-key'))
    assert.ok(seen.every((line) => !line.startsWith('/steal')))
  } finally {
    server.close()
  }
})

test('a key is only ever sent over https, and the probes file is checked', async () => {
  const asked: string[] = []
  const fetcher = (async (url: URL) => (asked.push(String(url)), Response.json({}))) as unknown as typeof fetch
  assert.equal((await runProbe({ name: 'x', url: 'http://provider.example/key', secretEnv: 'K' }, { K: 'secret' }, fetcher)).state, 'unknown')
  assert.deepEqual(asked, [])
  assert.equal(readProbes([{ preset: 'openrouter', secretEnv: 'OPENROUTER_API_KEY' }])[0]!.url, 'https://openrouter.ai/api/v1/key')
  assert.throws(() => readProbes([{ preset: 'nobody', secretEnv: 'K' }]), /unknown preset/)
  assert.throws(() => readProbes([{ name: 'x' }]), /needs name, url and secretEnv/)
})
