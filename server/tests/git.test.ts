import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { fastForwardUpstream, fetchRemoteUpstream, getRepoStatus, GitError, previewPull, repoId, runGit } from "../src/git"
import { cleanupFixtures, git, makeBehindRepo, makeRepo } from "./fixtures"

afterAll(cleanupFixtures)

it("fast-forwards after rebase state is cleared even with a leftover REBASE_HEAD and ignored file", async () => {
  const repo = makeBehindRepo()
  const gitDir = join(repo, ".git")
  const scanned = await getRepoStatus(repo)
  const upstream = "refs/remotes/origin/main"
  const review = await previewPull(repo, scanned.id)
  if ("error" in review) throw new Error(review.error)
  const pull = () => fastForwardUpstream(repo, gitDir, scanned, upstream, review, () => true)
  git(repo, "update-ref", "REBASE_HEAD", "HEAD")
  writeFileSync(join(gitDir, "info", "exclude"), "local.env\n")
  writeFileSync(join(repo, "local.env"), "local work")
  for (const name of ["rebase-merge", "rebase-apply"]) {
    const dir = join(gitDir, name)
    mkdirSync(dir)
    expect(await pull()).toBe(false)
    rmdirSync(dir)
  }
  expect(await pull()).toBe(true)
  expect(git(repo, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", upstream))
  expect(readFileSync(join(repo, "local.env"), "utf8")).toBe("local work")
  expect(await pull()).toBe(false)
})

it.each(["remote tip", "local tip", "branch", "tracking ref", "disabled", "late ref move"])(
  "guards the scheduled fast-forward against a changed %s", async change => {
    const repo = makeBehindRepo()
    git(repo, "switch", "-qc", "next", "origin/main")
    git(repo, "commit", "--allow-empty", "-m", "same tree, newer commit")
    git(repo, "switch", "-q", "main")
    if (change === "local tip") git(repo, "push", "origin", "next:main")
    const scanned = await getRepoStatus(repo)
    const review = await previewPull(repo, scanned.id)
    if ("error" in review) throw new Error(review.error)
    if (change === "remote tip") git(repo, "push", "origin", "next:main")
    if (change === "local tip") git(repo, "reset", "--hard", "next~1")
    if (change === "branch") {
      git(repo, "switch", "-qc", "other")
      git(repo, "branch", "--set-upstream-to=origin/main")
    }
    const before = git(repo, "rev-parse", "HEAD").trim()
    const tracking = await fetchRemoteUpstream(repo, "main", review)
    if (change === "local tip" || change === "branch") {
      expect(tracking).toBeNull()
      expect(git(repo, "rev-parse", "HEAD").trim()).toBe(before)
      return
    }
    if (!tracking) throw new Error("missing tracking ref")
    if (change === "tracking ref") git(repo, "update-ref", tracking, "next")
    const moved = await fastForwardUpstream(repo, join(repo, ".git"), scanned, tracking, review, () => {
      if (change === "late ref move") git(repo, "update-ref", tracking, "next")
      return change !== "disabled"
    })
    expect(moved).toBe(change === "late ref move")
    const expected = change === "late ref move" ? review.head : before
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(expected)
  },
)

describe("runGit", () => {
  it("resolves stdout on success", async () => {
    const repo = makeRepo()
    const { stdout } = await runGit(repo, ["rev-parse", "--is-inside-work-tree"])
    expect(stdout.trim()).toBe("true")
  })

  it("rejects GitError with stderr on non-zero exit", async () => {
    const repo = makeRepo()
    await expect(runGit(repo, ["checkout", "no-such-branch"])).rejects.toThrowError(GitError)
    await expect(runGit(repo, ["checkout", "no-such-branch"])).rejects.toMatchObject({
      stderr: expect.stringContaining("no-such-branch"),
    })
  })

  it("rejects on timeout", async () => {
    const repo = makeRepo()
    // 用一个必然超过 1ms 的命令验证超时路径
    await expect(runGit(repo, ["status"], 1)).rejects.toThrowError(/timed out/)
  })
})

describe("repoId", () => {
  it("is stable and separator/case insensitive", () => {
    expect(repoId("D:\\A\\b")).toBe(repoId("d:/a/B"))
    expect(repoId("D:\\A\\b")).toMatch(/^[0-9a-f]{12}$/)
    expect(repoId("D:\\A\\b")).not.toBe(repoId("D:\\A\\c"))
  })
})

// cwd 超过 Windows MAX_PATH(260) 时 spawn 是在**管道已建立之后**才失败的，stdout/stderr 各 emit
// 一次 `read ENOTCONN`。无人监听的流 'error' 会被 Node 升级成进程级 uncaughtException，而
// desktop/src/main.ts 的兜底会据此弹「repo-radar 遇到问题」并 app.exit(1)。这条路径在启动扫描里
// 必经——扫描根下只要有一个超长路径的仓库，应用每次启动都在同一处死掉，对话框里只有
// `read ENOTCONN`，面板起不来也没法移除它。实测阈值精确为 260：259 干净，260 起必现两条。
// 只在 win32 上跑：POSIX 的 PATH_MAX 是 4096 且 spawn 的失败时机不同，那边造不出这个形状
it.runIf(process.platform === "win32")("cwd 超长时 spawn 失败不会升级成进程级未捕获异常", async () => {
  const uncaught: string[] = []
  const onUncaught = (e: Error) => uncaught.push(String(e.message))
  process.on("uncaughtException", onUncaught)
  try {
    await expect(runGit("D:\\" + "x".repeat(300), ["--version"])).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 250)) // 管道的 error 是异步 emit 的，等它到
    expect(uncaught).toEqual([])
  } finally {
    process.off("uncaughtException", onUncaught)
  }
})
