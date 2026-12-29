import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { commitSnapshot } from "./commit-guard"
import { mergeTreeDiff, readAutoPullStatus, readWorktree, runGit, splitLines } from "./git"
import { previewEnvironment, withSnapshot } from "./index-actions"

const blocked = { ok: false, message: "merge.blocked" }
const failed = { ok: false, message: "merge.failed" }
const stale = { ok: false, message: "merge.stale" }
const mergeEnv = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" }

async function resolveMerge(path: string, body: Record<string, unknown>) {
  const { source, target, head } = body ?? {}
  if (typeof source !== "string" || typeof target !== "string" || typeof head !== "string" || source === target) return
  const { gitDir, commonDir } = await readWorktree(path)
  const refs = await runGit(path, ["for-each-ref", "--format=%(refname)%09%(objectname)", "refs/heads/"])
  const tip = splitLines(refs).map(line => line.split("\t")).find(([ref]) => ref === `refs/heads/${source}`)?.[1]
  if (!tip) return
  const status = await readAutoPullStatus(path, gitDir)
  if (!status || status.branch !== target || status.oid !== head || Object.values(status.dirty).some(Boolean)) return
  return { gitDir, commonDir, source, target, head, tip }
}

type MergeTarget = NonNullable<Awaited<ReturnType<typeof resolveMerge>>>
type Preview = { tip: string; tree?: string; diff?: string }

async function computePreview(path: string, { commonDir, head, tip }: MergeTarget, includeDiff: boolean): Promise<Preview> {
  const dir = await mkdtemp(join(tmpdir(), "rr-merge-"))
  try {
    const env = { ...mergeEnv, ...await previewEnvironment(dir, commonDir) }
    const base = (await runGit(path, ["merge-base", head, tip], undefined, env)).stdout.trim()
    if (base === head || base === tip) return { tip }
    const result = await runGit(path, ["merge-tree", "--write-tree", "--no-messages", head, tip], 120_000, env)
    const tree = result.stdout.trim()
    if (!/^[a-f0-9]+$/.test(tree) || tree.length !== head.length) return { tip }
    return { tip, tree, diff: includeDiff ? await mergeTreeDiff(path, head, tree, env) : undefined }
  } catch {
    return { tip }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function previewMerge(path: string, body: Record<string, unknown>) {
  const target = await resolveMerge(path, body)
  return target && computePreview(path, target, true)
}

export async function mergeBranch(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  try {
    const selected = await resolveMerge(path, body)
    if (!selected) return body?.tree !== undefined ? stale : blocked
    const { gitDir, head, tip, source, target } = selected
    if (body.tip !== undefined && body.tip !== tip) return stale
    if (body.tree !== undefined && (body.tip !== tip || body.tree !== (await computePreview(path, selected, false)).tree)) return stale

    try {
      await runGit(path, [
        "-c", "submodule.recurse=false", "merge", "--ff", "--no-commit", "--no-edit",
        "--no-autostash", "--no-overwrite-ignore", "--no-squash", "--", tip,
      ], 120_000, mergeEnv)
    } catch {
      if ((await runGit(path, ["ls-files", "--unmerged"])).stdout) return { ok: false, message: "merge.conflict" }
      return failed
    }

    const marker = join(gitDir, "MERGE_HEAD")
    if (existsSync(marker)) {
      if (!body.tree) return { ok: true, message: "merge.pending" }
      try {
        await withSnapshot(path, "commit", "staged", async (state, env, tree) => {
          if (!tree || tree !== body.tree || state.head !== head || state.branch !== target ||
              (await readFile(marker, "utf8")).trim() !== tip) throw new Error("merge.changed")
          await commitSnapshot(path, `Merge branch '${source}' into ${target}`, tree, { ...env, ...mergeEnv }, 120_000, "autoMerge")
        })
        return { ok: true, message: "merge.committed" }
      } catch {
        return { ok: false, message: "merge.changed" }
      }
    }
    const current = (await runGit(path, ["rev-parse", "HEAD"])).stdout.trim()
    if (current === head) return { ok: true, message: "merge.current" }
    return current === tip ? { ok: true, message: "merge.fastForward" } : failed
  } catch {
    return failed
  }
}
