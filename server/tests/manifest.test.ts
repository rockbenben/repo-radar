import { afterAll, describe, expect, it } from "vitest"
import { buildManifest, importManifest, isManifest, type Manifest } from "../src/manifest"
import type { RepoStatus } from "../src/types"
import { dirname, join } from "node:path"
import { cleanupFixtures, makeRepo } from "./fixtures"

afterAll(cleanupFixtures)

const repo = (over: Partial<RepoStatus>): RepoStatus =>
  ({
    id: "x", path: "C:\\r", name: "r", displayName: null, description: null, language: null,
    group: "g", tags: [], favorite: false, archived: false, note: null, lastOpened: null, mergedBranches: [],
    branch: "main", dirty: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
    ahead: 0, behind: 0, stashCount: 0, remotes: [], lastCommit: null, health: [], error: null, scannedAt: "",
    ...over,
  }) as RepoStatus

describe("manifest", () => {
  it("buildManifest records name, path, origin remote, group and tags", () => {
    const m = buildManifest(
      [repo({ name: "a", path: "D:\\p\\a", group: "365", tags: ["web"], remotes: [{ name: "origin", url: "git@x:a.git" }] })],
      "2026-07-15T00:00:00Z",
    )
    expect(m.version).toBe(1)
    expect(m.repos[0]).toEqual({ name: "a", path: "D:\\p\\a", remote: "git@x:a.git", group: "365", tags: ["web"] })
  })

  it("isManifest validates shape", () => {
    expect(isManifest({ repos: [{ path: "x" }] })).toBe(true)
    expect(isManifest({ repos: [{ nope: 1 }] })).toBe(false)
    expect(isManifest({})).toBe(false)
    expect(isManifest(null)).toBe(false)
  })

  it("importManifest adds existing repos to manualRepos and reports missing", () => {
    const present = makeRepo()
    const manifest: Manifest = {
      version: 1,
      exportedAt: "",
      repos: [
        { name: "present", path: present, remote: null, group: "", tags: [] },
        { name: "gone", path: "D:\\does\\not\\exist", remote: "git@x:gone.git", group: "", tags: [] },
      ],
    }
    const { manualRepos, summary } = importManifest(manifest, [])
    expect(manualRepos).toContain(present)
    expect(summary.added).toBe(1)
    expect(summary.missing.map((m) => m.name)).toEqual(["gone"])

    // 再次导入同一清单：已跟踪，不重复
    const second = importManifest(manifest, manualRepos)
    expect(second.summary.added).toBe(0)
    expect(second.summary.alreadyTracked).toBe(1)
  })

  // 同机导入自己的清单：条目几乎都落在扫描根下，scan() 已经把它们纳入看板。
  // 再记进 manualRepos 只会让「新增 N」虚高，且同一条路径被两处跟踪。
  it("importManifest counts repos under a scan root as already tracked instead of adding them", () => {
    const present = makeRepo()
    const root = dirname(present)
    const manifest: Manifest = {
      version: 1,
      exportedAt: "",
      repos: [{ name: "present", path: present, remote: null, group: "", tags: [] }],
    }
    const { manualRepos, summary, added } = importManifest(manifest, [], [root])
    expect(manualRepos).toEqual([])
    expect(added).toEqual([])
    expect(summary).toMatchObject({ added: 0, alreadyTracked: 1, missing: [] })
  })

  it("importManifest recognises a scan root written with another separator or a trailing separator", () => {
    const present = makeRepo()
    const root = `${dirname(present).replace(/\\/g, "/")}/`
    const manifest: Manifest = {
      version: 1,
      exportedAt: "",
      repos: [{ name: "present", path: present, remote: null, group: "", tags: [] }],
    }
    expect(importManifest(manifest, [], [root]).summary.alreadyTracked).toBe(1)
  })

  it("importManifest still adds a repo outside every scan root to manualRepos", () => {
    const present = makeRepo()
    const manifest: Manifest = {
      version: 1,
      exportedAt: "",
      repos: [{ name: "present", path: present, remote: null, group: "", tags: [] }],
    }
    const { manualRepos, summary } = importManifest(manifest, [], [join(dirname(present), "not-a-root")])
    expect(summary).toMatchObject({ added: 1, alreadyTracked: 0 })
    expect(manualRepos).toEqual([present])
  })
})

it("strips HTTP credentials in exported remotes while keeping the repository address", () => {
  const source = repo({ remotes: [{ name: "origin", url: "https://user:fixture-only@example.invalid/org/repo.git" }] })
  expect(buildManifest([source], "").repos[0].remote).toBe("https://example.invalid/org/repo.git")
})
