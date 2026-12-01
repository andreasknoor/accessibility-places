import { getRedis, scanKeys } from "./stats"

// Anonymous per-user search counters for the top-users dashboard section
// (docs/plans/top-users-stats.md). Stored per user: random client-generated
// UUID, search count, first/last seen (day granularity), platform. No IP, no
// query strings, no coordinates.
//
// Redis layout:
//   users:by_searches   ZSET   score = total searches, member = uid
//   user:<uid>          HASH   firstSeen / lastSeen (YYYY-MM-DD), platform
//
//   users:active:<platform> ZSET score = last activity (ms), member = uid
//
// The per-user hash expires 180 days after the last search. The sorted set is
// cumulative and cannot carry per-member TTLs, so getTopUsers() lazily prunes
// members whose hash has expired — the set stays bounded without a cron.
//
// users:active:<platform> exists only so getUserTotals() can count the
// population without touching every hash (one HGET per user cost ~9k Redis
// commands per /api/stats call). Every write that re-arms a hash's TTL also
// stamps its member here, so "score older than TTL" == "hash has expired" and
// the read path prunes by score. A uid is per install, so it never changes
// platform; "unknown" only holds backfilled legacy hashes without a platform.

const TTL_SECONDS = 180 * 24 * 60 * 60
const ZSET_KEY    = "users:by_searches"
const ACTIVE_KEY  = (platform: string) => `users:active:${platform}`
const ACTIVE_PLATFORMS = ["ios", "android", "web", "unknown"] as const

// Strict validation — these values are attacker-controlled request input and
// end up in the HTML dashboard; anything not matching is dropped silently.
const UUID_RE   = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PLATFORMS = new Set(["ios", "android", "web"])

function today(): string {
  return new Date().toISOString().slice(0, 10) // YYYY-MM-DD
}

function dayBefore(day: string): string {
  const d = new Date(day + "T00:00:00Z")
  d.setUTCDate(d.getUTCDate() - 1)
  return d.toISOString().slice(0, 10)
}

// A streak is still "alive" if the user's last search was today or yesterday
// (UTC) — one missed day breaks it. Used at render time to zero out a stale
// curStreak for users who haven't returned since; the stored value itself
// stays frozen until their next search recomputes it.
export function isStreakActive(lastSeen: string | null): boolean {
  if (!lastSeen) return false
  const day = today()
  return lastSeen === day || lastSeen === dayBefore(day)
}

async function trackUserSearchInternal(uid: string, platform: string): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  const userKey = `user:${uid}`
  const day = today()

  // Read-before-write: streak continuation depends on the previous lastSeen,
  // which the unconditional pipeline below is about to overwrite.
  const prev = await redis.hgetall<Record<string, string>>(userKey)
  const prevLastSeen = prev?.lastSeen ?? null
  const prevCur  = Number(prev?.curStreak) || 0
  const prevBest = Number(prev?.bestStreak) || 0

  // Same-day repeat searches don't extend the streak further; a gap of 2+
  // days resets it to 1. Two concurrent first-searches-of-the-day from the
  // same user could double-increment here — accepted as harmless and rare
  // rather than paying for a Lua script's atomicity.
  const curStreak =
    prevLastSeen === day            ? (prevCur || 1) :
    prevLastSeen === dayBefore(day) ? prevCur + 1 :
    1
  const bestStreak = Math.max(prevBest, curStreak)

  await redis.pipeline()
    .zincrby(ZSET_KEY, 1, uid)
    .hsetnx(userKey, "firstSeen", day)
    .hset(userKey, { lastSeen: day, platform, curStreak, bestStreak })
    .expire(userKey, TTL_SECONDS)
    .zadd(ACTIVE_KEY(platform), { score: Date.now(), member: uid })
    .exec()
}

