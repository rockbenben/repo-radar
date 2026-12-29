import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { normalizePath } from "./repo-identity"
import type { RepoStatus } from "./types"
import { isUnderPath } from "./watch-filter"

interface ManifestEntry {
  name: string
  path: string
  remote: string | null // origin（或首个）远程 URL
  group: string
  tags: string[]
}

export interface Manifest {
  version: number
  exportedAt: string
  repos: ManifestEntry[]
}

function shareableRemote(remote: string | undefined): string | null {
  if (!remote) return null
  if (!/^https?:\/\//i.test(remote)) return remote
  try {
    const url = new URL(remote)
    if (!url.username && !url.password) return remote
    url.username = ""
    url.password = ""
    return url.href
  } catch {
    return null
  }
}

/** 从当前仓库列表生成可版本控制/分享的清单（记录路径与远程，便于备份、换机、环境重建）。 */
export function buildManifest(repos: RepoStatus[], now: string): Manifest {
  return {
    version: 1,
    exportedAt: now,
    repos: repos.map((r) => ({
      name: r.name,
      path: r.path,
      remote: shareableRemote(r.remotes.find((x) => x.name === "origin")?.url ?? r.remotes[0]?.url),
      group: r.group,
      tags: r.tags,
    })),
  }
}

interface ImportSummary {
  added: number // 新并入 manualRepos 的本机已存在仓库数
  alreadyTracked: number // 清单里已跟踪的数量（已在 manualRepos 或落在扫描根下）
  missing: ManifestEntry[] // 本机不存在的条目（供用户按远程手动克隆）
  restored: number // 其中标签/分组被写回配置的数量（见 importManifest 的返回）
  kept: number // 本机已有标签、清单那份没有覆盖的数量（本机数据优先，见 routes.ts 的导入端点）
}

export interface ImportResult {
  manualRepos: string[]
  summary: ImportSummary
  /** 本次新并入的条目（含 tags/group）。调用方据此把标签与分组写回 config——
   *  清单里带了这些字段，README 也承诺「路径、远程、分组、标签」一起搬，
   *  只搬路径等于把用户的分组与标签静默丢掉（换机后 config.tags 为空）。 */
  added: ManifestEntry[]
}

/** 校验任意输入是否为形状合法的清单。 */
export function isManifest(v: unknown): v is Manifest {
  if (typeof v !== "object" || v === null) return false
  const m = v as Record<string, unknown>
  if (!Array.isArray(m.repos)) return false
  return m.repos.every((e) => typeof e === "object" && e !== null && typeof (e as { path?: unknown }).path === "string")
}

/**
 * 把清单里「本机已存在且是 git 仓库」的路径并入 manualRepos；不存在的作为 missing 返回。
 * 不从清单自动克隆到任意路径（避免被构造的清单驱动写盘）；缺失项由用户经克隆对话框自行处理。
 *
 * **落在扫描根下的仓库不再写进 manualRepos**：那些路径已经由 scan() 纳入看板，再记一次只会让
 * 「新增 N」虚高；而 manualRepos 的用途是补充扫描根之外的手动仓库（见 store.doRefreshAll 的
 * 去重注释）。同机导入一份自己导出的清单时，绝大多数条目都落在扫描根下，此前会被全部算成「新增」。
 *
 * 新并入的条目连同 tags/group 一起返回（added）：标签与分组存在 config 里、按**仓库 id** 索引，
 * 而 id 是路径的哈希（见 git.ts 的 repoId）——调用方用同一个 repoId(path) 就能把标签写回
 * 正确的键上。
 */
export function importManifest(manifest: Manifest, manualRepos: string[], roots: string[] = []): ImportResult {
  // 与 store 的去重口径一致：resolve 掉尾分隔符/相对写法，再按本机文件系统的大小写语义归一化。
  // 裸 toLowerCase 挡不住 Windows 上「同一个目录的两种拼写」，会把已跟踪的仓库又算一次「新增」。
  const seen = new Set(manualRepos.map((p) => normalizePath(resolve(p))))
  const next = [...manualRepos]
  let added = 0
  let alreadyTracked = 0
  const missing: ManifestEntry[] = []
  const addedEntries: ManifestEntry[] = []
  for (const e of manifest.repos) {
    const entry: ManifestEntry = {
      name: typeof e.name === "string" ? e.name : e.path,
      path: e.path,
      remote: typeof e.remote === "string" ? e.remote : null,
      group: typeof e.group === "string" ? e.group : "",
      tags: Array.isArray(e.tags) ? e.tags.filter((t): t is string => typeof t === "string") : [],
    }
    if (existsSync(join(entry.path, ".git"))) {
      // 扫描根归属交给 isUnderPath（scaffold/watcher 用的是同一份实现）：根目录尾分隔符、分隔符风格、
      // Windows 大小写都由它处理，手写前缀比较会在盘符根 / 大小写差异上漏判。
      const underRoot = roots.some((root) => isUnderPath(entry.path, root))
      const key = normalizePath(resolve(entry.path))
      if (underRoot || seen.has(key)) alreadyTracked++
      else {
        next.push(entry.path)
        seen.add(key)
        added++
        addedEntries.push(entry)
      }
    } else {
      missing.push(entry)
    }
  }
  return { manualRepos: next, summary: { added, alreadyTracked, missing, restored: 0, kept: 0 }, added: addedEntries }
}
