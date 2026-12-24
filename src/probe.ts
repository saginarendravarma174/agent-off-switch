// Checks for spending that no chain can show: a prepaid balance, a card, an API key. The only proof available
// is to ask the provider with the key itself and see whether it still answers. That is weaker than a chain check:
// it shows what one provider said at one moment, so the receipt marks it as "asked", never as proved.
import type { Reported } from './receipt.ts'

export type Probe = {
  /** What to call it in the receipt, such as "OpenRouter credits". */
  name: string
  /** An address that needs the key and changes nothing: an "about this key" or "get this card" request. */
  url: string
  /** Name of the environment variable that holds the key. The key itself is never written anywhere. */
  secretEnv: string
  /** Header that carries the key, and the word before it. Default: `authorization` and `Bearer`. */
  header?: string | undefined
  scheme?: string | undefined
  /** Statuses that mean the key is dead. Default: 401 and 403. */
  stoppedStatus?: number[] | undefined
  /** For providers that answer 200 for a cancelled card: where its state is in the JSON, and which values mean stopped. */
  stoppedIf?: { path: string; in: string[] } | undefined
  /** Where the JSON answer says how much can still be spent, such as `data.limit_remaining`. */
  remainingPath?: string | undefined
  /** Unit of that amount, such as "USD". */
  unit?: string | undefined
}

/** Ready-made checks. `openrouter` follows the "get current key" page of OpenRouter's API reference. */
export const presets: Record<string, Omit<Probe, 'secretEnv'>> = {
  openrouter: { name: 'OpenRouter credits', url: 'https://openrouter.ai/api/v1/key', remainingPath: 'data.limit_remaining', unit: 'USD' },
}

const at = (value: any, path: string): unknown => path.split('.').reduce((v, key) => (v === null || v === undefined ? undefined : v[key]), value)

/** Asks one provider, once. Never throws: a provider that cannot be reached gives `unknown`. */
export async function runProbe(probe: Probe, env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): Promise<Reported> {
  const url = new URL(probe.url)
  const result = (state: Reported['state'], atMost?: string): Reported => ({ name: probe.name, state, atMost, source: url.host, asOf: new Date().toISOString(), how: 'asked' })
  const secret = env[probe.secretEnv]
  if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return result('unknown')
  if (!secret) return result('unknown')
  try {
    // No redirects: the key goes to the named host and nowhere else.
    const answer = await fetcher(url, {
      headers: { [probe.header ?? 'authorization']: probe.scheme === '' ? secret : `${probe.scheme ?? 'Bearer'} ${secret}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if ((probe.stoppedStatus ?? [401, 403]).includes(answer.status)) return result('stopped')
    if (!answer.ok) return result('unknown')
    const body = await answer.json().catch(() => null)
    if (probe.stoppedIf && probe.stoppedIf.in.includes(String(at(body, probe.stoppedIf.path)))) return result('stopped')
    const remaining = probe.remainingPath ? at(body, probe.remainingPath) : undefined
    const amount = typeof remaining === 'number' || typeof remaining === 'string' ? `${String(remaining).replace(/[^\w.,-]/g, '?').slice(0, 24)}${probe.unit ? ` ${probe.unit}` : ''}` : undefined
    return result('open', amount)
  } catch {
    return result('unknown')
  }
}

/** Reads a probes file: a list whose entries are a `Probe`, or `{ "preset": "openrouter", "secretEnv": "..." }`. */
export function readProbes(list: unknown): Probe[] {
  if (!Array.isArray(list)) throw new Error('the probes file must be a list')
  return list.map((entry: any) => {
    const base = entry.preset ? (presets[entry.preset] ?? fail(`unknown preset: ${entry.preset}`)) : {}
    const probe = { ...base, ...entry } as Probe
    if (!probe.name || !probe.url || !probe.secretEnv) throw new Error('each probe needs name, url and secretEnv')
    return probe
  })
}
const fail = (message: string): never => {
  throw new Error(message)
}

export const runProbes = (probes: Probe[], env?: Record<string, string | undefined>, fetcher?: typeof fetch): Promise<Reported[]> =>
  Promise.all(probes.map((probe) => runProbe(probe, env, fetcher)))
