// One-time backfill for the users:active:<platform> sets (v12.57).
//
// getUserTotals() counts the user population from those sets instead of one
// HGET per user hash. Hashes written before v12.57 are not in them yet, so
// this script adds every existing user:<uid> hash, with the score derived from
// its remaining TTL: last activity = now + ttl - 180 days. Hashes without a
// platform field land in users:active:unknown.
//
// Idempotent and safe to re-run: ZADD GT never moves a newer score back.
// Cost: one SCAN page per ~1000 keys, one EVAL and up to four ZADDs per
// 500-key chunk.
//
// Usage: npx tsx scripts/backfill-user-activity.ts   (reads .env.local)
import fs from "node:fs"
import { Redis } from "@upstash/redis"

const TTL_MS = 180 * 24 * 60 * 60 * 1000
const CHUNK = 500
const PLATFORMS = new Set(["ios", "android", "web"])

for (const line of fs.existsSync(".env.local") ? fs.readFileSync(".env.local", "utf8").split("\n") : []) {
  const m = line.match(/^(KV_REST_API_URL|KV_REST_API_TOKEN)=(.*)$/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "")
}
if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
  console.error("KV_REST_API_URL / KV_REST_API_TOKEN missing")
  process.exit(1)
}
const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN })

// Per key: platform (or false) and PTTL, in one command per chunk.
const READ_SCRIPT = `
local out = {}
for i, k in ipairs(KEYS) do
  local pf = redis.call('HGET', k, 'platform')
  out[#out + 1] = pf or ''
  out[#out + 1] = redis.call('PTTL', k)
end
return out
`

async function scanAll(pattern: string): Promise<string[]> {
  let cursor = "0"
  const keys: string[] = []
  do {
    const [next, batch] = await redis.scan(cursor, { match: pattern, count: 1000 })
    cursor = String(next)
    keys.push(...batch)
  } while (cursor !== "0")
  return keys
}

async function main(): Promise<void> {
  const keys = await scanAll("user:*")
  console.log(`${keys.length} user hashes`)
  const now = Date.now()
  const added: Record<string, number> = {}

  for (let i = 0; i < keys.length; i += CHUNK) {
    const chunk = keys.slice(i, i + CHUNK)
    const res = await redis.eval<string[], (string | number)[]>(READ_SCRIPT, chunk, [])
    const byPf = new Map<string, { score: number; member: string }[]>()
    chunk.forEach((key, j) => {
      const rawPf = String(res[j * 2] ?? "")
      const pttl = Number(res[j * 2 + 1])
      if (pttl === -2) return                        // expired between SCAN and EVAL
      const pf = PLATFORMS.has(rawPf) ? rawPf : "unknown"
      const score = pttl > 0 ? now + pttl - TTL_MS : now  // -1 = no TTL: treat as active now
      const list = byPf.get(pf) ?? []
      list.push({ score, member: key.slice("user:".length) })
      byPf.set(pf, list)
    })
    for (const [pf, members] of byPf) {
      const [first, ...rest] = members
      await redis.zadd(`users:active:${pf}`, { gt: true }, first, ...rest)
      added[pf] = (added[pf] ?? 0) + members.length
    }
  }
  console.log("backfilled:", added)
}

main().catch((err) => { console.error(err); process.exit(1) })
