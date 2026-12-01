import { Redis } from "@upstash/redis"
import type { SourceId } from "./types"

// TTL for per-hour keys: 90 days.
// Keys use the prefix "stats:h:" to stay separate from the legacy per-day keys
// ("stats:calls:…") which still exist in Redis and expire on their own schedule.
// Mixing both sets under one scan pattern would corrupt averages.
const TTL_SECONDS = 90 * 24 * 60 * 60

function currentHour(): string {
  return new Date().toISOString().slice(0, 13) // YYYY-MM-DDTHH
}

// Redis client — lazily instantiated so the module is importable even when
// KV env vars are absent (adapters must not crash when stats are unconfigured).
let _redis: Redis | null | undefined = undefined

export function getRedis(): Redis | null {
  if (_redis !== undefined) return _redis
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
    _redis = null
    return null
  }
  _redis = new Redis({
    url:   process.env.KV_REST_API_URL,
    token: process.env.KV_REST_API_TOKEN,
  })
  return _redis
}

// ─── Write path: coalesced, one Lua EVAL per source and hour ─────────────────
//
// Upstash's free tier meters *commands*, and the old write path spent 2 per
// counter (INCR + EXPIRE) and 8 per duration sample — ~70 commands for one
// ordinary search, ~97% of all Redis traffic. Two changes bring that to ~10:
//
//  1. Everything one source records in the same tick (trackCall + trackDuration
//     [+ trackError]) is coalesced in `pending` and flushed in a microtask.
//  2. The flush is a single EVAL that applies all counters and duration samples
//     at once, instead of a pipeline with one command per INCR/EXPIRE/ZADD.
//
// The key layout is unchanged (`stats:h:{calls|errors}:<src>:<hour>`,
// `stats:h:dur:{sum|cnt|min|max}:<src>:<hour>`), so getStats() and old data are
// unaffected. min/max keep their sorted-set form (ZADD LT / GT, member "v").
// An EVAL is counted by Upstash as one command (same as the rate limiter's).

interface PendingStats { calls: number; errors: number; durations: number[] }
const pending = new Map<string, PendingStats>()

const TRACK_SCRIPT = `
local ttl = tonumber(ARGV[1])
local calls = tonumber(ARGV[2])
local errors = tonumber(ARGV[3])
if calls > 0 then
  redis.call('INCRBY', KEYS[1], calls)
  redis.call('EXPIRE', KEYS[1], ttl)
end
if errors > 0 then
  redis.call('INCRBY', KEYS[2], errors)
  redis.call('EXPIRE', KEYS[2], ttl)
end
if #ARGV >= 4 then
  local sum, n = 0, 0
  local mn, mx = nil, nil
  for i = 4, #ARGV do
    local v = tonumber(ARGV[i])
    sum = sum + v
    n = n + 1
    if mn == nil or v < mn then mn = v end
    if mx == nil or v > mx then mx = v end
  end
  redis.call('INCRBY', KEYS[3], sum)
  redis.call('EXPIRE', KEYS[3], ttl)
  redis.call('INCRBY', KEYS[4], n)
  redis.call('EXPIRE', KEYS[4], ttl)
  redis.call('ZADD', KEYS[5], 'LT', mn, 'v')
  redis.call('EXPIRE', KEYS[5], ttl)
  redis.call('ZADD', KEYS[6], 'GT', mx, 'v')
  redis.call('EXPIRE', KEYS[6], ttl)
end
return 1
`

async function flushOne(redis: Redis, source: SourceId, hour: string, p: PendingStats): Promise<void> {
  const keys = [
    `stats:h:calls:${source}:${hour}`,
    `stats:h:errors:${source}:${hour}`,
    `stats:h:dur:sum:${source}:${hour}`,
    `stats:h:dur:cnt:${source}:${hour}`,
    `stats:h:dur:min:${source}:${hour}`,
    `stats:h:dur:max:${source}:${hour}`,
  ]
  await redis.eval(TRACK_SCRIPT, keys, [TTL_SECONDS, p.calls, p.errors, ...p.durations])
}