// Fire-and-forget, same contract as trackCall()/trackError(): never throws,
// never awaited by the caller. Call ONLY from route handlers (/api/search,
// /api/nearby-parking) — never from fetchAllSources, so SEO ISR renders and
// bulk validity checks can never count as users.
export function trackUserSearch(uid: unknown, platform: unknown): void {
  if (typeof uid !== "string" || !UUID_RE.test(uid)) return
  if (typeof platform !== "string" || !PLATFORMS.has(platform)) return
  trackUserSearchInternal(uid, platform).catch(() => {/* non-fatal */})
}

async function trackUserOpenInternal(uid: string, platform: string): Promise<void> {
  const redis = getRedis()
  if (!redis) return
  const userKey = `user:${uid}`
  const day = today()
  await redis.pipeline()
    .hsetnx(userKey, "firstSeen", day)
    .hincrby(userKey, "opens", 1)
    .hset(userKey, { lastOpen: day, platform })
    .expire(userKey, TTL_SECONDS)
    .zadd(ACTIVE_KEY(platform), { score: Date.now(), member: uid })
    .exec()
}

// App-open ping (POST /api/ping) — counts users who open the app even if they
// never run a search. Unlike trackUserSearch this IS awaited by its caller:
// the ping route has no streaming body keeping the instance alive, so a
// fire-and-forget write would be dropped when Vercel Fluid freezes the
// instance at response end. Deliberately does NOT touch `lastSeen` (that field
// means "last search" and feeds the streak display — an open must not revive a
// lapsed streak) and does not enter the searches ranking zset.
export async function trackUserOpen(uid: unknown, platform: unknown): Promise<void> {
  if (typeof uid !== "string" || !UUID_RE.test(uid)) return
  if (typeof platform !== "string" || !PLATFORMS.has(platform)) return
  try { await trackUserOpenInternal(uid, platform) } catch { /* non-fatal */ }
}

// Deletes all user statistics (the cumulative ranking + every per-user hash).
// Separate from resetStats() so the adapter stats and the user stats can be
// cleared independently from the dashboard.
export async function resetUserStats(): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  const keys = [ZSET_KEY, ...ACTIVE_PLATFORMS.map(ACTIVE_KEY), ...await scanKeys(redis, "user:*")]
  for (let i = 0; i < keys.length; i += 100)
    await redis.del(...keys.slice(i, i + 100))
  return keys.length
}

export const COMMENT_MAX_LENGTH = 200

// Operator-entered free-text note on a user (dashboard comment column). Unlike
// every other stored value it is NOT write-validated to a safe shape — it must
// be HTML-escaped when rendered. Stored in the user hash, so it shares the
// 180-day TTL and is deleted by resetUserStats().
// Returns false when the input is invalid or the user hash no longer exists
// (writing to an expired key would resurrect it without a TTL).
export async function setUserComment(uid: unknown, comment: unknown): Promise<boolean> {
  if (typeof uid !== "string" || !UUID_RE.test(uid)) return false
  if (typeof comment !== "string") return false
  const redis = getRedis()
  if (!redis) return false

  const userKey = `user:${uid}`
  if (!(await redis.exists(userKey))) return false

  const trimmed = comment.trim().slice(0, COMMENT_MAX_LENGTH)
  if (trimmed.length === 0) {
    await redis.hdel(userKey, "comment")
  } else {
    await redis.hset(userKey, { comment: trimmed })
    // Guard the exists→hset race: if the key expired in between, the hset
    // recreated it TTL-less — re-arm the TTL so no key can live forever.
    if ((await redis.ttl(userKey)) === -1) await redis.expire(userKey, TTL_SECONDS)
  }
  return true
}

export interface TopUser {
  uid:        string
  searches:   number
  opens:      number
  firstSeen:  string | null
  lastSeen:   string | null
  platform:   string | null
  comment:    string | null
  curStreak:  number
  bestStreak: number
}

const HGETALL_MANY_SCRIPT = `
local out = {}
for i, k in ipairs(KEYS) do out[i] = redis.call('HGETALL', k) end
return out
`

