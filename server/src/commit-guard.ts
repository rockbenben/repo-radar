import { constants } from "node:fs"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { GitError, runGit } from "./git"

const hooks = ["pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg", "post-commit", "post-index-change", "reference-transaction"]
const header = `#!/bin/sh
unset GIT_CONFIG_PARAMETERS
`

// Git runs this after hooks can rewrite the index, before updating HEAD.
// Replay the original input for repositories with their own transaction hook.
const guard = `if test "$1" = prepared; then
  cat > "$RR_REFS" || exit 1
  while read -r old new ref; do
    case "$ref" in
      HEAD|refs/heads/*)
        tree=$(git rev-parse --verify "$new^{tree}") || exit 1
        if test "$tree" != "$RR_TREE" || ! git --no-optional-locks diff-index --cached --quiet --no-ext-diff --ignore-submodules=none "$RR_TREE" --; then
          echo "repo-radar: index.stale" >&2
          exit 1
        fi
        if test "$ref" = "$RR_BRANCH"; then
          echo "$new" >> "$RR_OID" || exit 1
        fi ;;
    esac
  done < "$RR_REFS"
  exec < "$RR_REFS"
fi
`

export async function commitSnapshot(
  path: string, message: string, tree: string, env: Record<string, string>, timeout: number,
  mode: "commit" | "autoMerge" | "finishMerge", captureBranch?: string,
) {
  const { stdout } = await runGit(path, ["rev-parse", "--git-path", "hooks"])
  const original = resolve(path, stdout.replace(/\r?\n$/, ""))
  const active = await Promise.all(hooks.map(async name => {
    try {
      await access(join(original, name), constants.X_OK)
      return name
    } catch (err) {
      if (["ENOENT", "EACCES", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return null
      throw err
    }
  }))
  const args = ["commit", "-m", message]
  if (!captureBranch && mode === "commit" && !active.some(name => name && name !== "pre-merge-commit")) {
    await runGit(path, args, timeout, env)
    return null
  }
  const dir = dirname(env.GIT_INDEX_FILE)
  const proxy = join(dir, "hooks")
  const receipt = join(dir, "commit-oid")
  await mkdir(proxy)
  for (const name of hooks) {
    const check = name === "reference-transaction" ? guard : ""
    const originalName = mode === "autoMerge" && name === "pre-commit" && active.includes("pre-merge-commit") ? "pre-merge-commit" : name
    const forward = active.includes(originalName) ? `exec "$RR_HOOKS/${originalName}" "$@"\n` : "exit 0\n"
    if (check || active.includes(originalName)) await writeFile(join(proxy, name), header + check + forward, { mode: 0o755 })
  }
  try {
    await runGit(path, ["-c", `core.hooksPath=${proxy}`, ...args], timeout, {
      ...env, RR_BRANCH: captureBranch ? `refs/heads/${captureBranch}` : "", RR_OID: receipt,
      RR_HOOKS: original, RR_TREE: tree, RR_REFS: join(dir, "refs"),
    })
  } catch (err) {
    if (err instanceof GitError && err.stderr.includes("repo-radar: index.stale")) throw new Error("index.stale")
    throw err
  }
  if (!captureBranch) return null
  const oid = (await readFile(receipt, "utf8").catch(() => "")).trim()
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) ? oid : null
}
