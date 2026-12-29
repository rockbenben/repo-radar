import type { ChildProcess } from "node:child_process"
import { channel } from "node:diagnostics_channel"
import { mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { getRepoStatus } from "../src/git"
import type { RepoStatus } from "../src/types"
import { queryWorklog } from "../src/worklog"
import { WorklogIndex } from "../src/worklog-index"
import { cleanupFixtures, git, makeRepoWithDates } from "./fixtures"

const first = "2026-07-10"
const last = "2026-07-12"
let dir: string
let globalConfig: string
let index: WorklogIndex

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rr-worklog-index-"))
  globalConfig = join(dir, "global.gitconfig")
  vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig)
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1")
  index = new WorklogIndex(join(dir, "index.db"))
})

afterEach(() => {
  vi.unstubAllEnvs()
  index.close()
  rmSync(dir, { recursive: true, force: true })
})
afterAll(cleanupFixtures)

async function compare(repos: RepoStatus[], since = first, until = last) {
  const [indexed, live] = await Promise.all([
    queryWorklog(repos, since, until, index),
    queryWorklog(repos, since, until),
  ])
  expect(indexed).toStrictEqual(live)
  return indexed
}

function writeFixedTime(file: string, contents: string) {
  writeFileSync(file, contents)
  utimesSync(file, 1700000000, 1700000000)
}

it("serves different date ranges from a warm index without starting Git", async () => {
  const repo = await getRepoStatus(makeRepoWithDates(["2026-07-10T12:00:00", "2026-07-12T12:00:00"]))
  const children: ChildProcess[] = []
  const gitCalls = () => children.filter(p => /(?:^|[\\/])git(?:\.exe)?$/i.test(p.spawnfile)).map(p => p.spawnargs)
  const record = (event: unknown) => children.push((event as { process: ChildProcess }).process)
  const events = channel("child_process")
  events.subscribe(record)
  try {
    const all = await queryWorklog([repo], first, last, index)
    expect(gitCalls().length).toBeGreaterThan(0)
    children.length = 0
    const day = await queryWorklog([repo], last, last, index)
    expect(day.commits.map(c => c.subject)).toEqual(["c1"])
    expect(day.me?.emails).toEqual(["test@test.local"])
    day.commits[0].subject = "caller edit"
    const again = await queryWorklog([repo], last, last, index)
    expect(again.commits[0].subject).toBe("c1")
    again.commits[0].subject = "second edit"
    expect((await queryWorklog([repo], last, last, index)).commits[0].subject).toBe("c1")
    const renamed = await queryWorklog([{ ...repo, displayName: "updated" }], last, last, index)
    expect(renamed.commits[0].repoName).toBe("updated")
    expect(await queryWorklog([repo], first, last, index)).toStrictEqual(all)
    expect(gitCalls()).toEqual([])
  } finally {
    events.unsubscribe(record)
  }
})

it("invalidates a warm local day when the time zone changes", async () => {
  const original = Intl.DateTimeFormat().resolvedOptions().timeZone
  try {
    vi.stubEnv("TZ", "UTC")
    const repo = await getRepoStatus(makeRepoWithDates(["2026-07-12T01:00:00Z"]))
    await compare([repo], last, last)
    expect((await compare([repo], last, last)).commits).toHaveLength(1)
    vi.stubEnv("TZ", "America/New_York")
    expect((await compare([repo], last, last)).commits).toHaveLength(0)
    expect((await compare([repo])).commits[0].day).toBe("2026-07-11")
  } finally {
    // On Windows deleting TZ alone leaves Node using the last assigned zone.
    vi.stubEnv("TZ", original)
  }
})

it("detects a loose side branch rewrite with unchanged length and mtime", async () => {
  const path = makeRepoWithDates(["2026-07-10T12:00:00", "2026-07-12T12:00:00"])
  const tip = git(path, "rev-parse", "HEAD").trim()
  git(path, "reset", "--hard", "HEAD~1")
  const side = join(path, ".git", "refs", "heads", "side")
  writeFixedTime(side, tip + "\n")
  const repo = await getRepoStatus(path)
  expect((await compare([repo])).commits).toHaveLength(2)
  await compare([repo])
  await compare([repo])
  writeFixedTime(side + ".lock", git(path, "rev-parse", "HEAD").trim() + "\n")
  renameSync(side + ".lock", side)
  expect((await compare([repo])).commits.map(c => c.subject)).toEqual(["c0"])
  writeFixedTime(side, tip + "\n")
  expect((await compare([repo])).commits).toHaveLength(2)
})

it("refreshes identity when global config appears and either scope changes at fixed size and mtime", async () => {
  const path = makeRepoWithDates(["2026-07-10T12:00:00"])
  const local = join(path, ".git", "config")
  const config = readFileSync(local, "utf8")
  writeFixedTime(local, config)
  const repo = await getRepoStatus(path)
  const me = async () => (await compare([repo])).me
  expect((await me())?.email).toBe("test@test.local")
  writeFixedTime(globalConfig, "[user]\nname = Kim\nemail = kim@example.org\n")
  expect(await me()).toMatchObject({ name: "Kim", email: "kim@example.org" })
  writeFixedTime(globalConfig, "[user]\nname = Sam\nemail = sam@example.org\n")
  expect(await me()).toMatchObject({ name: "Sam", email: "sam@example.org" })
  writeFixedTime(local, config.replace("test@test.local", "work@test.local"))
  expect((await me())?.emails).toEqual(["sam@example.org", "work@test.local"])
})