function flushPending(): void {
  const redis = getRedis()
  const batch = [...pending.entries()]
  pending.clear()
  if (!redis) return
  for (const [id, p] of batch) {
    const sep = id.indexOf("|")
    flushOne(redis, id.slice(0, sep) as SourceId, id.slice(sep + 1), p)
      .catch(() => {/* non-fatal */})
  }
}

function record(source: SourceId, patch: { call?: boolean; error?: boolean; ms?: number }): void {
  if (!getRedis()) return
  const id = `${source}|${currentHour()}`
  let p = pending.get(id)
  if (!p) {
    if (pending.size === 0) queueMicrotask(flushPending)
    p = { calls: 0, errors: 0, durations: [] }
    pending.set(id, p)
  }
  if (patch.call)  p.calls++
  if (patch.error) p.errors++
  if (patch.ms !== undefined) p.durations.push(Math.round(patch.ms))
}

export function trackCall(source: SourceId): void {
  record(source, { call: true })
}

export function trackError(source: SourceId): void {
  record(source, { error: true })
}

export function trackDuration(source: SourceId, ms: number): void {
  record(source, { ms })
}

// ─── Stats read ──────────────────────────────────────────────────────────────

export interface SourceStats {
  totalCalls:        number
  totalErrors:       number
  avgCallsPerHour:   number
  avgErrorsPerHour:  number
  hours:             number
  minMs:             number | null
  maxMs:             number | null
  avgMs:             number | null
}

export type StatsResult = Partial<Record<SourceId, SourceStats>>

const ALL_SOURCES: SourceId[] = [
  "search_total", "search_total_allcats", "search_total_filtered", "search_total_quickstart", "search_total_expert",
  "osm", "osm_private", "osm_public",
  "accessibility_cloud", "reisen_fuer_alle", "ginto", "google_places",
  "osm_parking", "osm_parking_private", "osm_parking_public", "nominatim", "photon",
]

// Upstash's SCAN cursor is an unsigned 64-bit integer serialised as a string —
// far beyond Number.MAX_SAFE_INTEGER (2^53). `Number(nextCursor)` silently
// rounds it, so the following scan() call resumes from a corrupted cursor the
// server has never handed out, which it treats as "no more keys" and returns
// batch:0/cursor:0 — verified live: this truncated `stats:h:*` from 16,145 real
// keys down to 1,000, and `stats:h:calls:accessibility_cloud:*` from 595 down
// to 100, deflating call totals far more than error totals (fewer keys, less
// likely to hit a large cursor) and inflating every derived error rate (17%
// apparent vs. 2.4% actual). Fix: keep the cursor as a string throughout.
export async function scanKeys(redis: Redis, pattern: string): Promise<string[]> {
  let cursor = "0"
  const keys: string[] = []
  do {
    const [nextCursor, batch] = await redis.scan(cursor, { match: pattern, count: 1000 })
    cursor = String(nextCursor)
    keys.push(...batch)
  } while (cursor !== "0")
  return keys
}

// ─── Read path ──────────────────────────────────────────────────────────────
//
// Upstash bills per command, and the read path used to be the expensive one:
// 6 key patterns × 17 sources = 102 separate SCAN walks over the whole
// `stats:h:*` keyspace (~16k keys → ~30 SCAN pages each), plus one ZSCORE per
// min/max hour-key — thousands of commands per /api/stats call. Now: one SCAN
// walk per stat kind, keys grouped locally, values fetched in chunked MGETs, and the zset
// scores read by a Lua EVAL per chunk (one command each).

const READ_CHUNK = 500

// ZSCORE for many keys in one command. A missing key yields Lua nil, which
// would truncate the returned array at the first hole — so map it to false,
// which Redis serialises as a nil reply in place.
const ZSCORE_SCRIPT = `
local out = {}
for i, k in ipairs(KEYS) do
  local v = redis.call('ZSCORE', k, 'v')
  if v then out[i] = v else out[i] = false end
end
return out
`

