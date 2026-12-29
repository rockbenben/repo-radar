import { App as AntdApp, AutoComplete, Button, Checkbox, Input, Modal, Segmented, Select, Tag } from "antd"
import { useEffect, useRef, useState } from "react"
import { githubRemoteUrl, githubSlug } from "../../../shared/src/github"
import { useT } from "../i18n"
import { errText } from "../lib/errText"
import { repoSeverity, severityClass } from "../lib/filter"
import { healthMessage } from "../lib/healthText"
import { cleanStashMessage, isSideBranch, langColor, remoteWeb } from "../lib/meta"
import { runStashApplyPop } from "../lib/stash"
import { relativeTime } from "../lib/time"
import type { CommitResult, HeatmapResponse, IndexState, RepoDetail, RepoDiff, RepoStatus, StashEntry } from "../types"
import { BranchPanel } from "./BranchPanel"
import { CommitHistory } from "./CommitHistory"
import { ConflictEditor } from "./ConflictEditor"
import { DiffLines } from "./DiffLines"
import { GithubPanel } from "./GithubPanel"
import { Heatmap } from "./Heatmap"
import { type IndexAction, IndexPanel } from "./IndexPanel"
import { MergeDialog, type MergeTarget } from "./MergeDialog"
import { RemotePanel } from "./RemotePanel"
import { modifier } from "./ShortcutHelp"
import { StashActions } from "./StashActions"
import { StatePanel } from "./StatePanel"
import { usePanelData } from "./usePanelData"
import { useStashDiff } from "./useStashDiff"

// 变更端点 { result } 的归一形状。code 是服务端的稳定枚举（见 git.ts 的 CommitCode / DiscardCode）：
// 按语言组装文案要靠它，message 是中文原文，只作日志与兜底
type MutRes = { ok: boolean; message: string; code?: string; empty?: boolean }