// HGETALL's flat [field, value, …] reply → record. The Upstash client
// auto-parses numeric-looking strings, so values are re-stringified: a
// comment of "123" must stay a string.
function pairsToRecord(pairs: unknown[] | undefined): Record<string, string> | null {
  if (!Array.isArray(pairs) || pairs.length === 0) return null
  const out: Record<string, string> = {}
  for (let i = 0; i + 1 < pairs.length; i += 2) out[String(pairs[i])] = String(pairs[i + 1])
  return out
}

export async function getTopUsers(limit = 20): Promise<TopUser[]> {
  const redis = getRedis()
  if (!redis) return []

  // Over-fetch a little so lazy pruning of expired members still fills the top-N.
  const raw = await redis.zrange<(string | number)[]>(ZSET_KEY, 0, limit * 2 - 1, {
    rev: true,
    withScores: true,
  })

  const candidates: { uid: string; searches: number }[] = []
  for (let i = 0; i + 1 < raw.length; i += 2) {
    candidates.push({ uid: String(raw[i]), searches: Number(raw[i + 1]) || 0 })
  }
  if (candidates.length === 0) return []

  // One EVAL instead of one HGETALL per candidate (Upstash bills per command).
  const flat = await redis.eval<string[], unknown[][]>(
    HGETALL_MANY_SCRIPT, candidates.map((c) => `user:${c.uid}`), [],
  )
  const hashes = candidates.map((_, i) => pairsToRecord(flat?.[i]))

  const users: TopUser[] = []
  const expired: string[] = []
  candidates.forEach((c, i) => {
    const h = hashes[i]
    if (!h || Object.keys(h).length === 0) {
      expired.push(c.uid)  // hash TTL'd out — prune from the cumulative set
      return
    }
    users.push({
      uid:        c.uid,
      searches:   c.searches,
      opens:      Number(h.opens) || 0,
      firstSeen:  h.firstSeen ?? null,
      lastSeen:   h.lastSeen ?? null,
      platform:   h.platform ?? null,
      comment:    h.comment ?? null,
      curStreak:  Number(h.curStreak) || 0,
      bestStreak: Number(h.bestStreak) || 0,
    })
  })

  if (expired.length > 0) {
    redis.zrem(ZSET_KEY, ...expired).catch(() => {/* prune retry next read */})
  }
  return users.slice(0, limit)
}

export interface UserTotals {
  total:         number
  neverSearched: number
  byPlatform:    Record<string, number>
}

// Full-population aggregate for the dashboard header — unlike getTopUsers this
// counts EVERY known user (open-only users included), not just the top-N of the
// searches ranking. Population = users:active:<platform> members younger than
// the hash TTL (see the layout note at the top), pruned and counted in ONE
// EVAL. "Searched" = also a member of the cumulative searches ranking.
const USER_TOTALS_SCRIPT = `
local cutoff = ARGV[1]
local out = {}
for i = 2, #KEYS do
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', '(' .. cutoff)
  out[#out + 1] = redis.call('ZCARD', KEYS[i])
  out[#out + 1] = redis.call('ZINTERCARD', 2, KEYS[i], KEYS[1])
end
return out
`

export async function getUserTotals(): Promise<UserTotals> {
  const redis = getRedis()
  if (!redis) return { total: 0, neverSearched: 0, byPlatform: {} }

  const cutoff = Date.now() - TTL_SECONDS * 1000
  const res = await redis.eval<string[], number[]>(
    USER_TOTALS_SCRIPT, [ZSET_KEY, ...ACTIVE_PLATFORMS.map(ACTIVE_KEY)], [String(cutoff)],
  )

  const byPlatform: Record<string, number> = {}
  let total = 0
  let searched = 0
  ACTIVE_PLATFORMS.forEach((pf, i) => {
    const count = Number(res?.[i * 2]) || 0
    searched += Number(res?.[i * 2 + 1]) || 0
    if (count === 0) return
    byPlatform[pf] = count
    total += count
  })
  return { total, neverSearched: total - searched, byPlatform }
}
