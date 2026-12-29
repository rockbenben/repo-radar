import { App as AntdApp, Button, Checkbox } from "antd"
import { useEffect, useMemo, useState } from "react"
import { useT } from "../i18n"
import { cleanStashMessage } from "../lib/meta"
import { runStashApplyPop } from "../lib/stash"
import { relativeTime } from "../lib/time"
import type { RepoStashes, StashEntry, StashesResponse } from "../types"
import { StashActions } from "./StashActions"
import { StatePanel } from "./StatePanel"
import { useStashDiff } from "./useStashDiff"

const JSON_HEADERS = { "content-type": "application/json" }
// 选择键：仓库 id + stash sha。sha 在仓库内唯一且不受丢弃/弹出后的重新编号影响（index 会漂移，故不用）
const skey = (repoId: string, sha: string) => `${repoId}:${sha}`

type DropItem = { repoId: string; sha: string; name: string; ref: string }

export function StashView({ repoId, onLog }: { repoId?: string; onLog: (ok: boolean, text: string) => void }) {
  const { message, modal } = AntdApp.useApp()
  const t = useT()
  const [data, setData] = useState<RepoStashes[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const { view: viewStashDiff, node: diffNode } = useStashDiff(t, 820)

  const load = async () => {
    try {
      const r = await fetch(repoId ? `/api/stashes?repoId=${encodeURIComponent(repoId)}` : "/api/stashes")
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      const body = (await r.json()) as StashesResponse
      setData(body.repos)
      setError(null)
      // 丢弃已消失的选择，避免残留幽灵选中
      setSel((prev) => {
        const live = new Set(body.repos.flatMap((g) => g.stashes.map((s) => skey(g.id, s.sha))))
        const next = new Set([...prev].filter((k) => live.has(k)))
        return next.size === prev.size ? prev : next
      })
    } catch (err) {
      setError(String(err))
    }
  }
  // 仅挂载时取一次；后续动作各自 await load() 刷新
  // biome-ignore-start lint/correctness/useExhaustiveDependencies: load 每轮渲染新建且闭包内只有
  // setState 与稳定引用，列入依赖会让每次重渲染都重新拉全量 stash 列表，违背「仅挂载一次」的本意
  useEffect(() => {
    void load()
  }, [])
  // biome-ignore-end lint/correctness/useExhaustiveDependencies: 仅挂载豁免块结束

  const groups = data ?? []
  const allKeys = useMemo(() => groups.flatMap((g) => g.stashes.map((s) => skey(g.id, s.sha))), [groups])
  const selCount = allKeys.filter((key) => sel.has(key)).length

  const select = (keys: string[], checked: boolean) =>
    setSel((prev) => {
      const next = new Set(prev)
      for (const key of keys) {
        if (checked) next.add(key)
        else next.delete(key)
      }
      return next
    })

  const retry = async () => {
    setBusy(true)
    await load()
    setBusy(false)
  }

  const viewDiff = (g: RepoStashes, s: StashEntry) => viewStashDiff(g.id, s.sha, t("stash.diffTitle", { repo: `${g.displayName ?? g.name} · ${s.ref}` }))

  const single = async (g: RepoStashes, s: StashEntry, action: "apply" | "pop") => {
    setBusy(true)
    try {
      await runStashApplyPop(g.id, s.sha, action, g.displayName ?? g.name, { t, message, onLog })
    } finally {
      await load()
      setBusy(false)
    }
  }

  const confirmDrop = (items: DropItem[]) => {
    if (items.length === 0) return
    modal.confirm({
      className: "rr-confirm",
      centered: true,
      focusable: { autoFocusButton: "cancel" },
      title: t("stash.dropConfirmTitle", { n: items.length }),
      content: (
        <div className="rr-form">
          <div className="rr-targets">
            {items.map((item) => (
              <div key={`${item.repoId}:${item.ref}`}>{item.name} · {item.ref}</div>
            ))}
          </div>
          <div className="rr-warning">{t("stash.dropConfirmBody")}</div>
        </div>
      ),
      okText: t("stash.dropConfirmOk"),
      okButtonProps: { danger: true },
      cancelText: t("modal.cancel"),
      onOk: async () => {
        setBusy(true)
        try {
          const r = await fetch("/api/stash/batch", {
            method: "POST",
            headers: JSON_HEADERS,
            body: JSON.stringify({ action: "drop", items: items.map(({ repoId, sha }) => ({ repoId, sha })) }),
          })
          const body = (await r.json()) as { results: { repoId?: string; sha?: string; ok: boolean; message?: string }[] }
          const ok = body.results.filter((x) => x.ok).length
          const fails = body.results.filter((x) => !x.ok)
          const names = [...new Set(items.map((i) => i.name))].join("、")
          if (ok > 0) message.success(t("stash.dropOk", { n: ok }))
          if (fails.length > 0) {
            // 如实报「失败几条 + 首条原因」，别把批量失败说成只一条
            const err = fails.length > 1 ? `${fails.length} · ${fails[0].message ?? ""}` : (fails[0].message ?? "")
            message.warning(t("stash.actionFail", { err }))
          }
          onLog(ok > 0 && fails.length === 0, t("stash.log.drop", { name: names, n: ok }))
          // 只取消本次涉及的选择，别把用户在别处勾的也一并清空
          const requested = new Set(items.map((i) => skey(i.repoId, i.sha)))
          setSel((prev) => new Set([...prev].filter((k) => !requested.has(k))))
        } catch (err) {
          message.error(t("stash.actionFail", { err: String(err) }))
        } finally {
          await load()
          setBusy(false)
        }
      },
    })
  }

  const dropSelected = () =>
    confirmDrop(
      groups.flatMap((g) =>
        g.stashes.filter((s) => sel.has(skey(g.id, s.sha))).map((s) => ({ repoId: g.id, sha: s.sha, ref: s.ref, name: g.displayName ?? g.name })),
      ),
    )

  const failure = error && (
    <StatePanel kind="error" compact={data !== null} title={t("stash.loadFail", { err: error })}>
      <Button type="primary" loading={busy} onClick={retry}>{t("common.retry")}</Button>
    </StatePanel>
  )
  if (data === null) return failure || <StatePanel kind="loading" title={t("stash.loading")} />
  if (allKeys.length === 0) return failure || <StatePanel kind="empty" title={t("stash.empty")} />

  const locked = busy || error !== null
  return (
    <div className="rr-stash">
      {failure}
      <div className="rr-stash-bar">
        <Checkbox
          disabled={locked}
          checked={selCount === allKeys.length}
          indeterminate={selCount > 0 && selCount < allKeys.length}
          onChange={(e) => setSel(e.target.checked ? new Set(allKeys) : new Set())}
        >
          {t("stash.selectAll")}
        </Checkbox>
        <span className="sum">{t("stash.count", { n: allKeys.length, repos: groups.length })}</span>
        <Button danger disabled={selCount === 0 || locked} onClick={dropSelected}>
          {t("stash.dropSelected", { n: selCount })}
        </Button>
      </div>

      {groups.map((g) => {
        const name = g.displayName ?? g.name
        const keys = g.stashes.map((s) => skey(g.id, s.sha))
        const selected = keys.filter((k) => sel.has(k)).length
        return (
          <section key={g.id} className="rr-stash-repo">
            <div className="rr-ghd">
              <Checkbox
                aria-label={`${t("stash.selectAll")} · ${name}`}
                disabled={locked}
                checked={selected > 0 && selected === keys.length}
                indeterminate={selected > 0 && selected < keys.length}
                onChange={(e) => select(keys, e.target.checked)}
              />
              <h2 className="nm" title={g.path}>{name}</h2>
              <span className="ct">{keys.length}</span>
              <bdi className="path" dir="ltr" title={g.path}>{g.path}</bdi>
            </div>
            {g.stashes.map((s, i) => {
              const k = keys[i]
              const label = cleanStashMessage(s.message) || s.ref
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: 序号兜底——两条 stash 撞同一 sha 时 key 也不会重复（它们字节相同，勾选联动可接受）
                <div className={`rr-stash-row${sel.has(k) ? " on" : ""}`} key={`${s.sha}:${i}`}>
                  <Checkbox aria-label={`${name} · ${s.ref} · ${label}`} checked={sel.has(k)} disabled={locked} onChange={(e) => select([k], e.target.checked)} />
                  <div className="summary">
                    <bdi className="msg" title={s.message}>{label}</bdi>
                    <div className="meta">
                      <bdi>{s.ref}</bdi>
                      {s.branch && <span className="br">{t("stash.onBranch", { branch: s.branch })}</span>}
                      {s.date && <span className="age" title={s.date}>{relativeTime(s.date)}</span>}
                      <span className="stat">{t("stash.files", { files: s.files, ins: s.insertions, del: s.deletions })}</span>
                    </div>
                  </div>
                  <div className="acts">
                    <StashActions
                      t={t}
                      busy={locked}
                      onDiff={() => viewDiff(g, s)}
                      onApply={() => single(g, s, "apply")}
                      onPop={() => single(g, s, "pop")}
                      onDrop={() => confirmDrop([{ repoId: g.id, sha: s.sha, ref: s.ref, name }])}
                    />
                  </div>
                </div>
              )
            })}
          </section>
        )
      })}

      {diffNode}
    </div>
  )
}
