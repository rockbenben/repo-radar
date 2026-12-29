import { createHash } from "node:crypto"
import { runGit, splitLines } from "./git"
import type { PushPreview } from "./types"
import { readWorktreeMarker } from "./worktree-marker"

export interface PushTarget {
  branch: string
  remote: string
  destination: string
  url: string
}

async function resolveTarget(path: string, branch: string): Promise<PushTarget | null> {
  const { stdout } = await runGit(path, ["config", "--null", "--get-regexp",
    "^(branch\\..*\\.(remote|pushremote|merge)|remote\\.pushdefault|remote\\..*\\.(url|push|mirror)|push\\.default)$"])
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

  const result = await runGit(path, ["remote", "get-url", "--push", "--all", "--", remote])
  const url = result.stdout.replace(/\r?\n$/, "")
  if (!url || /[\r\n]/.test(url)) return null
  return { branch, remote, destination, url }
}

export function pushTarget(path: string, branch: string | null) {
  return branch ? resolveTarget(path, branch).catch(() => null) : null
}

export async function pushCommit(path: string, target: PushTarget | null, oid: string | null, timeout: number) {
  if (!target) throw new Error("push.unsafe")
  if (!oid) throw new Error("push.changed")
  const { branch, remote, destination, url } = target
  const current = await pushTarget(path, branch)
  if (!current || current.remote !== remote || current.destination !== destination || current.url !== url) {
    throw new Error("push.changed")
  }
  const ref = `refs/heads/${branch}`
  const refs = await runGit(path, ["for-each-ref", "--format=%(HEAD)%09%(refname)%09%(objectname)", "--", ref])
  if (!splitLines(refs).includes(`*\t${ref}\t${oid}`)) throw new Error("push.changed")
  return runGit(path, ["push", "--no-follow-tags", "--recurse-submodules=no", "--", remote, `${oid}:${destination}`], timeout)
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
  const revision = createHash("sha256").update(JSON.stringify([path, marker, head, target])).digest("hex")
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
