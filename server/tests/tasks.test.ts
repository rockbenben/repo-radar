import { setImmediate } from "node:timers/promises"
import { afterAll, describe, expect, it } from "vitest"
import { previewPush } from "../src/commit-push"
import { previewFetch } from "../src/fetch"
import { withRepoTarget } from "../src/repo-target"
import { getRepoStatus, previewPull } from "../src/git"
import { drainRepoLocks } from "../src/queue"
import { startBatch, startExec, type BatchDeps } from "../src/tasks"
import type { BatchProgress, RepoStatus } from "../src/types"
import { cleanupFixtures, git, makeBehindRepo, makeRepo, makeRepoWithUpstream } from "./fixtures"

afterAll(cleanupFixtures)

async function fetchRevisions(repos: RepoStatus[]) {
  const revisions = new Map<string, string>()
  for (const repo of repos) {
    const preview = await withRepoTarget(repo, path => previewFetch(path, repo.id))
    if ("error" in preview) throw new Error(preview.error)
    revisions.set(repo.id, preview.revision)
  }
  return revisions
}

async function runBatchToEnd(action: "fetch" | "pull" | "push", repos: RepoStatus[], extraIds: string[] = [], revisions?: Map<string, string>) {
  const map = new Map(repos.map((r) => [r.id, r]))
  const events: BatchProgress[] = []
  let finish: () => void
  const done = new Promise<void>((r) => { finish = r })
  const deps: BatchDeps = {
    getRepo: (id) => map.get(id),
    refreshOne: async (id) => map.get(id),
    broadcast: (type, payload) => {
      if (type !== "batch:progress") return
      const p = payload as BatchProgress
      events.push(p)
      if (p.finished) finish()
    },
  }
  const taskId = startBatch(action, [...map.keys(), ...extraIds], deps, "batch", revisions)
  await done
  return { taskId, events }
}