type StatKind = "calls" | "errors" | "dur:sum" | "dur:cnt" | "dur:min" | "dur:max"
const STAT_KIND_LIST: StatKind[] = ["calls", "errors", "dur:sum", "dur:cnt", "dur:min", "dur:max"]
const STAT_KINDS = new Set<string>(STAT_KIND_LIST)

/**
 * Parses `stats:h:<kind>:<source>:<YYYY-MM-DDTHH>`. Returns null for anything
 * else (foreign keys under the prefix, malformed tails). Source ids never
 * contain ':', so the source is the segment between the last two colons.
 */
export function parseStatKey(key: string): { kind: StatKind; source: string; hour: string } | null {
  const PREFIX = "stats:h:"
  if (!key.startsWith(PREFIX) || key.length < PREFIX.length + 16) return null
  const hour = key.slice(-13)
  if (key[key.length - 14] !== ":") return null
  const middle = key.slice(PREFIX.length, -14)
  const sep = middle.lastIndexOf(":")
  if (sep <= 0) return null
  const kind = middle.slice(0, sep)
  if (!STAT_KINDS.has(kind)) return null
  return { kind: kind as StatKind, source: middle.slice(sep + 1), hour }
}

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += READ_CHUNK) out.push(items.slice(i, i + READ_CHUNK))
  return out
}

// Chunks run concurrently: the command count is the same either way, and
// sequential round-trips made /api/stats several seconds slower.
async function mgetChunked(redis: Redis, keys: string[]): Promise<(number | null)[]> {
  const parts = await Promise.all(chunks(keys).map((c) => redis.mget<(number | null)[]>(...c)))
  return parts.flat()
}

async function zscoresChunked(redis: Redis, keys: string[]): Promise<(number | null)[]> {
  const parts = await Promise.all(chunks(keys).map(async (c) => {
    const res = await redis.eval<string[], (string | number | null)[]>(ZSCORE_SCRIPT, c, [])
    return c.map((_, j) => {
      const v = res?.[j]
      return v === null || v === undefined ? null : Number(v)
    })
  }))
  return parts.flat()
}

export async function resetStats(): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  const keys = await scanKeys(redis, "stats:h:*")
  if (keys.length === 0) return 0
  for (let i = 0; i < keys.length; i += 100)
    await redis.del(...keys.slice(i, i + 100))
  return keys.length
}

// Clears only the "time to visible results" pseudo-sources (search_total and
// its two segments), independently of the per-adapter table `resetStats()`
// wipes. `stats:h:*` above already covers these keys too — this is a
// narrower reset for when only this section's numbers need a clean slate
// (e.g. right after a latency-affecting deploy) without losing the
// unrelated per-adapter history.
export async function resetSearchTotalStats(): Promise<number> {
  const redis = getRedis()
  if (!redis) return 0
  const patterns = ["stats:h:*:search_total:*", "stats:h:*:search_total_allcats:*", "stats:h:*:search_total_filtered:*", "stats:h:*:search_total_quickstart:*", "stats:h:*:search_total_expert:*"]
  let total = 0
  for (const pattern of patterns) {
    const keys = await scanKeys(redis, pattern)
    for (let i = 0; i < keys.length; i += 100)
      await redis.del(...keys.slice(i, i + 100))
    total += keys.length
  }
  return total
}

export interface StatsResponse {
  sources:    StatsResult
  oldestHour: string | null  // YYYY-MM-DDTHH of the oldest key across all sources
}

