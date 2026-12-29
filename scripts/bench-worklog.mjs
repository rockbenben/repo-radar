#!/usr/bin/env node
// node scripts/bench-worklog.mjs --repo=. --repo=../another --since=2026-01-01 --until=2026-01-31
// node scripts/bench-worklog.mjs --repos=8 --commits=10000 --rounds=10
// Add --profile=100 to instrument 100 extra hot queries per window after the timed pairs.
import { execFileSync } from "node:child_process"
import { subscribe } from "node:diagnostics_channel"
import fs, { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { build } from "esbuild"

const string = { type: "string" }
const { values } = parseArgs({ options: {
  repo: { ...string, multiple: true }, repos: string, commits: string,
  since: string, until: string, rounds: string, rebuilds: string, profile: string,
  "baseline-first": { type: "boolean" },
} })
const synthetic = values.repos !== undefined
if (synthetic ? values.repo : values.commits !== undefined) {
  throw new Error("Use either --repo=PATH (repeatable) or --repos=N [--commits=N]")
}
function count(key, fallback) {
  const n = Number(values[key] ?? fallback)
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${key} must be a positive integer`)
  return n
}
const rounds = count("rounds", 10)
const profileRuns = values.profile === undefined ? 0 : count("profile")
const rebuilds = count("rebuilds", 1)
const commits = count("commits", 1000)
const repoCount = count("repos", values.repo?.length ?? 1)

function summary(samples) {
  const sorted = samples.slice().sort((a, b) => a - b)
  const n = sorted.length
  const median = (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2
  return { min: sorted[0], median, p95: sorted[Math.ceil(n * 0.95) - 1], max: sorted.at(-1) }
}

// Subscribe only to observe actual child processes. Leave runGit and its environment intact.
let spawns = 0
let logs = 0
subscribe("child_process", ({ process: child }) => {
  child.once("spawn", () => {
    if (/^git(?:\.exe)?$/i.test(basename(child.spawnfile))) {
      spawns++
      if (child.spawnargs.includes("log")) logs++
    }
  })
})

const dir = mkdtempSync(join(tmpdir(), "bench-worklog-"))
if (synthetic) {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  process.env.GIT_CONFIG_GLOBAL = join(dir, "empty.gitconfig")
}
const bundle = join(dir, "query.cjs")
let db = join(dir, "worklog.db")
let index
try {
  await build({
    stdin: {
      resolveDir: resolve(import.meta.dirname, "../server/src"),
      contents: `
        export { queryWorklog } from "./worklog"
        export { WorklogIndex, WORKLOG_MAX_COMMITS } from "./worklog-index"
        export { localDay, isCalendarDay } from "./local-date"
        export { gitEnvironment } from "./git-env"
      `,
    },
    bundle: true, platform: "node", outfile: bundle,
  })
  const { queryWorklog, WorklogIndex, WORKLOG_MAX_COMMITS, localDay, isCalendarDay, gitEnvironment } = createRequire(import.meta.url)(bundle)
  const until = values.until ?? localDay(new Date())
  const start = new Date(`${until}T12:00:00`)
  start.setDate(start.getDate() - 29)
  const since = values.since ?? localDay(start)
  if (!isCalendarDay(since) || !isCalendarDay(until) || since > until) throw new Error("Expected YYYY-MM-DD dates with since <= until")

  const git = (cwd, args, input) => execFileSync("git", args, { cwd, input, env: gitEnvironment(), windowsHide: true })
  const first = Date.parse(`${since}T12:00:00`)
  const last = Date.parse(`${until}T12:00:00`)
  function populate(path, name, append = false) {
    if (!append) {
      mkdirSync(path)
      git(path, ["init", "-q", "-b", "main"])
      git(path, ["config", "user.email", `${name}@example.org`])
    }
    let stream = ""
    for (let i = 0; i < (append ? 1 : commits); i++) {
      const date = append || commits === 1 ? last : first + (last - first) * i / (commits - 1)
      const subject = append ? "updated" : `commit ${i}`
      stream += `commit refs/heads/main\ncommitter Bench <${name}@example.org> ${Math.floor(date / 1000)} +0000\ndata ${subject.length}\n${subject}\n`
      if (append) stream += "from refs/heads/main^0\n"
      stream += "\n"
    }
    git(path, ["fast-import", "--quiet"], stream)
  }
  const repos = Array.from({ length: repoCount }, (_, i) => {
    const id = `repo-${i}`
    const path = synthetic ? join(dir, id) : resolve(values.repo?.[i] ?? ".")
    if (synthetic) populate(path, id)
    else git(path, ["rev-parse", "--git-dir"])
    return { id, path, name: basename(path), displayName: null, archived: false, error: null }
  })

  async function measure(useIndex, from) {
    spawns = logs = 0
    const t = performance.now()
    if (useIndex) index ??= new WorklogIndex(db)
    const result = useIndex ? await queryWorklog(repos, from, until, index) : await queryWorklog(repos, from, until)
    const queried = performance.now()
    const body = JSON.stringify(result)
    const end = performance.now()
    const { rss, heapUsed } = process.memoryUsage()
    const metrics = { ms: end - t, serializeMs: end - queried, spawns, logs, rss, heapUsed }
    return { body, metrics, commits: result.commits.length, failed: result.failed.length }
  }

  async function pair(from, indexedFirst) {
    const a = await measure(indexedFirst, from)
    const b = await measure(!indexedFirst, from)
    if (a.body !== b.body) throw new Error(`Worklog JSON mismatch for ${from} through ${until}`)
    const [baseline, indexed] = indexedFirst ? [b, a] : [a, b]
    if (!baseline.metrics.logs) throw new Error("No baseline git log observed")
    return {
      indexedFirst, commits: a.commits, failed: a.failed, bytes: Buffer.byteLength(a.body),
      baseline: baseline.metrics, indexed: indexed.metrics,
    }
  }

  // Cold and reopen include opening SQLite. Warm pairs alternate which side runs first per window.
  const cold = await pair(since, !values["baseline-first"])
  index.close()
  index = undefined
  const dbBytes = statSync(db, { throwIfNoEntry: false })?.size ?? 0
  const reopen = await pair(since, false)
  if (synthetic && (!dbBytes || reopen.indexed.logs)) throw new Error("Synthetic history was not reused after reopening the index")
  const full = []
  const narrow = []
  for (let i = 0; i < rounds; i++) {
    full.push(await pair(since, i % 2 === 1))
    narrow.push(await pair(until, i % 2 === 0))
  }
  async function profileHot(from) {
    const baseline = await measure(false, from)
    if (!baseline.metrics.logs || baseline.failed || !baseline.commits) {
      throw new Error(`Profile requires a complete, nonempty Git baseline for ${from} through ${until}`)
    }
    const ms = { prepare: 0, read: 0, queryOtherIncludingIdentity: 0, serialize: 0 }
    const nestedFs = {}
    let prepares = 0
    let reads = 0
    const timedIndex = {
      async prepare(...args) {
        prepares++
        const t = performance.now()
        const result = await index.prepare(...args)
        ms.prepare += performance.now() - t
        return result
      },
      read(...args) {
        reads++
        const t = performance.now()
        const result = index.read(...args)
        ms.read += performance.now() - t
        return result
      },
      publish: index.publish.bind(index),
    }
    // The CommonJS bundle reads these methods from node:fs at call time.
    const originals = {}
    const originalRead = fs.promises.readFile
    let asyncReads = 0
    const samples = []
    const memoryBefore = process.memoryUsage()
    const cpuBefore = process.cpuUsage()
    try {
      fs.promises.readFile = function (...args) {
        asyncReads++
        return originalRead.apply(this, args)
      }
      for (const name of ["readFileSync", "statSync", "readdirSync"]) {
        const original = fs[name]
        originals[name] = original
        const timing = { calls: 0, ms: 0 }
        nestedFs[name] = timing
        fs[name] = function (...args) {
          timing.calls++
          const t = performance.now()
          try { return original.apply(this, args) }
          finally { timing.ms += performance.now() - t }
        }
      }
      spawns = logs = 0
      for (let i = 1; i <= profileRuns; i++) {
        const t = performance.now()
        const result = await queryWorklog(repos, from, until, timedIndex)
        const queried = performance.now()
        const body = JSON.stringify(result)
        const end = performance.now()
        samples.push(end - t)
        ms.serialize += end - queried
        if (body !== baseline.body || spawns || prepares !== i || reads !== i * repoCount) {
          throw new Error(`Expected identical JSON and one hot index hit per repo for ${from} through ${until}, iteration ${i}`)
        }
      }
    } finally {
      Object.assign(fs, originals)
      fs.promises.readFile = originalRead
    }
    const cpuMicros = process.cpuUsage(cpuBefore)
    const memoryAfter = process.memoryUsage()
    const totalMs = samples.reduce((sum, elapsed) => sum + elapsed, 0)
    ms.queryOtherIncludingIdentity = totalMs - ms.prepare - ms.read - ms.serialize
    const share = Object.fromEntries(Object.entries(ms).map(([key, elapsed]) => [key, elapsed / totalMs]))
    return {
      runs: profileRuns, commits: baseline.commits, prepares, reads, spawns, elapsedMs: summary(samples),
      totalMs, ms, share, nestedFs, asyncReads, cpuMicros, memoryBefore, memoryAfter,
    }
  }
  const profile = profileRuns ? { full: await profileHot(since), narrow: await profileHot(until) } : undefined
  const builds = [cold]
  for (let i = 1; i < rebuilds; i++) {
    index.close()
    index = undefined
    db = join(dir, `worklog-${i}.db`)
    builds.push(await pair(since, i % 2 === 0 ? cold.indexedFirst : !cold.indexedFirst))
  }
  const updates = []
  if (synthetic) {
    if ([...full, ...narrow].some(p => p.indexed.spawns)) throw new Error("Warm queries started Git")
    for (let i = 1; i <= rebuilds; i++) {
      populate(repos[0].path, repos[0].name, true)
      const update = await pair(since, i % 2 === 1)
      if (update.indexed.logs !== 1 || update.indexed.spawns !== 1) throw new Error("Expected only the changed repository's git log")
      const added = Math.min(i, Math.max(0, WORKLOG_MAX_COMMITS - commits))
      if (update.commits !== cold.commits + added) throw new Error("Unexpected updated commit count")
      updates.push(update)
    }
    if (cold.commits !== repoCount * Math.min(commits, WORKLOG_MAX_COMMITS)) {
      throw new Error("Unexpected synthetic commit count")
    }
  }
  function report(pairs) {
    const baselineMs = summary(pairs.map(p => p.baseline.ms))
    const indexedMs = summary(pairs.map(p => p.indexed.ms))
    const zeroGit = pairs.every(p => p.indexed.spawns === 0)
    const comparable = zeroGit && rounds >= 10 && pairs.every(p => p.commits > 0 && !p.failed)
    const speedup = comparable ? baselineMs.median / indexedMs.median : null
    return {
      baselineMs, indexedMs, zeroGit, speedup, meets100x: speedup === null ? null : speedup >= 100,
      savedMs: summary(pairs.map(p => p.baseline.ms - p.indexed.ms)),
      pairs,
    }
  }
  console.log(JSON.stringify({
    node: process.version, git: git(dir, ["--version"]).toString().trim(), platform: process.platform,
    synthetic, repoCount, commitsPerRepo: synthetic ? commits : undefined, since, until, rounds, dbBytes,
    cold, reopen, full: report(full), narrow: report(narrow), changed: updates[0],
    builds: report(builds), updates: updates.length ? report(updates) : undefined,
    maxRssKiB: process.resourceUsage().maxRSS, profile,
  }, null, 2))
} finally {
  index?.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
