import { existsSync } from "node:fs"
import { join } from "node:path"
import { readAutoPullStatus, readWorktree, runGit, splitLines } from "./git"

const blocked = { ok: false, message: "merge.blocked" }
const failed = { ok: false, message: "merge.failed" }

export async function mergeBranch(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const { source, target, head } = body ?? {}
  if (typeof source !== "string" || typeof target !== "string" || typeof head !== "string" || source === target) return blocked

  try {
    const { gitDir } = await readWorktree(path)
    const refs = await runGit(path, ["for-each-ref", "--format=%(refname)%09%(objectname)", "refs/heads/"])
    const sourceRef = `refs/heads/${source}`
    const tip = splitLines(refs).map(line => line.split("\t")).find(([ref]) => ref === sourceRef)?.[1]
    if (!tip) return blocked

    const status = await readAutoPullStatus(path, gitDir)
    if (!status || status.branch !== target || status.oid !== head || Object.values(status.dirty).some(Boolean)) return blocked

    try {
      await runGit(path, [
        "-c", "submodule.recurse=false", "merge", "--ff", "--no-commit", "--no-edit",
        "--no-autostash", "--no-overwrite-ignore", "--no-squash", "--", tip,
      ], 120_000, { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" })
    } catch {
      if ((await runGit(path, ["ls-files", "--unmerged"])).stdout) return { ok: false, message: "merge.conflict" }
      return failed
    }

    if (existsSync(join(gitDir, "MERGE_HEAD"))) return { ok: true, message: "merge.pending" }
    const current = (await runGit(path, ["rev-parse", "HEAD"])).stdout.trim()
    if (current === head) return { ok: true, message: "merge.current" }
    return current === tip ? { ok: true, message: "merge.fastForward" } : failed
  } catch {
    return failed
  }
}