describe("startBatch", () => {
  it("processes repos, reports progress and finishes", async () => {
    const repos = await Promise.all([makeRepoWithUpstream(), makeRepoWithUpstream()].map((path) => getRepoStatus(path)))
    const { taskId, events } = await runBatchToEnd("fetch", repos, [], await fetchRevisions(repos))
    expect(taskId).toMatch(/^batch-/)
    const last = events[events.length - 1]
    expect(last.finished).toBe(true)
    expect(last.done).toBe(2)
    expect(last.results.every((r) => r.ok)).toBe(true)
  })

  it("skips a queued fetch when the refspec changes and updates the other repository", async () => {
    const repos = await Promise.all([makeBehindRepo(), makeBehindRepo()].map(path => {
      git(path, "update-ref", "refs/remotes/origin/main", "HEAD")
      return getRepoStatus(path)
    }))
    const [changed, unchanged] = repos
    const before = git(changed.path, "show-ref")
    const bare = git(unchanged.path, "remote", "get-url", "origin").trim()
    const tip = git(bare, "rev-parse", "main")
    const revisions = await fetchRevisions(repos)
    let task!: ReturnType<typeof runBatchToEnd>
    await withRepoTarget(changed, async path => {
      task = runBatchToEnd("fetch", repos, [], revisions)
      await setImmediate()
      git(path, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/unreviewed")
    })
    const { events } = await task
    expect(events.at(-1)?.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ repoId: changed.id, ok: false, message: "fetchChanged" }),
      expect.objectContaining({ repoId: unchanged.id, ok: true }),
    ]))
    expect(git(changed.path, "show-ref")).toBe(before)
    expect(git(unchanged.path, "rev-parse", "origin/main")).toBe(tip)
  })

  // 退出排空必须等到整批结束。批量在「跑完一个仓库的 git、放锁、还没取下一把锁」之间有一段
  // 空窗（refreshOne 那几百毫秒），逐次 withRepoLock 的计数会在这里归零——drainRepoLocks
  // 当场答「已排空」，退出流程一步不停地走完，而批量随即又给下一个仓库起 git，被硬切在中途
  // 就留下 index.lock，且连「强制退出」那行日志都不会打。这里就在那段空窗里问它一次。
  it("keeps the exit drain waiting until the whole batch ends", async () => {
    const repo = await getRepoStatus(makeRepoWithUpstream())
    const map = new Map([[repo.id, repo]])
    let finish!: () => void
    const done = new Promise<void>((r) => { finish = r })
    let batchFinished = false
    let sampled = false
    let verdict: { drained: boolean; finishedWhenDrainReturned: boolean } | null = null
    const deps: BatchDeps = {
      getRepo: (id) => map.get(id),
      refreshOne: async (id) => {
        // 此刻锁已放掉、下一把还没取——退出排空在这一刻会怎么答？（不 await，否则把批量堵死）
        if (!sampled) {
          sampled = true
          void drainRepoLocks(5000).then((drained) => {
            verdict = { drained, finishedWhenDrainReturned: batchFinished }
          })
        }
        await new Promise((r) => setTimeout(r, 50))
        return map.get(id)
      },
      broadcast: (type, payload) => {
        if (type !== "batch:progress") return
        const p = payload as BatchProgress
        if (p.finished) { batchFinished = true; finish() }
      },
    }
    startBatch("fetch", [repo.id], deps, "batch", await fetchRevisions([repo]))
    await done
    await new Promise((r) => setTimeout(r, 20)) // 让 drain 的续体跑完
    expect(verdict).toEqual({ drained: true, finishedWhenDrainReturned: true })
  })

  it("keeps going when one repo fails and reports it", async () => {
    const good = await getRepoStatus(makeRepoWithUpstream())
    const bad = await getRepoStatus(makeRepo()) // 无 remote，push 必败
    const preview = await withRepoTarget(good, path => previewPush(path, good.id))
    if ("error" in preview) throw new Error(preview.error)
    const { events } = await runBatchToEnd("push", [good, bad], [], new Map([[good.id, preview.revision]]))
    const last = events[events.length - 1]
    expect(last.finished).toBe(true)
    expect(last.results.filter((r) => r.ok)).toHaveLength(1)
    expect(last.results.filter((r) => !r.ok)).toHaveLength(1)
  })

  it("reports unknown repo ids as failed results", async () => {
    const { events } = await runBatchToEnd("fetch", [], ["ghost"])
    const last = events[events.length - 1]
    expect(last.results[0]).toMatchObject({ repoId: "ghost", ok: false })
  })

  it("still finishes when refreshOne throws", async () => {
    const repo = await getRepoStatus(makeRepoWithUpstream())
    const events: BatchProgress[] = []
    let finish!: () => void
    const done = new Promise<void>((r) => { finish = r })
    const deps: BatchDeps = {
      getRepo: () => repo,
      refreshOne: async () => { throw new Error("boom") },
      broadcast: (type, payload) => {
        if (type !== "batch:progress") return
        const p = payload as BatchProgress
        events.push(p)
        if (p.finished) finish()
      },
    }
    startBatch("fetch", [repo.id], deps, "batch", await fetchRevisions([repo]))
    await done
    const last = events[events.length - 1]
    expect(last.finished).toBe(true)
    expect(last.results).toHaveLength(1)
  })
})

/**
 * startExec 里的 refreshOne 原先落在 try **之外**（同一句在 startBatch 里是在 try 内的）。
 * 它一抛，这个 worker 就 reject，而 mapLimit 内部是 `Promise.all(workers)`——一个 worker
 * reject 会让它立刻整体 reject，收尾的 `.then(_, () => progress(null, true))` 于是在**其余
 * worker 还在跑**的时候就广播 finished:true：前端当场收摊，后面跑完的那些仓库的输出再也不
 * 显示，而命令其实还在一个个执行（批量执行正是最需要看全每仓库输出的功能）。
 * refreshOne 会抛不是假想：loadConfig 现在对非 ENOENT 的读失败原样抛出（见 config.ts）。
 */