it("refreshes the effective email when only a nested include changes", async () => {
  const path = makeRepoWithDates(["2026-07-10T12:00:00"])
  git(path, "config", "include.path", "outer")
  writeFileSync(join(path, ".git", "outer"), "[include]\npath = inner\n")
  const inner = join(path, ".git", "inner")
  writeFixedTime(inner, "[user]\nemail = one@example.org\n")
  const repo = await getRepoStatus(path)
  expect((await compare([repo])).me?.email).toBe("one@example.org")
  writeFixedTime(inner, "[user]\nemail = two@example.org\n")
  expect((await compare([repo])).me?.email).toBe("two@example.org")
})

it("widens a cached day across non-monotonic dates and refreshes metadata after reopening", async () => {
  const path = makeRepoWithDates(["2026-07-12T11:00:00", "2026-07-10T12:00:00"])
  const repo = await getRepoStatus(path)
  const day = await compare([repo], last, last)
  expect(day.commits.map(c => c.subject)).toEqual(["c0"])
  expect(await queryWorklog([repo], last, last, index)).toStrictEqual(day)
  expect((await compare([repo])).commits.map(c => c.subject)).toEqual(["c0", "c1"])

  index.close()
  index = new WorklogIndex(join(dir, "index.db"))
  git(path, "config", "user.email", "updated@test.local")
  const renamed = { ...repo, displayName: "Renamed", name: "new-dir" }
  const result = await compare([renamed])
  expect(result.me?.emails).toContain("updated@test.local")
  expect(result.commits[0]).toMatchObject({ repoName: "Renamed", repoDir: "new-dir", authorEmail: "test@test.local" })
  expect((await compare([{ ...renamed, archived: true }])).commits).toEqual([])
})

it("tracks reset, movement and deletion of a packed side branch, and detached HEAD", async () => {
  const path = makeRepoWithDates(["2026-07-10T12:00:00", "2026-07-11T12:00:00", "2026-07-12T12:00:00"])
  const repo = await getRepoStatus(path)
  const tip = git(path, "rev-parse", "HEAD").trim()
  const subjects = async () => (await compare([repo])).commits.map(c => c.subject)
  expect(await subjects()).toEqual(["c2", "c1", "c0"])
  git(path, "reset", "--hard", "HEAD~2")
  expect(await subjects()).toEqual(["c0"])
  git(path, "branch", "side", `${tip}~1`)
  git(path, "pack-refs", "--all")
  expect(await subjects()).toEqual(["c1", "c0"])
  git(path, "branch", "-f", "side", tip)
  git(path, "pack-refs", "--all")
  expect(await subjects()).toEqual(["c2", "c1", "c0"])
  git(path, "branch", "-D", "side")
  expect(await subjects()).toEqual(["c0"])
  git(path, "checkout", "-q", "--detach", tip)
  expect(await subjects()).toEqual(["c2", "c1", "c0"])
  git(path, "checkout", "-q", "main")
  expect(await subjects()).toEqual(["c0"])
})

it("distinguishes an empty repository from a failed scan or unreadable history and recovers", async () => {
  const path = makeRepoWithDates(["2026-07-10T12:00:00"])
  const repo = { ...await getRepoStatus(path), displayName: "Project" }
  const empty = await getRepoStatus(makeRepoWithDates([]))
  const initial = await compare([empty, repo])
  expect(initial.failed).toEqual([])
  expect(initial.commits).toHaveLength(1)
  expect(await compare([empty, { ...repo, error: "offline" }])).toMatchObject({ commits: [], failed: ["Project"] })
  renameSync(join(path, ".git"), join(path, "offline"))
  expect(await compare([empty, repo])).toMatchObject({ commits: [], failed: ["Project"] })
  renameSync(join(path, "offline"), join(path, ".git"))
  expect(await compare([empty, repo])).toStrictEqual(initial)
})

it("falls back to Git without overwriting an unreadable index", async () => {
  const repo = await getRepoStatus(makeRepoWithDates(["2026-07-10T12:00:00"]))
  const file = join(dir, "index.db")
  writeFileSync(file, "invalid database")
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    expect((await compare([repo])).commits).toHaveLength(1)
    expect(readFileSync(file, "utf8")).toBe("invalid database")
    expect(warn).toHaveBeenCalled()
  } finally {
    warn.mockRestore()
  }
})

it("keeps linked worktrees with different detached tips separate", async () => {
  const path = makeRepoWithDates(["2026-07-10T12:00:00", "2026-07-11T12:00:00"])
  const linked = join(dir, "linked")
  git(path, "worktree", "add", "-q", "--detach", linked, "HEAD")
  git(path, "reset", "--hard", "HEAD~1")
  const repos = await Promise.all([getRepoStatus(path), getRepoStatus(linked)])
  await compare(repos)
  expect((await compare(repos)).commits.map(c => c.subject)).toEqual(["c1", "c0", "c0"])
  git(linked, "checkout", "-q", "--detach", "HEAD~1")
  expect((await compare(repos)).commits.map(c => c.subject)).toEqual(["c0", "c0"])
})
