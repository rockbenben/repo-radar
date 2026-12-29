import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { currentGitIdentity, runGit } from "./git"
import { mapLimit } from "./map-limit"
import type { WorklogCommit, WorklogResponse } from "./types"
import { WorklogInputs, type WorklogVersion } from "./worklog-inputs"

// Bound Git output per repository. Keep the cutoff date to evaluate partial
// coverage independently for every requested interval, including empty ones.
export const WORKLOG_MAX_COMMITS = 50_000
export const SEP = "\x1f"
type Repo = { id: string; path: string }
export type WorklogRows = { matches: { timestamp: number; commit: WorklogCommit }[]; failed: string[] }
export type History = { lines: string[]; truncatedAt?: string; fallback?: boolean }

// Git resolves quoting, precedence and local overrides. A failed lookup must
// never make a transient failure sticky across subsequent requests.
async function user(path: string) {
  // The command-scoped sentinel also makes an absent identity a successful read.
  const { stdout } = await runGit(path, ["-c", "repo-radar.probe=1", "config", "--show-scope", "--show-origin", "--no-includes", "--null",
    "--get-regexp", "^(repo-radar\\.probe|user\\.(email|name)|core\\.(autocrlf|symlinks|filemode|fscache))$"])
  const fields = stdout.split("\0")
  const global = { name: "", email: "" }
  const effective = { ...global }
  const origins = new Set<string>()
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const origin = fields[i + 1]
    if ((fields[i] === "system" || fields[i] === "global") && origin.startsWith("file:")) {
      origins.add(`${fields[i]}:${resolve(origin.slice(5))}`)
    }
    const row = fields[i + 2]
    const key = row.startsWith("user.email\n") ? "email" : row.startsWith("user.name\n") ? "name" : null
    if (!key) continue
    const value = row.slice(row.indexOf("\n") + 1).trim()
    if (fields[i] === "global") global[key] = value
    effective[key] = value
  }
  return { global, effective, origins }
}

// Store the original Git rows by local day. Presentation names, partial coverage and
// author filters are resolved on every request, including reads after a restart.
export class WorklogIndex {
  private db?: DatabaseSync
  private closed = false
  private readonly inputs = new WorklogInputs()
  private previous?: { key: string; me: WorklogResponse["me"] }
  private membership?: string
  private empty = true
  private readonly windows = new Map<string, WorklogRows>()

  constructor(private readonly file: string) {}