describe("startExec 的收尾", () => {
  it("某个仓库的 refreshOne 抛出时，finished 仍然是最后一个事件（不抢在其余仓库前面收摊）", async () => {
    const [fast, slow] = await Promise.all([getRepoStatus(makeRepo()), getRepoStatus(makeRepo())])
    const events: BatchProgress[] = []
    let signalFailure!: () => void
    const fastRefresh = new Promise<void>((resolve) => { signalFailure = resolve })
    let finish!: () => void
    const done = new Promise<void>((resolve) => { finish = resolve })
    let slowUpdated = false
    const deps: BatchDeps = {
      getRepo: (id) => (id === fast.id ? fast : slow),
      refreshOne: async (id) => {
        if (id === fast.id) {
          signalFailure()
          throw new Error("config.json 读不出来")
        }
        await fastRefresh
        await setImmediate() // 让失败分支的 Promise 回调先完成
        return slow
      },
      broadcast: (type, payload) => {
        if (type === "repo:updated") slowUpdated = true
        if (type !== "batch:progress") return
        const p = payload as BatchProgress
        events.push(p)
        if (p.finished) finish()
      },
    }

    startExec("git --version", [fast.id, slow.id], deps, false)
    await done
    expect(slowUpdated).toBe(true)

    const finishedAt = events.findIndex((e) => e.finished)
    expect(finishedAt).toBe(events.length - 1) // 提前收摊的话，后面还跟着那个慢仓库的进度事件
    expect(events[finishedAt].results).toHaveLength(2) // 两个仓库的输出都在最终结果里
  })
})

it("rechecks each approved commit under its repository lock and pushes only the unchanged selection", async () => {
  const repos = await Promise.all([makeRepoWithUpstream(), makeRepoWithUpstream()].map(path => getRepoStatus(path)))
  const revisions = new Map<string, string>()
  for (const repo of repos) {
    const preview = await withRepoTarget(repo, path => previewPush(path, repo.id))
    if ("error" in preview) throw new Error(preview.error)
    revisions.set(repo.id, preview.revision)
  }
  const [changed, unchanged] = repos
  const remote = (repo: RepoStatus) => git(git(repo.path, "remote", "get-url", "origin").trim(), "rev-parse", "main")
  const before = remote(changed)
  let task!: ReturnType<typeof runBatchToEnd>
  await withRepoTarget(changed, async path => {
    task = runBatchToEnd("push", repos, [], revisions)
    await setImmediate()
    git(path, "commit", "--allow-empty", "-m", "after confirmation")
  })
  const { events } = await task
  const last = events[events.length - 1]
  expect(last.results).toEqual(expect.arrayContaining([
    expect.objectContaining({ repoId: changed.id, ok: false, message: "pushChanged" }),
    expect.objectContaining({ repoId: unchanged.id, ok: true }),
  ]))
  expect(remote(changed)).toBe(before)
  expect(remote(unchanged)).toBe(git(unchanged.path, "rev-parse", "HEAD"))
})

it.each(["branch", "fetch mapping"])("skips a queued pull after a %s change while the other repo fast-forwards", async change => {
  const repos = await Promise.all([makeBehindRepo(), makeBehindRepo()].map(path => {
    git(path, "update-ref", "refs/remotes/origin/main", "HEAD")
    return getRepoStatus(path)
  }))
  const revisions = new Map<string, string>()
  for (const repo of repos) {
    const preview = await withRepoTarget(repo, path => previewPull(path, repo.id))
    if ("error" in preview) throw new Error(preview.error)
    revisions.set(repo.id, preview.revision)
  }
  const [changed, unchanged] = repos
  const before = git(changed.path, "rev-parse", "HEAD")
  const expected = git(git(unchanged.path, "remote", "get-url", "origin").trim(), "rev-parse", "main")
  let task!: ReturnType<typeof runBatchToEnd>
  await withRepoTarget(changed, async path => {
    task = runBatchToEnd("pull", repos, [], revisions)
    await setImmediate()
    if (change === "branch") {
      git(path, "switch", "-qc", "other")
      git(path, "branch", "--set-upstream-to=origin/main")
    } else {
      git(path, "config", "--add", "remote.origin.fetch", "+refs/heads/release:refs/remotes/origin/extra")
    }
  })
  const { events } = await task
  expect(git(changed.path, "rev-parse", "origin/main")).toBe(before)
  expect(git(unchanged.path, "rev-parse", "origin/main")).toBe(expected)
  expect(events.at(-1)?.results).toEqual(expect.arrayContaining([
    expect.objectContaining({ repoId: changed.id, ok: false, message: "pullChanged" }),
    expect.objectContaining({ repoId: unchanged.id, ok: true }),
  ]))
  expect(git(changed.path, "rev-parse", "HEAD")).toBe(before)
  expect(git(unchanged.path, "rev-parse", "HEAD")).toBe(expected)
})
