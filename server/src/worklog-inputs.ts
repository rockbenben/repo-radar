import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { runGit } from "./git"
import { mapLimit } from "./map-limit"
import { worktreeLocation } from "./worktree-marker"

type Sources = { environment: string; files: string[]; globals: string[] }
export type WorklogVersion = { history: string; config: string; unborn: boolean }

// Avoid initializing a locale formatter just to get the zone on first use.
// Read it again for each snapshot so a zone change invalidates day buckets.
function localZone() {
  const { Temporal } = globalThis as { Temporal?: { Now: { timeZoneId(): string } } }
  return Temporal?.Now.timeZoneId() ?? Intl.DateTimeFormat().resolvedOptions().timeZone
}

function environment() {
  const e = process.env
  return JSON.stringify([e.HOME, e.USERPROFILE, e.HOMEDRIVE, e.HOMEPATH, e.XDG_CONFIG_HOME, e.GIT_CONFIG_GLOBAL,
    e.GIT_CONFIG_SYSTEM, e.GIT_CONFIG_NOSYSTEM, e.GIT_EXEC_PATH, e.PATH, e.PREFIX])
}

// Ask Git which files it would read, including absent ones. Never assume ~/.gitconfig
// is the only source, or that a previous negative lookup stays valid.
async function sources(env: string, origins?: Promise<Set<string> | undefined>): Promise<Sources | undefined> {
  // With plain config files Git can confirm the install prefix and home
  // directory in the identity query. Keep watching the missing XDG file too.
  if (origins && !process.env.XDG_CONFIG_HOME && !process.env.GIT_CONFIG_GLOBAL &&
      !process.env.GIT_CONFIG_SYSTEM && !process.env.GIT_CONFIG_NOSYSTEM) {
    const predicted = candidates(env)
    const seen = predicted.files.every(isAbsolute) && existsSync(predicted.files[0]) && existsSync(predicted.globals[1]) ? await origins : undefined
    if (seen?.has(`system:${resolve(predicted.files[0])}`) &&
        seen.has(`global:${resolve(predicted.globals[1])}`)) return predicted
  }
  const variable = async (name: string, override?: string) => {
    if (override && isAbsolute(override)) return [override]
    const { stdout } = await runGit(process.cwd(), ["var", name])
    const paths = stdout.trimEnd().split("\n")
    if (paths.some(p => !isAbsolute(p))) throw new Error("Unresolved Git configuration path")
    return paths
  }
  try {
    const [globals, system] = await Promise.all([
      variable("GIT_CONFIG_GLOBAL", process.env.GIT_CONFIG_GLOBAL),
      process.env.GIT_CONFIG_NOSYSTEM === "1" ? [] : variable("GIT_CONFIG_SYSTEM", process.env.GIT_CONFIG_SYSTEM),
    ])
    return { environment: env, files: [...system, ...globals], globals }
  } catch { return undefined }
}

async function optional(path: string) {
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info) return undefined
  if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error("Unsupported Git metadata")
  return readFile(path)
}

async function configHash(files: string[], seed: string | Promise<string | undefined>) {
  const [base, contents] = await Promise.all([seed, Promise.all(files.map(optional))])
  if (!base) return
  const hash = createHash("sha256").update(base)
  for (const [i, data] of contents.entries()) {
    // Includes can appear, disappear or depend on the checked out branch. Let
    // Git resolve them and non-files reference backends on every query.
    if (data && /\[\s*include|\breftable\b/i.test(data.toString())) return
    hash.update(JSON.stringify([files[i], data?.length])).update(data ?? "")
  }
  return hash.digest("hex")
}

async function branchTips(root: string) {
  const pending = [root]
  const files: string[] = []
  let count = 0
  while (pending.length) {
    const dir = pending.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++count > 4096) return
      const file = join(dir, entry.name)
      if (entry.isDirectory()) pending.push(file)
      else {
        if (!entry.isFile() || entry.name.includes("\ufffd") || statSync(file).size > 128) return
        files.push(file)
      }
    }
  }
  return mapLimit(files, 4, async file => {
    const ref = await readFile(file, "utf8")
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})\s*$/.test(ref)) throw new Error("Unsupported branch ref")
    return { file, ref }
  })
}

