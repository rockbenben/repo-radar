import { createHash, randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { runGit, runGitWithInput, splitLines } from "./git"
import type { FetchPreview } from "./types"
import { readWorktreeMarker } from "./worktree-marker"

const quiet = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }
const heads = "refs/heads/"
const remotes = "refs/remotes/"
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export async function fetchConfig(path: string, remoteName?: string) {
  const marker = readWorktreeMarker(path)
  if (!marker) return null
  const ref = await runGit(path, ["symbolic-ref", "--quiet", "HEAD"]).then(r => r.stdout.trim()).catch(() => "")
  const branch = ref.startsWith(heads) ? ref.slice(heads.length) : null
  const config = await runGit(path, ["config", "--null", "--get-regexp",
    "^(branch\\..*\\.(remote|merge)|remote\\..*\\.(url|fetch|mirror))$"]).catch(() => null)
  if (!config) return null
  const values = new Map<string, string[]>()
  for (const record of config.stdout.split("\0")) {
    if (!record) continue
    const i = record.indexOf("\n")
    const name = i < 0 ? record : record.slice(0, i)
    values.set(name, [...(values.get(name) ?? []), i < 0 ? "true" : record.slice(i + 1)])
  }
  const names = [...values.keys()].filter(k => k.startsWith("remote.") && k.endsWith(".url")).map(k => k.slice(7, -4))
  const remote = remoteName ?? (branch ? values.get(`branch.${branch}.remote`)?.at(-1) : undefined) ?? (names.length === 1 ? names[0] : "origin")
  const merges = branch ? (values.get(`branch.${branch}.merge`) ?? []) : []
  const specs = values.get(`remote.${remote}.fetch`)
  const urls = values.get(`remote.${remote}.url`)
  const mirror = values.get(`remote.${remote}.mirror`)?.at(-1)
  if (!remote || remote === "." || !specs?.length || urls?.length !== 1 || !urls[0] ||
    (mirror !== undefined && !/^(false|no|off|0)$/i.test(mirror))) return null
  const url = (await runGit(path, ["remote", "get-url", "--all", "--", remote])).stdout.replace(/\r?\n$/, "")
  if (!url || /[\r\n]/.test(url)) return null
  const map = mappings(specs)
  if (!map) return null
  const upstream = merges.length === 1 && merges[0].startsWith(heads) ? map(merges[0]) : []
  const source = upstream.length === 1 ? merges[0] : null
  const key = hash([await realpath(path), marker, branch, remote, merges, specs, urls, url])
  return { branch, remote, map, source, tracking: source ? upstream[0].tracking.slice(remotes.length) : null, rawUrl: urls[0], url, key }
}

type Config = NonNullable<Awaited<ReturnType<typeof fetchConfig>>>
type Ref = { source: string; tracking: string; head: string; old: string; force: boolean }

function match(pattern: string, ref: string) {
  const [prefix, suffix] = pattern.split("*")
  if (suffix === undefined) return ref === prefix ? "" : null
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix) || ref.length < prefix.length + suffix.length) return null
  return ref.slice(prefix.length, ref.length - suffix.length)
}

function mappings(specs: string[]) {
  const excluded: string[] = []
  const positive: { from: string; to: string; force: boolean }[] = []
  for (const spec of specs) {
    if (/^\^refs\/heads\/[^:]+$/.test(spec) && spec.split("*").length <= 2) {
      excluded.push(spec.slice(1))
      continue
    }
    const force = spec.startsWith("+")
    const [from, to, extra] = (force ? spec.slice(1) : spec).split(":")
    if (!from.startsWith(heads) || !to?.startsWith(remotes) || extra !== undefined ||
      from.split("*").length > 2 || from.split("*").length !== to.split("*").length) return null
    positive.push({ from, to, force })
  }
  return (ref: string) => {
    if (excluded.some(pattern => match(pattern, ref) !== null)) return []
    return positive.flatMap(({ from, to, force }) => {
      const part = match(from, ref)
      return part === null ? [] : [{ tracking: to.replace("*", () => part), force }]
    })
  }
}

function connection(config: Config) {
  const alias = `rr-${randomUUID()}`
  const env = { ...quiet, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `remote.${alias}.url`, GIT_CONFIG_VALUE_0: config.rawUrl }
  return { alias, env }
}

export async function trackingTips(path: string) {
  const local = await runGit(path, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)", remotes])
  const old = new Map<string, string>()
  for (const line of splitLines(local)) {
    const [name, oid, symbolic] = line.split("\t")
    old.set(name, symbolic ? "" : oid)
  }
  return old
}

