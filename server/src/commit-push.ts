import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fetchConfig, trackingTips } from "./fetch"
import { runGit, runGitWithInput, splitLines } from "./git"
import type { PushPreview } from "./types"
import { readWorktreeMarker } from "./worktree-marker"

const quiet = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }

export interface PushTarget {
  branch: string
  remote: string
  destination: string
  url: string
  rawUrl: string
  pushUrl: string | null
}

async function resolveTarget(path: string, branch: string): Promise<PushTarget | null> {
  const { stdout } = await runGit(path, ["config", "--null", "--get-regexp",
    "^(branch\\..*\\.(remote|pushremote|merge)|remote\\.pushdefault|remote\\..*\\.(url|pushurl|push|mirror)|push\\.default)$"])
  const settings = new Map<string, string[]>()
  for (const record of stdout.split("\0")) {
    if (!record) continue
    const i = record.indexOf("\n")
    const key = i < 0 ? record : record.slice(0, i)
    const value = i < 0 ? "true" : record.slice(i + 1)
    settings.set(key, [...(settings.get(key) ?? []), value])
  }
  const get = (key: string) => settings.get(key)?.at(-1)
  const remotes = [...settings.keys()].filter(k => k.startsWith("remote.") && k.endsWith(".url")).map(k => k.slice(7, -4))
  const fallback = remotes.length === 1 ? remotes[0] : "origin"
  const upstream = get(`branch.${branch}.remote`) ?? fallback
  const remote = get(`branch.${branch}.pushremote`) ?? get("remote.pushdefault") ?? upstream
  if (!remotes.includes(remote) || remote === ".") return null
  const mirror = get(`remote.${remote}.mirror`)
  if (mirror !== undefined && !/^(false|no|off|0)$/i.test(mirror)) return null

  const mode = (get("push.default") ?? "simple").toLowerCase()
  let destination = `refs/heads/${branch}`
  const refspecs = settings.get(`remote.${remote}.push`)
  if (refspecs) {
    const [source, dest, extra] = refspecs[0].split(":")
    if (refspecs.length !== 1 || extra !== undefined || (source !== destination && source !== "HEAD")) return null
    if (!dest?.startsWith("refs/heads/") || dest.includes("*")) return null
    destination = dest
  } else if (mode === "upstream" || mode === "tracking" || (mode === "simple" && remote === upstream)) {
    const merges = settings.get(`branch.${branch}.merge`)
    if (remote !== upstream || merges?.length !== 1 || !merges[0].startsWith("refs/heads/")) return null
    if (mode === "simple" && merges[0] !== destination) return null
    destination = merges[0]
  } else if (mode !== "current" && mode !== "simple") return null

  const urls = settings.get(`remote.${remote}.url`)
  const pushUrls = settings.get(`remote.${remote}.pushurl`)
  if (!urls?.length || !urls[0]) return null
  if (pushUrls ? (pushUrls.length !== 1 || !pushUrls[0]) : urls.length !== 1) return null
  const rawUrl = urls[0]
  const pushUrl = pushUrls?.[0] ?? null

  const result = await runGit(path, ["remote", "get-url", "--push", "--all", "--", remote])
  const url = result.stdout.replace(/\r?\n$/, "")
  if (!url || /[\r\n]/.test(url)) return null
  return { branch, remote, destination, url, rawUrl, pushUrl }
}

export function pushTarget(path: string, branch: string | null) {
  return branch ? resolveTarget(path, branch).catch(() => null) : null
}