// On an empty index only, read likely config locations while Git reports
// its actual paths. No entry can be read or published on a prediction alone.
function candidates(env: string): Sources {
  const home = process.env.HOME || homedir()
  const globals = process.env.GIT_CONFIG_GLOBAL ? [process.env.GIT_CONFIG_GLOBAL] :
    [join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config"), join(home, ".gitconfig")]
  const system = process.env.GIT_CONFIG_SYSTEM || (process.platform === "win32"
    ? join(process.env.ProgramFiles || "C:/Program Files", "Git", "etc", "gitconfig") : "/etc/gitconfig")
  return { environment: env, globals, files: process.env.GIT_CONFIG_NOSYSTEM === "1" ? globals : [system, ...globals] }
}

function metadataPaths(path: string) {
  const location = worktreeLocation(path)
  if (!location) return
  const { marker, gitDir: git } = location
  const pointer = join(git, "commondir")
  const common = statSync(pointer, { throwIfNoEntry: false }) ? resolve(git, readFileSync(pointer, "utf8").trimEnd()) : git
  return { marker, git, common, files: [join(common, "config"), join(git, "config.worktree")] }
}

async function repositoryVersion(path: string, shared: Promise<string | undefined>, zone: () => string): Promise<WorklogVersion | undefined> {
  try {
    const paths = metadataPaths(path)
    if (!paths) return
    const { marker, git, common, files } = paths
    const [config, head, packed, tips, tz] = await Promise.all([
      configHash(files, shared),
      readFile(join(git, "HEAD"), "utf8"),
      optional(join(common, "packed-refs")),
      branchTips(join(common, "refs", "heads")),
      Promise.resolve().then(() => {
        if (!statSync(join(common, "objects")).isDirectory()) return
        if (["shallow", "info/grafts", "refs/replace", "reftable"].some(name => statSync(join(common, name), { throwIfNoEntry: false }))) return
        return zone()
      }),
    ])
    if (!tz || !config || !tips || packed?.includes(" refs/replace/")) return
    if (!/^(?:ref: refs\/heads\/[^\r\n]+|[a-f0-9]{40}|[a-f0-9]{64})\s*$/.test(head)) return
    const hash = createHash("sha256").update(JSON.stringify([path, marker, common, tz, process.versions.tz, config, head]))
    hash.update(packed ?? "")
    const target = head.startsWith("ref: ") ? head.slice(5).trimEnd() : ""
    const loose = target && !packed?.includes(` ${target}`) ? join(common, target) : ""
    let unborn = Boolean(loose)
    for (const { file, ref } of tips) {
      if (file === loose) unborn = false
      hash.update(JSON.stringify([file, ref]))
    }
    return { history: hash.digest("hex"), config, unborn }
  } catch { return }
}

export class WorklogInputs {
  private sources?: Sources
  private pending?: Promise<void>

  discover(origins?: Promise<Set<string> | undefined>) {
    const env = environment()
    if (this.sources?.environment === env) return
    this.sources = undefined
    this.pending ??= sources(env, origins).then(value => { this.sources = value }).finally(() => { this.pending = undefined })
    return this.pending
  }

  snapshot(predict = false) {
    const source = this.sources ?? (predict ? candidates(environment()) : undefined)
    if (!source || source.environment !== environment()) return
    try {
      const shared = configHash(source.files.map(file => resolve(file)), source.environment).catch(() => undefined)
      let zone: string | undefined
      const getZone = () => zone ??= localZone()
      return {
        multipleGlobals: source.globals.length > 1 && source.globals.every(file => statSync(file, { throwIfNoEntry: false })),
        version: (path: string) => repositoryVersion(path, shared, getZone),
        async config(path: string) {
          const paths = metadataPaths(path)
          return paths && configHash(paths.files, shared)
        },
      }
    } catch { return }
  }
}