async function checkRefs(path: string, config: Config, upstreamOnly: boolean) {
  const source = upstreamOnly ? config.source : null
  if (upstreamOnly && !source) return null
  const { alias, env } = connection(config)
  const old = await trackingTips(path)
  const listing = await runGit(path, ["ls-remote", "--heads", "--", alias, ...(source ? [source] : [])], 15_000, env)
  if ((await fetchConfig(path))?.key !== config.key) return null
  const refs: Ref[] = []
  const seen = new Set<string>()
  for (const line of splitLines(listing)) {
    const [head, name] = line.split("\t")
    if (!name?.startsWith(heads) || (source && name !== source)) continue
    if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(head)) return null
    for (const { tracking, force } of config.map(name)) {
      if (seen.has(tracking) || old.get(tracking) === "" || tracking.endsWith("/HEAD") || /[\s\0]/.test(tracking)) return null
      seen.add(tracking)
      refs.push({ source: name.slice(heads.length), tracking: tracking.slice(remotes.length), head, old: old.get(tracking) ?? "0".repeat(head.length), force })
    }
  }
  return refs.length ? refs.sort((a, b) => a.tracking < b.tracking ? -1 : 1) : null
}

export async function previewFetch(path: string, repoId: string): Promise<FetchPreview> {
  const config = await fetchConfig(path)
  const refs = config && await checkRefs(path, config, false).catch(() => null)
  if (!config || !refs) return { repoId, error: "fetchUnavailable" }
  return {
    repoId, remote: config.remote, revision: `${config.key}.${hash(refs)}`,
    refs: refs.map(({ source, tracking, head }) => ({ source, tracking, head })),
  }
}

async function download(path: string, config: Config, refs: Ref[], timeout: number) {
  if ((await fetchConfig(path))?.key !== config.key) return false
  const updates = refs.filter(ref => ref.head !== ref.old)
  if (!updates.length) return true
  const { alias, env } = connection(config)
  const ids = [...new Set(updates.map(ref => ref.head))]
  await runGitWithInput(path, [
    "fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head",
    "--refmap=", "--stdin", "--", alias,
  ], `${ids.join("\n")}\n`, timeout, env)
  if ((await fetchConfig(path))?.key !== config.key) return false
  for (const ref of updates) {
    if (!ref.force && !/^0+$/.test(ref.old)) {
      const fastForward = await runGit(path, ["merge-base", "--is-ancestor", ref.old, ref.head], timeout, quiet)
        .then(() => true, () => false)
      if (!fastForward) throw new Error(`git fetch: non-fast-forward update rejected for ${ref.tracking}`)
    }
  }
  const commands = refs.map(ref => ref.head === ref.old
    ? `verify ${remotes}${ref.tracking} ${ref.old}\n`
    : `update ${remotes}${ref.tracking} ${ref.head} ${ref.old}\n`)
  try {
    await runGitWithInput(path, ["update-ref", "--no-deref", "--stdin", "-m", `fetch ${config.remote}`],
      `start\n${commands.join("")}prepare\ncommit\n`, timeout, quiet)
    return true
  } catch (error) {
    const current = await trackingTips(path)
    if (refs.some(ref => (current.get(remotes + ref.tracking) ?? "0".repeat(ref.head.length)) !== ref.old)) return false
    throw error
  }
}

export async function runReviewedFetch(path: string, revision: string, timeout: number) {
  const changed = { ok: false, message: "fetchChanged" }
  const config = await fetchConfig(path)
  if (!config || !revision.startsWith(`${config.key}.`)) return changed
  const refs = await checkRefs(path, config, false)
  if (!refs || revision !== `${config.key}.${hash(refs)}`) return changed
  if (!await download(path, config, refs, timeout)) return changed
  return { ok: true, message: "" }
}

export function checkUpstream(path: string, config: Config) {
  return checkRefs(path, config, true)
}

export async function fetchUpstream(path: string, branch: string, timeout: number, expected?: string, expectedHead?: string) {
  const config = await fetchConfig(path)
  if (!config || config.branch !== branch || (expected && config.key !== expected)) return null
  const refs = await checkRefs(path, config, true)
  if (!refs) {
    if (expectedHead || (await fetchConfig(path))?.key !== config.key) return null
    throw new Error("git fetch: upstream unavailable")
  }
  if (expectedHead && refs[0].head !== expectedHead) return null
  if (!await download(path, config, refs, timeout)) return null
  return remotes + refs[0].tracking
}
