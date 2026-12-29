import { Notification } from "electron"
import type { InboxChange } from "../../server/src/backend"
import { githubInboxUrl } from "../../shared/src/github"
import { mainT } from "./i18n"

/**
 * 「等我的」新增时的系统通知。
 *
 * 判定与文案是纯函数，Electron 只在最外层出现——通知这种东西不好手动复现（要等真有新 PR），
 * 所以规则必须能被测试钉死。
 *
 * 已知盲区（刻意接受，不去修）：判定用的是计数差而不是 id 集合差。同一轮里如果「合并了 1 个 PR
 * 又新开了 1 个 PR」，前后总数不变，delta 为 0，永远不会提醒——这是按计数而非按 id 集合差分的
 * 必然结果。改成 id 集合差分能修，但要多缓存一份 PR/issue 的 id 列表、多一轮比较逻辑，
 * 对一个「打扰性功能」来说成本收益不成比例，所以不做，只在这里如实记一笔。
 */

export interface NotificationContent {
  title: string
  body: string
  url: string
}

const MAX_REPOS = 3 // 超出部分折叠成 +N：通知栏宽度有限，列太多等于什么都没说
type NotificationItem = { text: string; destination: string; url: string; time: number }

/** 单个仓库的新增摘要；没有任何「新增」时返回 null */
function summarizeOne(change: InboxChange, locale: string) {
  // 首次拿到该仓库的缓存：此时全部条目都是「新」的，弹出来等于把历史积压全倒给用户
  if (change.before === null) return null
  const parts: NotificationItem[] = []
  // byViewer 标记 prs/issues 是否已减去自己开的（true）还是含自己在内（false/undefined）。
  // 两侧口径不同时，计数差不可信——差值里可能整包含着「自己开的」那部分，是虚的，必须跳过：
  // 典型场景是重启后本轮 viewer 查询失败（byViewer 变 false），若仍与上一轮「已减自己」的缓存做差，
  // 全部仓库会同时虚高，登录后立刻弹一条聚合误报。CI 的判定与口径无关，不受此影响，照常走。
  // 注意 undefined !== true 成立，所以旧缓存升级后的第一轮也会被当作「口径不同」跳过计数通知——
  // 这是可接受且更安全的行为：宁可漏一次真实提醒，也不要因为口径切换弹一条虚的
  if (change.before.byViewer === change.after.byViewer) {
    const prs = change.after.prs - change.before.prs
    const issues = change.after.issues - change.before.issues
    if (prs > 0) {
      const latest = change.after.latestPr
      const target = latest?.number !== change.before.latestPr?.number ? latest : null
      parts.push({
        text: `PR +${prs}`,
        destination: target ? `PR #${target.number}` : "PR",
        url: githubInboxUrl(change.slug, "pr", target?.number),
        time: Date.parse(target?.createdAt ?? "") || 0,
      })
    }
    if (issues > 0) {
      const latest = change.after.latestIssue
      const target = latest?.number !== change.before.latestIssue?.number ? latest : null
      parts.push({
        text: `Issue +${issues}`,
        destination: target ? `Issue #${target.number}` : "Issue",
        url: githubInboxUrl(change.slug, "issue", target?.number),
        time: Date.parse(target?.createdAt ?? "") || 0,
      })
    }
  }

  // CI 通知逻辑：
  // 1. 原有规则：由通过变失败（pass → fail）
  // 2. 新增规则：ciSha 变了（换了提交），虽然 CI 一直失败，但这是新提交上的新失败，应该提醒
  //    为什么需要区分：持续失败的 CI 会被反复查到，每轮都通知会打扰用户
  //    但当别人推了新提交、新提交的 CI 也失败了，这是一个新情况，值得通知一次
  // 注意：ciSha 的类型是 string | null | undefined，旧缓存可能没有此字段
  //    只有当两侧的 ciSha 都存在且不相等时，才判定为「新提交新失败」
  if (change.after.ciFailed) {
    const isCiStatusFlipped = !change.before.ciFailed
    const isNewCommitWithFailure =
      change.before.ciSha &&
      change.after.ciSha &&
      change.before.ciSha !== change.after.ciSha
    if (isCiStatusFlipped || isNewCommitWithFailure) {
      parts.push({
        text: mainT(locale, "notify.ciFailed"),
        destination: "CI",
        url: githubInboxUrl(change.slug, "ci", change.after.ciSha),
        time: Date.parse(change.after.ciCommittedAt ?? "") || 0,
      })
    }
  }
  if (parts.length === 0) return null
  parts.sort((a, b) => b.time - a.time)
  return {
    name: change.name,
    text: parts.map((item) => item.text).join(" · "),
    target: parts[0],
  }
}

export function summarizeInboxChanges(changes: InboxChange[], locale = "en"): NotificationContent | null {
  const withNews = changes
    .map((change) => summarizeOne(change, locale))
    .filter((summary) => summary !== null)
    .sort((a, b) => a.name.localeCompare(b.name))

  if (withNews.length === 0) return null
  const primary = withNews.reduce((latest, item) => item.target.time > latest.target.time ? item : latest)
  const others = withNews.filter((item) => item !== primary).slice(0, MAX_REPOS - 1)
    .map((item) => `${item.name} · ${item.text}`)
  const rest = withNews.length - MAX_REPOS
  if (rest > 0) others.push(mainT(locale, "notify.more", { n: rest }))
  const action = `${mainT(locale, "notify.open")} · ${primary.target.destination}`
  return {
    title: `${primary.name} · ${primary.text}`,
    body: others.length ? `${action}\n${others.join("  •  ")}` : action,
    url: primary.target.url,
  }
}

/**
 * 弹通知；点击时打开对应的 GitHub 页面。系统不支持通知时静默跳过。
 * 调用方传入与应用界面共用的 256px 图标。
 */
export function showNotification(content: NotificationContent, iconPath: string, openUrl: (url: string) => void): void {
  if (!Notification.isSupported()) return
  const n = new Notification({ title: content.title, body: content.body, icon: iconPath })
  n.on("click", () => openUrl(content.url))
  n.show()
}
