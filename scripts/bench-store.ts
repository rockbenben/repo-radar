import assert from "node:assert/strict"
import { type ChildProcess, execFileSync } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DEFAULT_CONFIG } from "../server/src/config"
import { RepoCache } from "../server/src/repo-cache"
import { IdentityLedger } from "../server/src/repo-identity"
import { RepoStore } from "../server/src/store"

const root = process.argv[2]
const count = Number(process.argv[3])
const rounds = Number(process.argv[4])
const work = dirname(root)
const paths = Array.from({ length: count }, (_, i) => join(root, `r${i}`))
const config = { ...DEFAULT_CONFIG, roots: [root] }

let gitSpawns = 0
channel("child_process").subscribe(message => {
  const { process: child } = message as { process: ChildProcess }
  child.once("spawn", () => {
    if (child.spawnfile === "git") gitSpawns++
  })
})

class MeasuredCache extends RepoCache {
  hits = 0
  misses = 0
  override get(id: string, fingerprint: string | null) {
    const value = super.get(id, fingerprint)
    if (value) this.hits++
    else this.misses++
    return value
  }
}

async function runRound(round: number) {
  const fail = (err: unknown) => { throw err }
  const cache = new MeasuredCache(join(work, `cache-${round}.json`), fail, fail)
  const ledger = new IdentityLedger(join(work, `ledger-${round}.json`), fail, fail)
  const store = new RepoStore(() => config, undefined, undefined, cache, ledger)
  const expected = new Map(paths.map(path => [path, false]))
  const samples: Record<string, number | string>[] = []

  // 全部场景走 refreshAll。只计扫描，排除改文件、显式落盘和断言。
  async function scan(scenario: string, changed: number) {
    gitSpawns = cache.hits = cache.misses = 0
    const start = performance.now()
    const rows = await store.refreshAll()
    const ms = performance.now() - start
    const { rss, heapUsed } = process.memoryUsage()
    cache.flush()
    ledger.flush()
    assert.equal(rows.length, expected.size, scenario)
    assert.equal(new Set(rows.map(row => row.path)).size, expected.size)
    for (const row of rows) {
      assert.equal(row.error, null, row.path)
      assert.ok(expected.has(row.path), row.path)
      assert.deepEqual(row.dirty, {
        staged: 0, unstaged: 0, untracked: Number(expected.get(row.path)), conflicted: 0,
      }, row.path)
    }
    if (scenario === "fresh") assert.ok(gitSpawns >= count)
    if (scenario === "warm") assert.equal(cache.hits, count)
    samples.push({
      scenario, changed, ms, repos: rows.length, errors: 0, gitSpawns,
      cacheHits: cache.hits, cacheMisses: cache.misses, rssBytes: rss, heapUsedBytes: heapUsed,
    })
  }

  function toggle(path: string) {
    const file = join(path, "change.txt")
    if (expected.get(path)) unlinkSync(file)
    else writeFileSync(file, "change\n")
    expected.set(path, !expected.get(path))
  }

  await scan("fresh", 0)
  await scan("warm", 0)
  for (const [scenario, size] of [
    ["one", 1], ["1%", Math.ceil(count / 100)], ["10%", Math.ceil(count / 10)], ["100%", count],
  ] as const) {
    for (const path of paths.slice(0, size)) toggle(path)
    await scan(scenario, size)
  }

  const added = join(root, "added")
  execFileSync("git", ["init", "-q", added], { cwd: root })
  expected.set(added, false)
  await scan("add", 1)
  renameSync(added, join(work, `removed-${round}`))
  expected.delete(added)
  await scan("delete", 1)

  const original = paths[0]
  const before = store.list().find(row => row.path === original)
  assert.ok(before)
  const renamed = join(root, "renamed")
  renameSync(original, renamed)
  expected.delete(original)
  expected.set(renamed, Boolean(before.dirty.untracked))
  await scan("rename", 1)
  assert.equal(store.get(before.id)?.path, renamed)

  // 模拟 watcher 丢事件：不调 refreshOne，旧快照保持过期，直到兜底全扫。
  toggle(renamed)
  assert.notEqual(store.get(before.id)?.dirty.untracked, Number(expected.get(renamed)))
  await scan("missed-event-full", 1)

  for (const [path, dirty] of expected) if (dirty) toggle(path)
  renameSync(renamed, original)
  return { round, samples }
}

const runs = []
for (let round = 1; round <= rounds; round++) runs.push(await runRound(round))
console.log(JSON.stringify({ mode: "store", repos: count, node: process.version, platform: process.platform, runs }))
