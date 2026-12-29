import { randomUUID } from "node:crypto"
import { runGit } from "./git"

type RemoteChange =
  | { action: "add"; name: string; url: string }
  | { action: "edit"; name: string; url: string; expectedUrl: string }
  | { action: "remove"; name: string; expectedUrl: string }

function safeUrl(url: string): boolean {
  if (url.length > 2048) return false
  const match = /^(?:(?:https:\/\/|ssh:\/\/(?:git@)?)([a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?\/|git@([a-z0-9][a-z0-9.-]*):)([a-z0-9_.~/-]+)$/i.exec(url)
  if (!match || (match[2] && (+match[2] === 0 || +match[2] > 65535))) return false
  return match[4].replace(/\/$/, "").split("/").every(part => part && part !== "." && part !== ".." && !part.startsWith("-"))
}

export function parseRemoteChange(body: Record<string, unknown>): RemoteChange | null {
  const { action, name, url, expectedUrl } = body ?? {}
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(name) ||
      name.includes("..") || name.endsWith(".") || name.endsWith(".lock")) return null
  if (action === "add") return typeof url === "string" && safeUrl(url) ? { action, name, url } : null
  if (typeof expectedUrl !== "string" || !expectedUrl || /[\r\n]/.test(expectedUrl)) return null
  if (action === "remove") return { action, name, expectedUrl }
  if (action === "edit" && typeof url === "string" && safeUrl(url)) return { action, name, expectedUrl, url }
  return null
}

export async function changeRemote(path: string, change: RemoteChange) {
  const { action, name } = change
  try {
    // A temporary config entry lets Git resolve insteadOf and pushInsteadOf without connecting.
    const probe = randomUUID()
    const config = action === "remove" ? [] : ["-c", `remote.${probe}.url=${change.url}`]
    const { stdout } = await runGit(path, [...config, "remote", "-v"], undefined, { LC_ALL: "C" })
    const lines = stdout.split(/\r?\n/)
    const hasUrl = (key: string, url: string, direction: "fetch" | "push") =>
      lines.includes(`${key}\t${url} (${direction})`)
    if (action !== "remove" && (!hasUrl(probe, change.url, "fetch") || !hasUrl(probe, change.url, "push"))) return { ok: false, message: "remote.complex" }
    if (action === "add") {
      await runGit(path, ["remote", "add", "--", name, change.url])
    } else {
      if (!hasUrl(name, change.expectedUrl, "fetch")) return { ok: false, message: "remote.stale" }
      if (!hasUrl(name, change.expectedUrl, "push")) return { ok: false, message: "remote.complex" }
      // remote -v hides additional fetch URLs and an explicit pushurl equal to the fetch URL.
      const pattern = `^remote\\.${name.replaceAll(".", "\\.")}\\.(url|pushurl)$`
      const [local, effective] = await Promise.all([
        runGit(path, ["config", "--local", "-z", "--get-all", `remote.${name}.url`]).catch(() => null),
        runGit(path, ["config", "-z", "--get-regexp", pattern]),
      ])
      if (!local || local.stdout !== `${change.expectedUrl}\0` || effective.stdout !== `remote.${name}.url\n${local.stdout}`) {
        return { ok: false, message: "remote.complex" }
      }
      if (action === "edit") await runGit(path, ["remote", "set-url", "--", name, change.url])
      else await runGit(path, ["remote", "remove", "--", name])
    }
    return { ok: true, message: "" }
  } catch {
    // Git errors may contain credentials from an existing URL.
    return { ok: false, message: "remote.failed" }
  }
}
