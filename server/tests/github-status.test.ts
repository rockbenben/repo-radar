import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getGithubStatus } from "../src/github"

const gh = vi.hoisted(() => vi.fn<(args: string[]) => string | Error>())
vi.mock("node:child_process", () => ({
  spawn: (_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
    const output = args[0] === "--version" ? "gh" : gh(args)
    queueMicrotask(() => {
      if (output instanceof Error) child.stderr.emit("data", Buffer.from(output.message))
      else child.stdout.emit("data", Buffer.from(output))
      child.emit("close", output instanceof Error ? 1 : 0)
    })
    return child
  },
}))

const issue = { number: 1, title: "修复加载状态", url: "https://github.com/a/b/issues/1" }
const pr = { ...issue, url: "https://github.com/a/b/pull/1", isDraft: true }
const run = { status: "completed", conclusion: "failure", workflowName: "Test", headBranch: "main" }

afterEach(() => {
  gh.mockReset()
  vi.restoreAllMocks()
})

describe("getGithubStatus", () => {
  it("queries the selected repository and shows newest open items first", async () => {
    const newer = { ...issue, number: 2, url: "https://github.com/a/b/issues/2", createdAt: "2026-10-01" }
    gh.mockImplementation(([kind]) => JSON.stringify(kind === "issue" ? [issue, newer] : kind === "pr" ? [pr] : [run]))
    const status = await getGithubStatus(".", "a/b")
    expect(status).toMatchObject({ ok: true, prs: [pr], issues: [newer, issue], issuesTruncated: false, run })
    for (const [args] of gh.mock.calls) {
      expect(args[args.indexOf("--repo") + 1]).toBe("a/b")
      if (args[0] !== "run") expect(args[args.indexOf("--state") + 1]).toBe("open")
    }
  })

  it("marks capped issue counts and keeps them when PR and CI queries fail", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    gh.mockImplementation(([kind]) => kind === "issue" ? JSON.stringify(Array(100).fill(issue)) :
      kind === "pr" ? new Error("offline") : "invalid")
    const status = await getGithubStatus(".", "a/b")
    expect(status.issues).toHaveLength(100)
    expect(status).toMatchObject({ ok: true, issuesTruncated: true, prsError: "ghQueryFailed", runError: "ghQueryFailed" })
  })

  it("distinguishes an invalid issue link from empty PR and CI results", async () => {
    gh.mockImplementation(([kind]) => kind === "issue" ? JSON.stringify([{ ...issue, url: "file:///local" }]) : "[]")
    const status = await getGithubStatus(".", "a/b")
    expect(status).toMatchObject({ ok: true, issuesError: "ghQueryFailed", prs: [], run: null })
    expect(status.prsError).toBeUndefined()
    expect(status.runError).toBeUndefined()
  })

  it("returns the login error when no query succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    gh.mockReturnValue(new Error("Run gh auth login"))
    expect(await getGithubStatus(".", "a/b")).toMatchObject({ ok: false, error: "ghNotLoggedIn" })
  })
})