// The temporary remote keeps the reviewed ref/URL independent of live remote
// mutations. However, native pre-push hooks receive the configured remote name;
// substituting our private alias can bypass destination-specific hook policies.
// Delegate stdin, URL and exit status intact, restoring only the hook's name.
async function pushWithOriginalHook(path: string, remote: string, args: string[], timeout: number, env: Record<string, string>) {
  const { stdout } = await runGit(path, ["rev-parse", "--git-path", "hooks"])
  const hook = resolve(path, stdout.replace(/\r?\n$/, ""), "pre-push")
  try {
    await access(hook, constants.X_OK)
  } catch (err) {
    if (["ENOENT", "EACCES", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) {
      return runGit(path, args, timeout, env)
    }
    throw err
  }
  const proxy = await mkdtemp(join(tmpdir(), "rr-push-hook-"))
  try {
    await writeFile(join(proxy, "pre-push"), '#!/bin/sh\nunset GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT\nexec "$RR_PUSH_HOOK" "$RR_PUSH_REMOTE" "$2"\n', { mode: 0o755 })
    return await runGit(path, ["-c", `core.hooksPath=${proxy}`, ...args], timeout, {
      ...env, RR_PUSH_HOOK: hook, RR_PUSH_REMOTE: remote,
    })
  } finally {
    // A cleanup error must not report a completed remote push as failed.
    await rm(proxy, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

export async function pushCommit(path: string, target: PushTarget | null, oid: string | null, timeout: number) {
  if (!target) throw new Error("push.unsafe")
  if (!oid) throw new Error("push.changed")
  const { branch, remote, destination, url, rawUrl, pushUrl } = target
  const current = await pushTarget(path, branch)
  if (!current || current.remote !== remote || current.destination !== destination ||
    current.url !== url || current.rawUrl !== rawUrl || current.pushUrl !== pushUrl) {
    throw new Error("push.changed")
  }
  const ref = `refs/heads/${branch}`
  const refs = await runGit(path, ["for-each-ref", "--format=%(HEAD)%09%(refname)%09%(objectname)", "--", ref])
  if (!splitLines(refs).includes(`*\t${ref}\t${oid}`)) throw new Error("push.changed")
  const beforeFetch = await fetchConfig(path, remote).catch(() => null)
  const trackingRefs: { tracking: string; old: string }[] = []
  if (beforeFetch) {
    const oldTips = await trackingTips(path).catch(() => null)
    const mapped = beforeFetch.map(destination)
    const seen = new Set<string>()
    if (oldTips) {
      for (const { tracking } of mapped) {
        if (!tracking.startsWith("refs/remotes/") || seen.has(tracking) || oldTips.get(tracking) === "" ||
          tracking.endsWith("/HEAD") || /[\s\0]/.test(tracking)) {
          trackingRefs.length = 0
          break
        }
        seen.add(tracking)
        trackingRefs.push({ tracking, old: oldTips.get(tracking) ?? "0".repeat(oid.length) })
      }
    }
  }
  const alias = `rr-${randomUUID()}`
  const env: Record<string, string> = pushUrl
    ? {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: `remote.${alias}.url`,
        GIT_CONFIG_VALUE_0: rawUrl,
        GIT_CONFIG_KEY_1: `remote.${alias}.pushurl`,
        GIT_CONFIG_VALUE_1: pushUrl,
      }
    : {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `remote.${alias}.url`,
        GIT_CONFIG_VALUE_0: rawUrl,
      }
  const pushed = await pushWithOriginalHook(path, remote, ["push", "--no-follow-tags", "--recurse-submodules=no", "--", alias, `${oid}:${destination}`], timeout, env)
  if (beforeFetch && trackingRefs.some(r => r.old !== oid)) {
    const [afterFetch, afterTarget] = await Promise.all([
      fetchConfig(path, remote).catch(() => null),
      pushTarget(path, branch),
    ])
    if (afterFetch?.key === beforeFetch.key && afterTarget &&
      afterTarget.remote === remote && afterTarget.destination === destination &&
      afterTarget.url === url && afterTarget.rawUrl === rawUrl && afterTarget.pushUrl === pushUrl) {
      const commands = trackingRefs.map(r => r.old === oid
        ? `verify ${r.tracking} ${r.old}\n`
        : `update ${r.tracking} ${oid} ${r.old}\n`)
      await runGitWithInput(path, ["update-ref", "--no-deref", "--stdin", "-m", `push ${remote}`],
        `start\n${commands.join("")}prepare\ncommit\n`, timeout, quiet).catch(() => {})
    }
  }
  return pushed
}

async function pushSnapshot(path: string) {
  const marker = readWorktreeMarker(path)
  if (!marker) return null
  const refs = await runGit(path, ["for-each-ref", "--format=%(HEAD)%09%(refname)%09%(objectname)", "refs/heads/"])
  const current = refs.stdout.split(/\r?\n/).find(line => line.startsWith("*\trefs/heads/"))
  if (!current) return null
  const [, ref, head] = current.split("\t")
  const target = await pushTarget(path, ref.slice("refs/heads/".length))
  if (!target || !head) return null
  const revision = createHash("sha256").update(JSON.stringify([await realpath(path), marker, head, target])).digest("hex")
  return { target, head, revision }
}

export async function previewPush(path: string, repoId: string): Promise<PushPreview> {
  const snapshot = await pushSnapshot(path)
  if (!snapshot) return { repoId, error: "pushUnavailable" }
  const { target, head, revision } = snapshot
  return { repoId, branch: target.branch, head, remote: target.remote, destination: target.destination.slice("refs/heads/".length), revision }
}

export async function pushReviewed(path: string, revision: string, timeout: number) {
  const snapshot = await pushSnapshot(path)
  if (!snapshot || snapshot.revision !== revision) throw new Error("push.changed")
  return pushCommit(path, snapshot.target, snapshot.head, timeout)
}
