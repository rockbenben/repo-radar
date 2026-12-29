import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { commitRepo, getRepoDiff } from "../src/git"
import { readIndex } from "../src/index-actions"
import { cleanupFixtures, git, makeRepoWithUpstream } from "./fixtures"

afterEach(cleanupFixtures)

function setup() {
  const path = makeRepoWithUpstream()
  const bare = git(path, "remote", "get-url", "origin").trim()
  const remote = () => git(bare, "rev-parse", "main").trim()
  const initial = remote()
  const dir = join(path, ".git", "test hooks")
  mkdirSync(dir)
  git(path, "config", "core.hooksPath", ".git/test hooks")
  const hook = (name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/sh\nset -e\n${body}\n`, { mode: 0o755 })
  writeFileSync(join(path, "a.txt"), "reviewed")
  git(path, "add", "a.txt")
  writeFileSync(join(path, "a.txt"), "later")
  const submit = async (scope: "all" | "staged" = "staged") => {
    const { branch, head } = await readIndex(path)
    const { revision } = await getRepoDiff(path, scope === "staged")
    return commitRepo(path, "reviewed", true, { branch, head, revision, scope })
  }
  return { path, bare, remote, initial, hook, submit }
}

const advance = 'next=$(git commit-tree HEAD^{tree} -p HEAD -m unexpected)\ngit update-ref HEAD "$next"'

it.each([advance, "git branch other HEAD\ngit symbolic-ref HEAD refs/heads/other"])("stops if post-commit moves the branch or switches it (%s)", async body => {
  const { path, initial, remote, hook, submit } = setup()
  git(path, "config", "push.default", "current")
  hook("post-commit", body)
  expect(await submit()).toMatchObject({ ok: true, code: "pushFailed", detail: "push.changed" })
  expect(remote()).toBe(initial)
  expect(git(path, "ls-remote", "origin", "refs/heads/other")).toBe("")
})

it.each(["all", "staged"] as const)("pushes only the reviewed %s commit even when pre-push advances HEAD", async scope => {
  const { path, bare, remote, hook, submit } = setup()
  git(path, "tag", "-a", "local-only", "-m", "local")
  git(path, "config", "push.followTags", "true")
  hook("pre-push", 'read src oid dst old\nprintf "%s" "$src" > .git/pushed-source\n' + advance)
  expect(await submit(scope)).toMatchObject({ code: "committedPushed" })
  expect(remote()).toBe(git(path, "rev-parse", "HEAD^").trim())
  expect(git(bare, "show", "main:a.txt")).toBe(scope === "all" ? "later" : "reviewed")
  expect(git(bare, "tag")).toBe("")
  expect(readFileSync(join(path, ".git/pushed-source"), "utf8")).toBe(remote())
})

it("keeps the local commit when post-commit changes the upstream", async () => {
  const { path, remote, initial, hook, submit } = setup()
  git(path, "config", "push.default", "upstream")
  hook("post-commit", "git config branch.main.merge refs/heads/other")
  expect(await submit()).toMatchObject({ ok: true, code: "pushFailed", detail: "push.changed" })
  expect(remote()).toBe(initial)
  expect(git(path, "ls-remote", "origin", "refs/heads/other")).toBe("")
  expect(git(path, "show", "HEAD:a.txt")).toBe("reviewed")
})

it.each(["upstream", "refspec"])("pins a differently named %s branch", async mode => {
  const { path, bare, initial, remote, submit } = setup()
  git(path, "config", "push.default", "upstream")
  if (mode === "upstream") git(path, "config", "branch.main.merge", "refs/heads/review")
  else git(path, "config", "remote.origin.push", "refs/heads/main:refs/heads/review")
  expect(await submit()).toMatchObject({ code: "committedPushed" })
  expect(remote()).toBe(initial)
  expect(git(bare, "rev-parse", "review")).toBe(git(path, "rev-parse", "HEAD"))
})

it("does not publish a matching set of branches", async () => {
  const { path, initial, remote, submit } = setup()
  git(path, "config", "push.default", "matching")
  expect(await submit()).toMatchObject({ ok: true, code: "pushFailed", detail: "push.unsafe" })
  expect(remote()).toBe(initial)
  expect(git(path, "show", "HEAD:a.txt")).toBe("reviewed")
})

it("stops when the push URL changes even if the remote name is unchanged", async () => {
  const { path, initial, remote, hook, submit } = setup()
  const other = join(path, ".git", "different.git")
  git(path, "init", "--bare", "-b", "main", other)
  hook("post-commit", "git remote set-url --push origin .git/different.git")
  expect(await submit()).toMatchObject({ ok: true, code: "pushFailed", detail: "push.changed" })
  expect(remote()).toBe(initial)
  expect(git(other, "branch", "--list")).toBe("")
})

it("pins the two-parent commit when finishing a merge", async () => {
  const path = makeRepoWithUpstream()
  const bare = git(path, "remote", "get-url", "origin").trim()
  git(path, "switch", "-qc", "topic")
  writeFileSync(join(path, "topic.txt"), "topic")
  git(path, "add", "topic.txt")
  git(path, "commit", "-qm", "topic")
  git(path, "switch", "-q", "main")
  git(path, "merge", "--no-ff", "--no-commit", "topic")
  const tree = git(path, "write-tree")
  const { head, branch } = await readIndex(path)
  const { revision } = await getRepoDiff(path, true)
  const result = await commitRepo(path, "merge", true, { scope: "staged", head, branch, revision })
  expect(result.code).toBe("committedPushed")
  expect(git(bare, "rev-parse", "main")).toBe(git(path, "rev-parse", "HEAD"))
  expect(git(bare, "rev-parse", "main^{tree}")).toBe(tree)
  expect(git(bare, "show", "-s", "--format=%P").trim().split(" ")).toHaveLength(2)
})

it("does not update local branches when fetch refspec targets refs/heads during push", async () => {
  const { path, remote, submit } = setup()
  git(path, "config", "--replace-all", "remote.origin.fetch", "+refs/heads/*:refs/heads/hijacked/*")
  expect(await submit()).toMatchObject({ code: "committedPushed" })
  expect(remote()).toBe(git(path, "rev-parse", "HEAD").trim())
  expect(git(path, "branch", "--list", "hijacked/*")).toBe("")
})

it.each(["url", "mapping", "concurrent update"])("protects the tracking branch during push after a pre-push %s change", async change => {
  const { path, initial, remote, hook, submit } = setup()
  if (change === "url") hook("pre-push", 'git remote set-url origin "$(git remote get-url origin)/."')
  if (change === "mapping") hook("pre-push", 'git config --replace-all remote.origin.fetch "+refs/heads/*:refs/remotes/wrong/*"')
  if (change === "concurrent update") {
    hook("pre-push", 'other=$(git commit-tree HEAD^{tree} -p HEAD -m concurrent)\ngit update-ref refs/remotes/origin/main "$other"\nprintf "%s" "$other" > .git/concurrent-tip')
  }
  expect(await submit()).toMatchObject({ code: "committedPushed" })
  expect(remote()).toBe(git(path, "rev-parse", "HEAD").trim())
  if (change === "concurrent update") {
    const concurrent = readFileSync(join(path, ".git/concurrent-tip"), "utf8").trim()
    expect(git(path, "rev-parse", "origin/main").trim()).toBe(concurrent)
  } else {
    expect(git(path, "rev-parse", "origin/main").trim()).toBe(initial)
    expect(git(path, "branch", "-r", "--list", "wrong/*")).toBe("")
  }
})

it("pushes to an explicit pushurl instead of the fetch url and updates the tracking ref", async () => {
  const { path, initial, remote, hook, submit } = setup()
  hook("pre-push", 'printf "%s\n%s" "$1" "$2" > .git/push-hook-target')
  const mirror = join(path, ".git", "push-target.git")
  git(path, "init", "--bare", "-b", "main", mirror)
  git(path, "remote", "set-url", "--push", "origin", mirror)
  expect(await submit()).toMatchObject({ code: "committedPushed" })
  expect(remote()).toBe(initial)
  expect(git(mirror, "rev-parse", "main").trim()).toBe(git(path, "rev-parse", "HEAD").trim())
  expect(git(path, "rev-parse", "origin/main").trim()).toBe(git(path, "rev-parse", "HEAD").trim())
  const [hookRemote, hookUrl] = readFileSync(join(path, ".git/push-hook-target"), "utf8").split("\n")
  expect(hookRemote).toBe("origin")
  expect(hookUrl.replace(/\\/g, "/")).toBe(mirror.replace(/\\/g, "/"))
})

it("honors a destination-specific pre-push hook", async () => {
  const { path, initial, remote, hook, submit } = setup()
  hook("pre-push", 'printf "%s\n%s" "$1" "$2" > .git/push-hook-target\nif test "$1" = origin; then echo "origin blocked by hook" >&2; exit 1; fi')
  expect(await submit()).toMatchObject({ code: "pushFailed" })
  expect(remote()).toBe(initial)
  expect(git(path, "show", "HEAD:a.txt")).toBe("reviewed")
  expect(readFileSync(join(path, ".git/push-hook-target"), "utf8").split("\n")[0]).toBe("origin")
})