  private open() {
    if (this.closed) return undefined
    if (this.db) return this.db
    const sqlite = process.getBuiltinModule("node:sqlite")
    if (!sqlite) return undefined
    const db = new sqlite.DatabaseSync(this.file)
    this.db = db
    db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS worklog_v1 (
        repo TEXT PRIMARY KEY, version TEXT NOT NULL, tail TEXT
      );
      CREATE TABLE IF NOT EXISTS worklog_days_v1 (
        repo TEXT NOT NULL REFERENCES worklog_v1(repo) ON DELETE CASCADE,
        day TEXT NOT NULL, rows_json TEXT NOT NULL, PRIMARY KEY(repo, day)
      ) WITHOUT ROWID;
    `)
    this.empty = !db.prepare("SELECT 1 FROM worklog_v1 LIMIT 1").get()
    return db
  }

  close() {
    this.closed = true
    this.windows.clear()
    this.db?.close()
    this.db = undefined
  }

  private disable(error: unknown) {
    console.warn("[repo-radar] Worklog index unavailable, using Git", error)
    this.close()
  }

  private lookup(id: string, version: string, since: string, until: string): History | undefined {
    const rows = this.db?.prepare(`
      SELECT w.tail, d.rows_json FROM worklog_v1 w LEFT JOIN worklog_days_v1 d
        ON w.repo=d.repo AND d.day BETWEEN ? AND ?
      WHERE w.repo=? AND w.version=?
      ORDER BY d.day
    `).all(since, until, id, version)
    if (!rows?.length) return
    const lines = rows.flatMap(({ rows_json }) => rows_json === null ? [] : JSON.parse(String(rows_json)) as string[])
    return { lines, truncatedAt: rows[0].tail === null ? undefined : String(rows[0].tail) }
  }

  private replace(id: string, version: string, history: History, days: Map<string, string[]>) {
    const db = this.db
    if (!db) return
    db.exec("BEGIN IMMEDIATE")
    try {
      db.prepare(`INSERT INTO worklog_v1 VALUES (?, ?, ?) ON CONFLICT(repo)
        DO UPDATE SET version=excluded.version, tail=excluded.tail`).run(id, version, history.truncatedAt ?? null)
      // Resets and branch deletions can remove entire days. A normal commit
      // changes only a few buckets, even when Git returned 50,000 rows.
      db.prepare("DELETE FROM worklog_days_v1 WHERE repo=? AND day NOT IN (SELECT value FROM json_each(?))")
        .run(id, JSON.stringify([...days.keys()]))
      const insert = db.prepare(`INSERT INTO worklog_days_v1 VALUES (?, ?, ?)
        ON CONFLICT(repo, day) DO UPDATE SET rows_json=excluded.rows_json
        WHERE rows_json <> excluded.rows_json`)
      for (const [day, lines] of days) insert.run(id, day, JSON.stringify(lines))
      db.exec("COMMIT")
      this.empty = false
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }

  async prepare(active: Repo[]) {
    if (this.closed) return
    // On a new database let the history reads start before SQLite setup and
    // config discovery. An existing database must be validated before lookup.
    const fresh = !this.db && !existsSync(this.file)
    if (!fresh) this.prune(active)
    if (!active.length || this.closed) return
    if (!fresh) await this.inputs.discover()
    const snapshot = this.inputs.snapshot(fresh)
    if (!snapshot) {
      if (fresh) {
        this.prune(active)
        await this.inputs.discover()
      }
      return
    }
    const versions = await mapLimit(active, 8, repo => snapshot.version(repo.path))
    const key = JSON.stringify(active.map((repo, i) => [repo.path, versions[i]?.config]))
    const identity = async () => {
      if (this.previous?.key === key) return structuredClone(this.previous.me)
      // Start all Git reads before SQLite's synchronous first-open work.
      const pending = versions.every(Boolean) ? mapLimit(active, 8, repo => user(repo.path)) : undefined
      const origins = pending?.then(users => users[0].origins, () => undefined)
      const discovery = fresh ? this.inputs.discover(origins) : undefined
      if (fresh) this.prune(active)
      if (!pending) return undefined
      try {
        const locals = await pending
        // --global chooses one file if both XDG and ~/.gitconfig exist.
        const { global, effective } = locals[0]
        const first = snapshot.multipleGlobals ? await currentGitIdentity(active[0].path)
          : global.email ? global : effective
        const emails = [...new Set([first?.email ?? "", ...locals.map(u => u.effective.email)].filter(Boolean))]
        const me = first?.email ? { ...first, emails } : null
        await discovery
        const after = this.inputs.snapshot()
        if (!after) return undefined
        const checked = await mapLimit(active, 8, repo => after.config(repo.path))
        if (!checked.every((v, i) => v === versions[i]?.config)) return undefined
        this.previous = { key, me: structuredClone(me) }
        return me
      } catch { return undefined }
    }
    return { versions: new Map(active.map((repo, i) => [repo.id, versions[i]])), identity }
  }

  private prune(active: Repo[]) {
    const membership = JSON.stringify(active.map(repo => repo.id))
    if (membership === this.membership) return
    this.windows.clear()
    try {
      const db = this.open()
      if (!db) return
      db.prepare("DELETE FROM worklog_v1 WHERE repo NOT IN (SELECT value FROM json_each(?))")
        .run(membership)
      this.membership = membership
    } catch (error) { this.disable(error) }
  }

  // Only remember rows read from a verified SQLite snapshot. Keep the returned
  // objects independent of the cache, including when callers edit the response.
  read(repo: Repo & { name: string; displayName: string | null }, version: WorklogVersion,
    since: string, until: string, parse: (history: History) => WorklogRows) {
    if (this.empty || this.closed) return
    const key = JSON.stringify([repo.id, version.history, repo.name, repo.displayName, since, until])
    const cached = this.windows.get(key)
    if (cached) return copyRows(cached)
    let history: History | undefined
    try {
      history = this.lookup(repo.id, version.history, since, until)
    } catch (error) { this.disable(error) }
    if (!history) return
    const rows = parse(history)
    if (!rows.failed.length && history.lines.length <= 512 && history.lines.reduce((n, line) => n + line.length, 0) <= 131072) {
      if (this.windows.size >= 16) this.windows.delete(this.windows.keys().next().value!)
      this.windows.set(key, copyRows(rows))
    }
    return rows
  }

  async publish(repo: Repo, version: WorklogVersion, history: History, days: Map<string, string[]>) {
    if (!this.db || (history.fallback && !version.unborn)) return
    await this.inputs.discover()
    // Only publish under the confirmed Git paths and unchanged refs.
    if ((await this.inputs.snapshot()?.version(repo.path))?.history !== version.history) return
    try { this.replace(repo.id, version.history, history, days) } catch (error) { this.disable(error) }
  }
}

function copyRows(rows: WorklogRows): WorklogRows {
  return { matches: rows.matches.map(({ timestamp, commit }) => ({ timestamp, commit: { ...commit } })), failed: [] }
}