export async function getStats(): Promise<StatsResponse> {
  const redis = getRedis()
  if (!redis) return { sources: {}, oldestHour: null }

  const wanted = new Set<string>(ALL_SOURCES)
  const byKind: Record<StatKind, { key: string; source: string; hour: string }[]> = {
    "calls": [], "errors": [], "dur:sum": [], "dur:cnt": [], "dur:min": [], "dur:max": [],
  }
  // One walk per kind, run in parallel: Upstash caps a SCAN page at ~1000
  // keys, so a single walk over `stats:h:*` is ~45 sequential round-trips
  // (several seconds). Six concurrent walks cost the same command count.
  const walks = await Promise.all(STAT_KIND_LIST.map((kind) => scanKeys(redis, `stats:h:${kind}:*`)))
  for (const key of walks.flat()) {
    const parsed = parseStatKey(key)
    if (parsed && wanted.has(parsed.source)) byKind[parsed.kind].push({ key, ...parsed })
  }

  const keysOf = (kind: StatKind) => byKind[kind].map((e) => e.key)
  const [calls, errors, durSum, durCnt, durMin, durMax] = await Promise.all([
    mgetChunked(redis, keysOf("calls")),
    mgetChunked(redis, keysOf("errors")),
    mgetChunked(redis, keysOf("dur:sum")),
    mgetChunked(redis, keysOf("dur:cnt")),
    zscoresChunked(redis, keysOf("dur:min")),
    zscoresChunked(redis, keysOf("dur:max")),
  ])

  interface Acc {
    calls: number; callHours: number; errors: number; errorHours: number
    durSum: number; durCnt: number; hasDur: boolean
    min: number | null; max: number | null; oldest: string | null
  }
  const acc = new Map<string, Acc>()
  const get = (source: string): Acc => {
    let a = acc.get(source)
    if (!a) {
      a = { calls: 0, callHours: 0, errors: 0, errorHours: 0, durSum: 0, durCnt: 0, hasDur: false, min: null, max: null, oldest: null }
      acc.set(source, a)
    }
    return a
  }
  const older = (a: Acc, hour: string) => { if (a.oldest === null || hour < a.oldest) a.oldest = hour }

  byKind["calls"].forEach((e, i)   => { const a = get(e.source); a.calls  += Number(calls[i])  || 0; a.callHours++;  older(a, e.hour) })
  byKind["errors"].forEach((e, i)  => { const a = get(e.source); a.errors += Number(errors[i]) || 0; a.errorHours++; older(a, e.hour) })
  byKind["dur:sum"].forEach((e, i) => { const a = get(e.source); a.durSum += Number(durSum[i]) || 0; a.hasDur = true })
  byKind["dur:cnt"].forEach((e, i) => { const a = get(e.source); a.durCnt += Number(durCnt[i]) || 0; a.hasDur = true })
  byKind["dur:min"].forEach((e, i) => { const v = durMin[i]; if (v !== null) { const a = get(e.source); a.min = a.min === null ? v : Math.min(a.min, v) } })
  byKind["dur:max"].forEach((e, i) => { const v = durMax[i]; if (v !== null) { const a = get(e.source); a.max = a.max === null ? v : Math.max(a.max, v) } })

  const sources: StatsResult = {}
  const oldestHours: string[] = []
  for (const source of ALL_SOURCES) {
    const a = acc.get(source)
    if (!a || (a.calls === 0 && a.errors === 0)) continue
    const hours = Math.max(a.callHours, a.errorHours) || 1
    sources[source] = {
      totalCalls:       a.calls,
      totalErrors:      a.errors,
      avgCallsPerHour:  Math.round((a.calls  / hours) * 10) / 10,
      avgErrorsPerHour: Math.round((a.errors / hours) * 10) / 10,
      hours,
      minMs: a.hasDur && a.min !== null ? Math.round(a.min) : null,
      maxMs: a.hasDur && a.max !== null ? Math.round(a.max) : null,
      avgMs: a.durCnt > 0 ? Math.round(a.durSum / a.durCnt) : null,
    }
    if (a.oldest) oldestHours.push(a.oldest)
  }

  const oldestHour = oldestHours.length > 0 ? oldestHours.sort()[0] : null
  return { sources, oldestHour }
}
