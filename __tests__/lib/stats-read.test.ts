// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest"

// In-memory fake of the four commands the read path uses. Strings hold the
// counters; zsets hold the min/max score of member "v".
const strings = new Map<string, number>()
const zsets   = new Map<string, number>()
const calls: string[] = []

function match(pattern: string, key: string): boolean {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$")
  return re.test(key)
}

vi.mock("@upstash/redis", () => ({
  Redis: class {
    async scan(_cursor: string, opts: { match: string }) {
      calls.push("scan")
      const all = [...strings.keys(), ...zsets.keys()]
      return ["0", all.filter((k) => match(opts.match, k))]
    }
    async mget(...keys: string[]) {
      calls.push("mget")
      return keys.map((k) => strings.get(k) ?? null)
    }
    async eval(_script: string, keys: string[]) {
      calls.push("eval")
      return keys.map((k) => (zsets.has(k) ? String(zsets.get(k)) : null))
    }
    async zscore() {
      calls.push("zscore")
      return null
    }
  },
}))

const H1 = "2026-12-01T10"
const H2 = "2026-12-01T11"

describe("stats read path", () => {
  beforeEach(() => {
    strings.clear(); zsets.clear(); calls.length = 0
    process.env.KV_REST_API_URL = "https://example.upstash.io"
    process.env.KV_REST_API_TOKEN = "t"
  })

  it("parseStatKey splits kind, source and hour", async () => {
    const { parseStatKey } = await import("@/lib/stats")
    expect(parseStatKey(`stats:h:calls:osm_private:${H1}`)).toEqual({ kind: "calls", source: "osm_private", hour: H1 })
    expect(parseStatKey(`stats:h:dur:min:ginto:${H2}`)).toEqual({ kind: "dur:min", source: "ginto", hour: H2 })
    expect(parseStatKey("stats:h:bogus:osm:2026-12-01T10")).toBeNull()
    expect(parseStatKey("stats:calls:osm:2026-12-01")).toBeNull()
    expect(parseStatKey("stats:h:calls:osm")).toBeNull()
  })

  it("aggregates totals, hours, durations and the oldest hour per source", async () => {
    strings.set(`stats:h:calls:osm:${H1}`, 3)
    strings.set(`stats:h:calls:osm:${H2}`, 5)
    strings.set(`stats:h:errors:osm:${H2}`, 1)
    strings.set(`stats:h:dur:sum:osm:${H1}`, 600)
    strings.set(`stats:h:dur:cnt:osm:${H1}`, 3)
    strings.set(`stats:h:dur:sum:osm:${H2}`, 1000)
    strings.set(`stats:h:dur:cnt:osm:${H2}`, 5)
    zsets.set(`stats:h:dur:min:osm:${H1}`, 50)
    zsets.set(`stats:h:dur:min:osm:${H2}`, 30.4)
    zsets.set(`stats:h:dur:max:osm:${H1}`, 900)
    zsets.set(`stats:h:dur:max:osm:${H2}`, 400)
    strings.set(`stats:h:calls:nominatim:${H2}`, 2)

    const { getStats } = await import("@/lib/stats")
    const res = await getStats()

    expect(res.oldestHour).toBe(H1)
    expect(res.sources.osm).toEqual({
      totalCalls: 8, totalErrors: 1, avgCallsPerHour: 4, avgErrorsPerHour: 0.5,
      hours: 2, minMs: 30, maxMs: 900, avgMs: 200,
    })
    expect(res.sources.nominatim).toMatchObject({ totalCalls: 2, hours: 1, minMs: null, maxMs: null, avgMs: null })
  })

  it("ignores sources outside the stats table and foreign keys", async () => {
    strings.set(`stats:h:calls:acceslibre:${H1}`, 9)
    strings.set(`stats:h:calls:osm:${H1}`, 1)
    const { getStats } = await import("@/lib/stats")
    const res = await getStats()
    expect(Object.keys(res.sources)).toEqual(["osm"])
  })

  it("reads zset scores via EVAL, never one ZSCORE per key", async () => {
    for (let h = 0; h < 30; h++) {
      const hour = `2026-12-01T${String(h % 24).padStart(2, "0")}`
      strings.set(`stats:h:calls:ginto:${hour}`, 1)
      zsets.set(`stats:h:dur:min:ginto:${hour}`, 10)
      zsets.set(`stats:h:dur:max:ginto:${hour}`, 20)
    }
    const { getStats } = await import("@/lib/stats")
    await getStats()
    expect(calls).not.toContain("zscore")
    expect(calls.filter((c) => c === "eval").length).toBe(2)
  })

  it("returns an empty result for an empty keyspace", async () => {
    const { getStats } = await import("@/lib/stats")
    expect(await getStats()).toEqual({ sources: {}, oldestHour: null })
  })
})