export function DetailPanel({
  repo,
  groups,
  allTags,
  onPatchMeta,
  onOpen,
  onCopyPath,
  onSync,
  onRemoteChange,
  onLog,
  onClose,
}: {
  repo: RepoStatus
  groups: string[]
  allTags: string[]
  onPatchMeta: (
    id: string,
    patch: { favorite?: boolean; tags?: string[]; group?: string | null; note?: string | null; archived?: boolean; autoPull?: boolean | null },
  ) => void
  onOpen: (id: string, target: "editor" | "terminal" | "explorer") => void
  onCopyPath: (path: string) => void
  onRemoteChange?: (repo: RepoStatus) => void
  onSync: (action: "fetch" | "pull" | "push") => Promise<{ ok: boolean; message: string } | null | undefined>
  onLog: (ok: boolean, text: string) => void
  onClose: () => void
}) {
  const { message, modal } = AntdApp.useApp()
  const t = useT()
  const [detail, setDetail] = useState<RepoDetail | null>(null)
  const [branchesOpen, setBranchesOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [stashing, setStashing] = useState(false) // 正在「收进 stash」
  const [newBranchOpen, setNewBranchOpen] = useState(false)
  const [newBranchName, setNewBranchName] = useState("")
  const [creatingBranch, setCreatingBranch] = useState(false)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [discardConfirm, setDiscardConfirm] = useState("")
  const [discarding, setDiscarding] = useState(false)
  const [stashBusy, setStashBusy] = useState<string | null>(null) // 正在处理的 stash sha
  const { view: viewStashDiffModal, node: stashDiffNode } = useStashDiff(t)
  const { result: heat, retry: retryHeat } = usePanelData<HeatmapResponse>(`/api/stats/heatmap?days=182&repoId=${repo.id}`)
  const [detailFailed, setDetailFailed] = useState(false)
  const [tagInput, setTagInput] = useState("")
  const [groupInput, setGroupInput] = useState(repo.group)
  const [noteInput, setNoteInput] = useState(repo.note ?? "")
  const [diff, setDiff] = useState<RepoDiff | { error: string } | null>(null)
  const [diffOpen, setDiffOpen] = useState(false)
  const [previewRevision, setPreviewRevision] = useState<string>()
  const { result: indexResult, retry: refreshIndex } = usePanelData<IndexState>(`/api/repos/${repo.id}/index`)
  const index = indexResult.status === "ready" && indexResult.data?.conflicted ? indexResult.data : null
  const [conflictFile, setConflictFile] = useState<{ file: string; files: string[]; selectAll?: boolean } | null>(null)
  const [indexWrite, setIndexWrite] = useState<{ action: IndexAction; file: string } | null>(null)
  const [mergeBusy, setMergeBusy] = useState(false)
  const [mergeTarget, setMergeTarget] = useState<MergeTarget | null>(null)
  const [mergeError, setMergeError] = useState("")
  const mergeWarning = mergeError === "merge.changed" || mergeError === "index.stale"
  const [scope, setScope] = useState<"staged" | "all" | null>(null)
  const conflicts = index?.conflicted.length ?? repo.dirty.conflicted
  const merging = !!index?.merging
  const stagedOnly = merging || (scope ? scope === "staged" : (index?.staged.length ?? repo.dirty.staged) > 0)
  const diffStaged = stagedOnly && !conflicts
  useEffect(() => {
    if (index?.staged.length || index?.merging) setScope(current => current ?? "staged")
  }, [index])
  const [commitMsg, setCommitMsg] = useState("")
  const [pushToo, setPushToo] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [pruning, setPruning] = useState(false)
  const [syncing, setSyncing] = useState<"fetch" | "pull" | "push" | null>(null)
  // ok: null = 结果未知（60s 没等到 WS 回执，操作可能已在服务端完成）——不能按失败报，用户会对已推送的仓库做错误的补救
  const [syncResult, setSyncResult] = useState<{ action: string; ok: boolean | null; message: string } | null>(null)

  // 必须算上 conflicted：只有冲突文件时 status --porcelain=v2 只有 u 行，其余三项全是 0，
  // 漏掉它 `changes > 0` 恒假——「查看改动 / 提交 / 收进 stash / 丢弃改动」整块 section 不渲染，
  // 用户正在解冲突却一个操作都点不了（而服务端 getRepoDiff 明明返回得了冲突 diff）。
  // 与 RepoCard 的同名计算必须同时改，否则会变成「卡片说脏、面板说干净」
  const changes = repo.dirty.staged + repo.dirty.unstaged + repo.dirty.untracked + repo.dirty.conflicted

  // 单仓库同步：起任务并等真正跑完（onSync 由 WS 回执兑现），期间显示「进行中」，完成后就地显示 ✓/✗ 与 git 输出
  const doSync = async (action: "fetch" | "pull" | "push") => {
    setSyncing(action)
    setSyncResult(null)
    try {
      const r = await onSync(action)
      if (r === undefined) return
      if (r === null) setSyncResult({ action, ok: null, message: t("detail.syncUnknown") })
      else setSyncResult({ action, ok: r.ok, message: r.message })
      if (r?.ok && action === "fetch") await refreshDetail()
    } catch (err) {
      setSyncResult({ action, ok: false, message: String(err) })
    } finally {
      setSyncing(null)
    }
  }

  // 在途 diff 请求的令牌：先后两次取回的顺序不保证，晚到的旧响应绝不能覆盖新内容
  // （与 useStashDiff 同一手法）。上一版靠「拉过就不再拉」回避了这件事，而那正是本次要修的 bug
  const diffReq = useRef(0)
  const requestedStaged = useRef(false)
  const fetchDiff = async () => {
    requestedStaged.current = diffStaged
    const seq = ++diffReq.current
    setDiff(null)
    try {
      const r = await fetch(`/api/repos/${repo.id}/diff${diffStaged ? "?scope=staged" : ""}`)
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const d = (await r.json()) as RepoDiff
      if (seq !== diffReq.current) return
      if (!conflicts && !d.revision) throw new Error(t("index.stale"))
      setDiff(d)
      setPreviewRevision(d.revision)
      if (merging && diffStaged && mergeError === "index.stale") setMergeError("")
    } catch (err) {
      if (seq === diffReq.current) setDiff({ error: err instanceof Error ? err.message : String(err) })
    }
  }
  // 每次展开都重取。**不能记忆化**：diff 正下方就是提交输入框和「提交」按钮，而标题里的改动数
  // 是实时的——一份拉过就冻住的 diff 会和「改动 / 提交（4）」并排显示，用户照着自己刚看过的
  // 那两个文件写提交信息，实际提交的却是当前工作区的另一批内容
  const loadDiff = async () => {
    if (diffOpen) {
      closeDiff(true)
      return
    }
    setDiffOpen(true)
    await fetchDiff()
  }
  /** 作废已展开的 diff。**两个 state 都要收**：只清 diff 而留着 diffOpen 的话，改动清零时
   *  整块 section 卸载、state 却留在 hook 里，之后随便改一个文件让 section 回来，那份
   *  已经被丢弃/入栈的旧 diff 会自动展开，用户一次都没点过 */
  const closeDiff = (keepRevision = false) => {
    diffReq.current++ // 在途请求一并作废，别让它把刚清掉的内容再写回来
    setDiff(null)
    setDiffOpen(false)
    if (!keepRevision) setPreviewRevision(undefined)
  }
  useEffect(() => {
    if (index && (diffOpen || previewRevision) && requestedStaged.current !== diffStaged) {
      diffReq.current++
      setDiffOpen(false)
      setDiff(null)
      setPreviewRevision(undefined)
    }
  }, [diffOpen, diffStaged, index, previewRevision])
  const doCommit = async () => {
    const msg = commitMsg.trim()
    if (!index || !canCommit) return
    setCommitting(true)
    try {
      const r = await fetch(`/api/repos/${repo.id}/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: msg, push: pushToo, scope: stagedOnly ? "staged" : "all", branch: index.branch, head: index.head, revision: previewRevision ?? index.revision }),
      })
      const data = (await r.json().catch(() => ({}))) as Partial<CommitResult> & { error?: string }
      if (r.ok && data.ok) {
        const log = t("msg.commitLog", { name: repo.name, msg })
        if (data.code === "pushFailed") {
          const warning = data.detail === "push.changed" || data.detail === "push.unsafe"
            ? t(data.detail)
            : t("msg.commitPushFailed", { err: data.detail ?? "" })
          message.warning(warning)
          onLog(false, `${log} · ${warning}`)
        } else {
          const pushed = data.code === "committedPushed"
          message.success(t(pushed ? "msg.commitOkPush" : "msg.commitOk"))
          onLog(true, log + (pushed ? t("msg.commitPush") : ""))
        }
        setCommitMsg("")
        setMergeError("")
        setScope(null)
        setPushToo(false)
        closeDiff()
      } else {
        if (data.message === "index.stale") {
          closeDiff()
          if (merging) setMergeError("index.stale")
        }
        const reason = data.message === "index.stale" ? t("index.stale") : data.detail ?? data.message ?? data.error ?? `HTTP ${r.status}`
        message.error(`${t("msg.commitFail")}: ${reason}`)
        onLog(false, t("msg.commitFailLog", { name: repo.name, msg: reason }))
      }
    } catch (err) {
      message.error(`${t("msg.commitFail")}: ${String(err)}`)
    } finally {
      await refreshIndex()
      setCommitting(false)
    }
  }

  const repoTarget = (
    <div className="rr-target">
      <strong><bdi>{repo.name}</bdi> · <bdi>{repo.branch ?? t("card.detached")}</bdi></strong>
      <span className="rr-hint" dir="ltr">{repo.path}</span>
    </div>
  )

  const updateIndex = async (action: IndexAction, file: string) => {
    if (writing || !index) return
    setIndexWrite({ action, file })
    try {
      const res = await postResult("index", { action, file, branch: index.branch, head: index.head, revision: index.revision })
      if (res.ok) {
        setScope("staged")
        closeDiff()
      } else {
        if (res.message === "index.stale") closeDiff()
        message.error(t(["index.stale", "index.markers"].includes(res.message) ? res.message : "index.failed"))
      }
      await refreshIndex()
    } finally {
      setIndexWrite(null)
    }
  }

  const confirmMerge = (source: string) => {
    if (!index?.head || !repo.branch || writing || merging) return
    setMergeError("")
    setMergeTarget({ source, target: repo.branch, head: index.head })
  }

  const doMerge = async (options: { tip?: string; tree?: string }) => {
    if (!mergeTarget || mergeBusy) return
    const { source, target } = mergeTarget
    setMergeBusy(true)
    try {
      const result = await postResult("merge", { ...mergeTarget, ...options })
      const key = result.message.startsWith("merge.") ? result.message : "merge.failed"
      const text = t(key)
      onLog(result.ok, `${repo.name} · ${source} → ${target} · ${text}`)
      const pending = key === "merge.pending" || key === "merge.conflict" || key === "merge.changed"
      if (result.ok) message.success(text)
      else if (key === "merge.conflict") message.warning(text)
      else setMergeError(key)
      if (result.ok || pending) {
        setBranchesOpen(false)
        closeDiff()
      }
      if (pending) {
        setScope("staged")
        setPushToo(false)
        setCommitMsg(current => current || `Merge branch '${source}' into ${target}`)
      }
      await Promise.all([refreshIndex(), refreshDetail()])
    } finally {
      setMergeBusy(false)
      setMergeTarget(null)
    }
  }

  const confirmPrune = () => {
    const names = repo.mergedBranches
    modal.confirm({
      centered: true,
      className: "rr-confirm",
      focusable: { autoFocusButton: "cancel" },
      title: t("detail.cleanBranches", { n: names.length }),
      content: (
        <div className="rr-form">
          {repoTarget}
          <div className="rr-targets">
            {names.map((name) => <div key={name}><bdi>{name}</bdi></div>)}
          </div>
        </div>
      ),
      okText: t("detail.pruneBtn", { n: names.length }),
      okButtonProps: { danger: true },
      cancelText: t("modal.cancel"),
      onOk: () => pruneBranches(names),
    })
  }

  const pruneBranches = async (names: string[]) => {
    setPruning(true)
    try {
      const r = await fetch(`/api/repos/${repo.id}/prune-branches`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ names }),
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const data = (await r.json()) as { results: { name: string; ok: boolean; message: string }[] }
      const okCount = data.results.filter((x) => x.ok).length
      const failed = data.results.filter((x) => !x.ok)
      if (failed.length === 0) message.success(t("msg.pruneOk", { n: okCount }))
      else message.warning(t("msg.pruneSome", { ok: okCount, fail: failed.length, names: failed.map((f) => f.name).join("、") }))
      onLog(failed.length === 0, t("msg.pruneLog", { name: repo.name, ok: okCount }))
    } catch (err) {
      message.error(t("msg.pruneFail", { err: String(err) }))
    } finally {
      await refreshDetail()
      setPruning(false)
    }
  }

  // 取详情：失败/非 200 返回 null，让调用方决定「显示空」还是「保留旧数据」
  const fetchDetail = async (): Promise<RepoDetail | null> => {
    try {
      const r = await fetch(`/api/repos/${repo.id}/detail`)
      return r.ok ? ((await r.json()) as RepoDetail) : null
    } catch {
      return null
    }
  }
  // stash/分支等处理后重取详情；重取失败就保留现有列表，别把有效数据整片抹成空
  const refreshDetail = async () => {
    const d = await fetchDetail()
    setDetailFailed(!d)
    if (d) setDetail(d)
  }
  // 变更请求统一收发：POST /api/repos/:id/<path>，把 { result } / { error } / 网络异常归一成 MutRes，绝不抛
  const postResult = async (path: string, body?: unknown): Promise<MutRes> => {
    try {
      const r = await fetch(`/api/repos/${repo.id}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      })
      const j = (await r.json()) as { result?: MutRes; error?: string }
      return j.result ?? { ok: false, message: j.error ?? "" }
    } catch (err) {
      return { ok: false, message: String(err) }
    }
  }
  const doSwitch = async (branch: string) => {
    if (branch === repo.branch) return
    setSwitching(true)
    const res = await postResult("switch", { branch })
    if (res.ok) {
      setBranchesOpen(false)
      message.success(t("msg.switchOk", { branch }))
      onLog(true, t("msg.switchLog", { name: repo.name, branch }))
      closeDiff() // 换了分支，工作区已经是另一份了
      await refreshDetail() // 提交/工作区随分支变化，重取详情
    } else {
      message.error(t("msg.switchFail", { err: res.message }))
      onLog(false, t("msg.switchFail", { err: `${repo.name}: ${res.message}` }))
    }
    setSwitching(false)
  }
  // 把当前改动收进 stash（用提交框里的文字作可选备注）
  const doCreateStash = async () => {
    setStashing(true)
    const res = await postResult("stash/create", { message: commitMsg.trim() })
    if (res.ok) {
      message.success(t("msg.stashPushOk"))
      onLog(true, t("msg.stashPushLog", { name: repo.name }))
      setCommitMsg("")
      closeDiff() // 改动已经收进 stash，工作区里不再有这些内容
      await refreshDetail()
    } else if (res.empty) {
      message.info(t("msg.stashPushEmpty"))
    } else {
      message.error(t("msg.stashPushFail", { err: res.message }))
    }
    setStashing(false)
  }
  const doCreateBranch = async () => {
    const name = newBranchName.trim()
    if (name === "" || creatingBranch) return
    setCreatingBranch(true)
    const res = await postResult("branch", { name })
    if (res.ok) {
      message.success(t("msg.branchCreateOk", { branch: name }))
      onLog(true, t("msg.branchCreateLog", { name: repo.name, branch: name }))
      setBranchesOpen(false)
      setNewBranchOpen(false)
      setNewBranchName("")
      await refreshDetail()
    } else {
      message.error(t("msg.branchCreateFail", { err: res.message }))
    }
    setCreatingBranch(false)
  }
  const canDiscard = !discarding && changes > 0 && discardConfirm.trim().toLowerCase() === "discard"
  const doDiscard = async () => {
    if (!canDiscard) return
    setDiscarding(true)
    const res = await postResult("discard")
    // 无论成败都关弹窗：破坏性操作已经执行过了，留着弹窗只会诱使用户再点一次
    setDiscardOpen(false)
    setDiscardConfirm("")
    if (res.ok) {
      message.success(t("msg.discardOk"))
      onLog(true, t("msg.discardLog", { name: repo.name }))
      closeDiff() // 改动已经被丢弃，磁盘上根本不存在了
    } else if (res.code === "unbornHead") {
      message.warning(t("msg.discardUnbornHead"))
    } else if (res.code === "outOfScope") {
      // 不是「失败」，是这两条 git 碰不到的范围：submodule 内容、未跟踪的嵌套 git 仓库
      message.warning(t("msg.discardOutOfScope"))
      closeDiff()
    } else {
      message.error(t("msg.discardFail", { err: res.message }))
    }
    await refreshDetail()
    setDiscarding(false)
  }
  const viewStashDiff = (s: StashEntry) => viewStashDiffModal(repo.id, s.sha, t("stash.diffTitle", { repo: `${titleName} · ${s.ref}` }))
  const stashAct = async (s: StashEntry, action: "apply" | "pop") => {
    setStashBusy(s.sha)
    try {
      await runStashApplyPop(repo.id, s.sha, action, repo.name, { t, message, onLog })
    } finally {
      closeDiff()
      await Promise.all([refreshDetail(), refreshIndex()])
      setStashBusy(null)
    }
  }
  const dropStash = (s: StashEntry) => {
    modal.confirm({
      centered: true,
      className: "rr-confirm",
      focusable: { autoFocusButton: "cancel" },
      title: t("stash.dropConfirmTitle", { n: 1 }),
      content: (
        <div className="rr-form">
          {repoTarget}
          <div className="rr-targets">
            <div><bdi>{s.ref}</bdi> · <bdi>{cleanStashMessage(s.message) || s.message}</bdi></div>
          </div>
          <div className="rr-warning">{t("stash.dropConfirmBody")}</div>
        </div>
      ),
      okText: t("stash.dropConfirmOk"),
      okButtonProps: { danger: true },
      cancelText: t("modal.cancel"),
      onOk: async () => {
        setStashBusy(s.sha)
        try {
          const res = await postResult("stash", { action: "drop", sha: s.sha })
          if (res.ok) {
            message.success(t("stash.dropOk", { n: 1 }))
            onLog(true, t("stash.log.drop", { name: repo.name, n: 1 }))
          } else {
            message.error(t("stash.actionFail", { err: res.message }))
          }
        } finally {
          await refreshDetail()
          setStashBusy(null)
        }
      },
    })
  }

  const addTagValue = (raw: string) => {
    const val = raw.trim()
    if (val !== "" && !repo.tags.includes(val)) onPatchMeta(repo.id, { tags: [...repo.tags, val] })
    setTagInput("")
  }
  const addTag = () => addTagValue(tagInput)
  const removeTag = (name: string) => onPatchMeta(repo.id, { tags: repo.tags.filter((x) => x !== name) })
  const commitNote = () => {
    const v = noteInput.trim()
    if (v !== (repo.note ?? "")) onPatchMeta(repo.id, { note: v === "" ? null : v })
  }
  const commitGroup = (value: string) => {
    if (value !== repo.group) onPatchMeta(repo.id, { group: value })
  }
  // 「自动」按钮是 repo.group 的第二个写入者（删掉 override 让服务端按目录重算），而面板不会因此
  // 重挂载（key 只是 repo.id），输入框会一直停在旧 override 上：既与看板的分组同屏矛盾，随后
  // 一次无操作的失焦更会 commitGroup(旧值) 把「自动」静默撤销。用户打字期间 repo.group 不变，
  // 这个 effect 不会冲掉未提交的编辑
  useEffect(() => setGroupInput(repo.group), [repo.group])


  // biome-ignore-start lint/correctness/useExhaustiveDependencies: 触发集刻意只有 repo.id——fetchDetail 每轮
  // 渲染新建，列入依赖会让切分支/编辑输入框期间重跑整个重置（冲掉未提交的编辑）；
  // repo.group/repo.note 只是切换时刻的顺带读取，同仓库内它们的变更由各自控件自己跟
  useEffect(() => {
    let cancelled = false
    setDetail(null)
    setDetailFailed(false)
    setTagInput("")
    setGroupInput(repo.group)
    setNoteInput(repo.note ?? "")
    closeDiff()
    setCommitMsg("")
    setPushToo(false)
    fetchDetail().then((d) => {
      if (!cancelled) {
        setDetail(d)
        setDetailFailed(!d)
      }
    })
    return () => {
      cancelled = true
    }
  }, [repo.id])
  // biome-ignore-end lint/correctness/useExhaustiveDependencies: repo.id 触发集豁免块结束

  /**
   * 仓库在服务端那边真的变了（HEAD 换了提交 / 未提交改动的构成变了）→ 面板里缓存下来的
   * diff 与详情列表全部作废。
   *
   * 面板不会因此重挂载（App.tsx 的 key 只按 repo.id），而 repo:updated 只换掉 repo 这个 prop：
   * 于是标题里的改动数、上面的分支/领先落后是实时的，diff 正文与「最近提交 / 分支 / stash」
   * 却停在打开面板那一刻——用户在编辑器里改文件、或在别处提交，两半信息就开始互相矛盾，
   * 而 diff 正下方就是提交输入框。
   *
   * 只在指纹**变过**之后才动：首次取数由上面按 repo.id 的 effect 负责，这里补的是「面板开着
   * 期间又变了」。仓库切换会重挂载，ref 跟着重新初始化
   */
  const stamp = `${repo.branch}|${repo.lastCommit?.hash ?? ""}|${repo.dirty.staged}|${repo.dirty.unstaged}|${repo.dirty.untracked}|${repo.dirty.conflicted}`
  const syncedStamp = useRef(stamp)
  // biome-ignore-start lint/correctness/useExhaustiveDependencies: 触发集刻意只有 stamp——diffOpen/changes
  // 只是本次指纹变更时读一眼的现值，列入依赖会让「展开/收起 diff」反过来触发详情重取；
  // refreshDetail/fetchDiff/closeDiff 每轮渲染新建，同理；重取次数的语义由 tests/detailDiffStale.test.tsx 钉死
  useEffect(() => {
    if (syncedStamp.current === stamp) return
    syncedStamp.current = stamp
    if (!changes) {
      setScope(null)
      setPushToo(false)
    }
    void refreshIndex()
    void refreshDetail()
    // 正展开着就直接重取，不能只清空：clean 之后 diff===null 渲染的是「加载中」，
    // 而没有任何东西会再去取它，那块正文就永远停在加载中了
    if (diffOpen && changes > 0) void fetchDiff()
    else if (!changes) closeDiff()
  }, [stamp])
  // biome-ignore-end lint/correctness/useExhaustiveDependencies: stamp 触发集豁免块结束

  const web = remoteWeb(repo.remotes)
  const slug = githubSlug(githubRemoteUrl(repo.remotes) ?? "")
  const diverged = repo.ahead > 0 && repo.behind > 0
  const suggested = diverged || !repo.upstream ? "fetch" : repo.ahead > 0 ? "push" : repo.behind > 0 ? "pull" : "fetch"
  const nameMatch = /^(\d{3})-(.+)$/.exec(repo.name)
  const slot = nameMatch ? nameMatch[1] : ""
  const titleName = nameMatch ? nameMatch[2] : (repo.displayName ?? repo.name)
  const sev = severityClass[repoSeverity(repo)]
  const stashSection = useRef<HTMLElement>(null)
  const writing = !!conflictFile || mergeBusy || !!indexWrite || committing || stashing || discarding || switching || creatingBranch || pruning || !!syncing || !!stashBusy
  const canCommit = !!index && !writing && !conflicts && !!commitMsg.trim() && index.branch === repo.branch &&
    (!diffOpen || (diff !== null && !("error" in diff))) &&
    (merging || index.staged.length > 0 || (!stagedOnly && (index.unstaged.length > 0 || index.untracked.length > 0)))
  const indexCount = index ? index.staged.length + index.unstaged.length + index.untracked.length + index.conflicted.length : changes


  return (
    <Modal
      open
      onCancel={onClose}
      footer={null}
      width="min(1060px, 96vw)"
      closable={{ "aria-label": t("common.close") }}
      centered
      rootClassName="rr-detail"
      classNames={{ container: "rr-detail-container", body: "rr-detail-body" }}
      title={
        <span className="rr-d-title">
          <button type="button"
            aria-pressed={repo.favorite}
            aria-label={repo.favorite ? t("card.favOff") : t("card.favOn")}
            className={`rr-d-fav${repo.favorite ? " on" : ""}`}
            onClick={() => onPatchMeta(repo.id, { favorite: !repo.favorite })}
            title={repo.favorite ? t("card.favOff") : t("card.favOn")}
          >
            ★
          </button>
          {slot && <span className="rr-c-slot">{slot}</span>}
          <span className="nm" title={titleName}>{titleName}</span>
          {repo.archived && <span className="rr-d-arch" title={t("annun.archivedViewTip")}>{t("card.archived")}</span>}
        </span>
      }
    >
      <div className="rr-d">
        <div className={`rr-d-head ${sev}`}>
          <div className="path">{repo.path}</div>
          <div className="rr-d-readout">
            <span className="rr-d-branchwrap">
              <Button aria-expanded={branchesOpen} disabled={!detail || writing} loading={switching}
                className="rr-d-branchsel" onClick={() => setBranchesOpen(open => !open)}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                  <circle cx="6" cy="18" r="3"/><circle cx="17" cy="6" r="3"/><path d="M6 3v12q0-4 5-4t6-2"/>
                </svg>
                {repo.branch && <bdi dir="ltr">{repo.branch}</bdi>}
                <span>{t("detail.switchBranch")}</span>
                <span aria-hidden="true">{branchesOpen ? "▴" : "▾"}</span>
              </Button>
              {repo.branch === null && repo.error === null && (
                <span className="br det" title={t("lamp.detachedTip")}>✖ {t("card.detached")}</span>
              )}
              {repo.branch !== null && isSideBranch(repo.branch) && <span className="side">{t("card.nonMain")}</span>}
            </span>
            {changes === 0 && !merging && repo.branch !== null && <span className="clean">✓ {t("card.clean")}</span>}
            {repo.ahead > 0 && <span className="ahead">↑{repo.ahead}</span>}
            {repo.behind > 0 && <span className="behind">↓{repo.behind}</span>}
            {detail && detail.stashes.length > 0 ? (
              <button type="button" className="stash" onClick={() => {
                stashSection.current?.focus({ preventScroll: true })
                stashSection.current?.scrollIntoView({ block: "nearest" })
              }}>
                {t("annun.stashView", { n: detail.stashes.length })} ↓
              </button>
            ) : repo.stashCount > 0 && <span>{t("annun.stashView", { n: repo.stashCount })}</span>}
            {repo.language && (
              <span className="lang">
                <span className="ld" style={{ background: langColor(repo.language) }} />
                {repo.language}
              </span>
            )}
          </div>
          {repo.description !== null && <div className="desc">{repo.description}</div>}
        </div>

        <div className="rr-d-console">
          <Button type="primary" onClick={() => onOpen(repo.id, "editor")}>{t("card.editor")}</Button>
          <Button onClick={() => onOpen(repo.id, "terminal")}>{t("card.terminal")}</Button>
          <Button onClick={() => onOpen(repo.id, "explorer")}>{t("card.dir")}</Button>
          <Button onClick={() => onCopyPath(repo.path)} title={t("card.copyTip", { path: repo.path })}>{t("card.copy")}</Button>
          {web && <a className="rr-d-remote" href={web.url} target="_blank" rel="noreferrer" title={web.url}>{web.host} ↗</a>}
        </div>

        {branchesOpen && detail && (
          <BranchPanel repo={repo} detail={detail} busy={writing || merging || conflicts > 0} onSwitch={doSwitch}
            onMerge={index?.head ? confirmMerge : undefined}
            onCreate={() => setNewBranchOpen(true)} onPrune={confirmPrune} />
        )}
        {branchesOpen && mergeError && !mergeWarning &&
          <div role="alert" className="rr-merge-status">{t(mergeError)}</div>}
        {(indexCount > 0 || merging || indexResult.status === "error") && (
          <section className="rr-working-tree">
            <div className="rr-d-section-head">
              <h3>{t("detail.changes", { n: indexCount })}</h3>
              <Button type="text" className="rr-d-pushend" disabled={writing} loading={indexResult.status === "loading"}
                onClick={() => { void refreshIndex(); if (diffOpen) void fetchDiff() }}>↻ {t("index.refresh")}</Button>
              <Button aria-expanded={diffOpen} onClick={loadDiff}>
                {diffOpen ? t("detail.hideDiff") : t("detail.viewDiff")}
              </Button>
            </div>
            {indexResult.status === "loading" && <StatePanel compact kind="loading" title={t("common.loading")} />}
            {indexResult.status === "error" && <StatePanel compact kind="error" title={t("detail.readFail", { err: indexResult.error })} />}
            {merging && !conflicts && (mergeWarning
              ? <div role="alert" className="rr-merge-status">{t(mergeError)}</div>
              : <div role="status" className="rr-merge-status">{t("merge.pending")}</div>)}
            {index && <IndexPanel index={index} busy={writing} pending={indexWrite} onChange={updateIndex}
              onResolve={(file, selectAll) => setConflictFile({ file, files: index.conflicted, selectAll })} onEditor={() => onOpen(repo.id, "editor")} />}
            {!conflicts && <div className="rr-commit-scope">
              <Segmented<"staged" | "all"> aria-label={t("index.scope")} disabled={writing || merging || !index}
                options={[{ value: "staged", label: t("index.stagedOnly") }, { value: "all", label: t("index.all") }]}
                value={stagedOnly ? "staged" : "all"} onChange={value => { setScope(value); closeDiff() }} />
              <span className="rr-hint">{t(stagedOnly ? "index.stagedHint" : "git.commitAll")}</span>
            </div>}
            {diffOpen && (
              diff === null ? <StatePanel compact kind="loading" title={t("detail.diffLoading")} />
              : "error" in diff ? (
                <StatePanel compact kind="error" title={t("detail.readFail", { err: diff.error })}>
                  <button type="button" className="rr-retry" onClick={fetchDiff}>{t("common.retry")}</button>
                </StatePanel>
              ) : <DiffLines text={diff.diff} untracked={diff.untracked} />
            )}
            <div className="rr-d-commitrow">
              <Input.TextArea
                aria-label={t("detail.commitPlaceholder")}
                aria-keyshortcuts="Control+Enter Meta+Enter"
                value={commitMsg}
                disabled={committing || stashing}
                autoSize={{ minRows: 2, maxRows: 6 }}
                onChange={(e) => setCommitMsg(e.target.value)}
                onKeyDown={e => {
                  if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  if (!writing && !e.repeat) void doCommit()
                }}
                placeholder={t("detail.commitPlaceholder")}
              />
            </div>
            <div className="rr-d-actrow">
              <Button loading={stashing} disabled={writing || merging || !!conflicts} onClick={doCreateStash} title={t("detail.stashPushTip")}>
                {t("detail.stashPush")}
              </Button>
              <Button type="text" danger disabled={writing || merging || !!conflicts} onClick={() => setDiscardOpen(true)}>{t("detail.discard")}</Button>
              <Checkbox className="rr-d-pushend" disabled={writing || !!conflicts} checked={pushToo} onChange={e => setPushToo(e.target.checked)}>
                {t("detail.push")}
              </Checkbox>
              <Button type="primary" loading={committing} disabled={!canCommit} onClick={doCommit}>
                {t(merging ? "merge.finish" : "detail.commit")} <kbd dir="ltr">{modifier} ↵</kbd>
              </Button>
            </div>
          </section>
        )}
        <div className={slug ? "rr-d-cols rr-network" : "rr-network"}>
          <RemotePanel repo={repo} busy={writing} onLog={onLog} onUpdated={updated => {
            onRemoteChange?.(updated)
            setSyncResult(null)
            void refreshDetail()
          }}>
            <div className="rr-tracking">
              {repo.upstream && <bdi className="mono">{repo.upstream}</bdi>}
              {!repo.branch ? t("healthMsg.detached") : !repo.upstream ? t("healthMsg.noUpstream")
                : repo.ahead < 0 || repo.behind < 0 ? t("remote.unknown")
                : diverged ? <strong>{t("remote.diverged")}</strong>
                : repo.ahead ? t("healthMsg.unpushed", { n: repo.ahead })
                : repo.behind ? t("healthMsg.behind", { n: repo.behind }) : t("remote.synced")}
            </div>
            <div className="rr-d-syncrow">
              {(["fetch", "pull", "push"] as const).map(a => (
                <Button key={a} loading={syncing === a} disabled={writing || (a !== "fetch" && (merging || !!conflicts))}
                  type={suggested === a && a !== "fetch" ? "primary" : "default"}
                  onClick={() => doSync(a)} title={t(`detail.${a}Tip`)}>
                  <span aria-hidden="true">{a === "fetch" ? "↻" : a === "pull" ? "↓" : "↑"}</span>
                  {t(`action.${a}`)}
                </Button>
              ))}
            </div>
              {(syncing || syncResult) && (
                <div role="status" className={`rr-d-syncmsg mono ${syncing ? "running" : syncResult!.ok === null ? "unknown" : syncResult!.ok ? "ok" : "fail"}`}>
                  <span className="ic">{syncing ? "⟳" : syncResult!.ok === null ? "?" : syncResult!.ok ? "✓" : "✗"}</span>
                  {/* 回显**按钮上那个名字**，不是裸 git 子命令名：中文界面里按钮写「拉取」、
                      回显却是 fetch，用户会以为自己点错了动作（action.fetch 早期就译成了「拉取」） */}
                  <span className="act">{t(`action.${syncing ?? syncResult!.action}`)}</span>
                  {!syncing && syncResult!.message && <span className="d" title={errText(t, syncResult!.message)}>· {errText(t, syncResult!.message)}</span>}
                </div>
              )}
            <div className="rr-auto-pull" title={t("settings.autoPullHint")}>
              <span>{t("settings.autoPull")} <code>--ff-only</code></span>
              <Select
                size="small"
                aria-label={t("settings.autoPull")}
                style={{ minWidth: 155 }}
                value={repo.autoPull == null ? "inherit" : repo.autoPull ? "on" : "off"}
                options={[
                  { value: "inherit", label: t("settings.autoPullInherit") },
                  { value: "on", label: t("settings.autoPullOn") },
                  { value: "off", label: t("fetch.off") },
                ]}
                onChange={(mode) => onPatchMeta(repo.id, { autoPull: mode === "inherit" ? null : mode === "on" })}
              />
            </div>
          </RemotePanel>
          {slug && <GithubPanel key={slug} repo={repo} slug={slug} />}
        </div>
        <div className="rr-d-cols">
          <div className="rr-d-col">
            <section>
              <h3>{t("detail.note")}</h3>
              <Input.TextArea
                value={noteInput}
                onChange={(e) => setNoteInput(e.target.value)}
                onBlur={commitNote}
                autoSize={{ minRows: 2, maxRows: 6 }}
                placeholder={t("detail.notePlaceholder")}
              />
            </section>
            <section>
              <h3>{t("detail.tagsGroup")}</h3>
              <div className="rr-d-tags">
                {repo.tags.map((tag) => (
                  <Tag key={tag} closable onClose={() => removeTag(tag)} className="mono">
                    {tag}
                  </Tag>
                ))}
                <AutoComplete
                  size="small"
                  style={{ width: 110 }}
                  value={tagInput}
                  options={allTags.filter((tag) => !repo.tags.includes(tag)).map((tag) => ({ value: tag }))}
                  onChange={setTagInput}
                  onSelect={addTagValue}
                  onKeyDown={(e) => e.key === "Enter" && addTag()}
                  onBlur={addTag}
                  placeholder={t("detail.addTag")}
                />
              </div>
              <div className="rr-d-metarow">
                <AutoComplete
                  size="small"
                  style={{ width: 180 }}
                  value={groupInput}
                  options={groups.map((g) => ({ value: g }))}
                  onChange={setGroupInput}
                  onBlur={() => commitGroup(groupInput)}
                  onKeyDown={(e) => e.key === "Enter" && commitGroup(groupInput)}
                  placeholder={t("detail.group")}
                />
                <Button size="small" onClick={() => onPatchMeta(repo.id, { group: null })} title={t("detail.autoTip")}>
                  {t("detail.auto")}
                </Button>
                <Button
                  size="small"
                  type={repo.archived ? "primary" : "default"}
                  ghost={repo.archived}
                  className="rr-d-pushend"
                  onClick={() => onPatchMeta(repo.id, { archived: !repo.archived })}
                  title={t("detail.archiveTip")}
                >
                  {repo.archived ? t("detail.unarchive") : t("detail.archive")}
                </Button>
              </div>
            </section>
          </div>
          <div className="rr-d-col">
            <section>
              <h3>{t("detail.recentCommits")}</h3>
              {detailFailed && (
                <StatePanel compact kind="error" title={t("detail.queryFail")}>
                  <Button onClick={() => { setDetailFailed(false); void refreshDetail() }}>{t("common.retry")}</Button>
                </StatePanel>
              )}
              {detail === null ? (
                !detailFailed && <StatePanel compact kind="loading" title={t("detail.loading")} />
              ) : detail.recentCommits.length === 0 ? (
                <StatePanel compact kind="empty" title={t("detail.emptyRepo")} />
              ) : (
                <CommitHistory repoId={repo.id} commits={detail.recentCommits} />
              )}
            </section>
            <section>
              <h3>{t("detail.health")}</h3>
              {repo.error !== null && <div className="issue error">{t("detail.readFail", { err: repo.error })}</div>}
              {repo.error === null && repo.health.length === 0 && (
                <div className="issue" style={{ color: "var(--ok)" }}>
                  {t("detail.allGood")}
                </div>
              )}
              {repo.health.map((h) => (
                <div key={h.rule} className={`issue ${h.severity}`}>
                  · {healthMessage(t, h)}
                </div>
              ))}
            </section>
            {detail !== null && detail.stashes.length > 0 && (
              <section ref={stashSection} tabIndex={-1}>
                <h3>{t("annun.stashView", { n: detail.stashes.length })}</h3>
                {detail.stashes.map((s, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 序号兜底——极罕见地两条 stash 撞同一 sha 时 key 也不会重复
                  <div key={`${s.sha}:${i}`} className="rr-d-stash">
                    <div className="line">
                      <bdi>{s.ref}</bdi>
                      {s.branch && <span className="br">{t("stash.onBranch", { branch: s.branch })}</span>}
                      <span className="msg" title={s.message}>
                        {cleanStashMessage(s.message) || s.ref}
                      </span>
                      {s.date && <span title={s.date}>{relativeTime(s.date)}</span>}
                      <span className="stat">{t("stash.files", { files: s.files, ins: s.insertions, del: s.deletions })}</span>
                    </div>
                    <div className="acts">
                      <StashActions
                        t={t}
                        busy={writing}
                        loading={stashBusy === s.sha}
                        onDiff={() => viewStashDiff(s)}
                        onApply={() => stashAct(s, "apply")}
                        onPop={() => stashAct(s, "pop")}
                        onDrop={() => dropStash(s)}
                      />
                    </div>
                  </div>
                ))}
              </section>
            )}
            <section>
              <h3>{t("detail.heatmap")}</h3>
              {heat.status === "loading" ? (
                <StatePanel compact kind="loading" title={t("detail.loading")} />
              ) : heat.status === "error" ? (
                <StatePanel compact kind="error" title={t("detail.readFail", { err: heat.error })}>
                  <Button onClick={retryHeat}>{t("common.retry")}</Button>
                </StatePanel>
              ) : <Heatmap days={heat.data.days} weeks={26} legend fill />}
            </section>
          </div>
        </div>
      </div>

      {mergeTarget && <MergeDialog repoId={repo.id} repoTarget={repoTarget} request={mergeTarget} busy={mergeBusy}
        onCancel={() => setMergeTarget(null)} onMerge={doMerge} />}
      {conflictFile && (
        <ConflictEditor repoId={repo.id} {...conflictFile}
          onClose={() => setConflictFile(null)} onExternal={() => onOpen(repo.id, "editor")}
          onSaved={names => {
            for (const name of names) onLog(true, `${repo.name} · ${name} · ${t("conflict.saved")}`)
            setScope("staged")
            closeDiff()
            void refreshIndex()
          }} />
      )}
      {stashDiffNode}

      <Modal
        open={newBranchOpen}
        centered
        destroyOnHidden
        rootClassName="rr-dialog"
        closable={creatingBranch ? false : { "aria-label": t("common.close") }}
        title={t("detail.newBranchTitle")}
        okText={t("detail.newBranch")}
        cancelText={t("modal.cancel")}
        confirmLoading={creatingBranch}
        okButtonProps={{ disabled: creatingBranch || newBranchName.trim() === "" }}
        cancelButtonProps={{ disabled: creatingBranch }}
        onOk={doCreateBranch}
        onCancel={() => {
          if (!creatingBranch) setNewBranchOpen(false)
        }}
      >
        <div className="rr-form">
          {repoTarget}
          <label className="rr-field" htmlFor="rr-branch-name">
            {t("detail.newBranch")}
            <Input
              id="rr-branch-name"
              autoFocus
              dir="ltr"
              disabled={creatingBranch}
              value={newBranchName}
              onChange={(e) => setNewBranchName(e.target.value)}
              onPressEnter={doCreateBranch}
              placeholder={t("detail.newBranchPlaceholder")}
            />
          </label>
        </div>
      </Modal>

      <Modal
        open={discardOpen}
        centered
        destroyOnHidden
        rootClassName="rr-dialog"
        closable={discarding ? false : { "aria-label": t("common.close") }}
        title={t("detail.discardTitle")}
        okText={t("detail.discard")}
        cancelText={t("modal.cancel")}
        confirmLoading={discarding}
        okButtonProps={{ danger: true, disabled: !canDiscard }}
        cancelButtonProps={{ disabled: discarding }}
        onOk={doDiscard}
        onCancel={() => {
          if (discarding) return
          setDiscardOpen(false)
          setDiscardConfirm("")
        }}
      >
        <div className="rr-form">
          {repoTarget}
          <label className="rr-warning" htmlFor="rr-confirm-discard">
            {t("detail.discardBody", { n: changes })}
          </label>
          <Input
            id="rr-confirm-discard"
            autoFocus
            autoComplete="off"
            dir="ltr"
            disabled={discarding}
            value={discardConfirm}
            onChange={(e) => setDiscardConfirm(e.target.value)}
            onPressEnter={doDiscard}
            placeholder="discard"
          />
        </div>
      </Modal>
    </Modal>
  )
}
