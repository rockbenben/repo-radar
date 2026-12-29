import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { serve, upgradeWebSocket } from "@hono/node-server"
import { WebSocketServer } from "ws"
import { createAutomation } from "./automation"
import { type Config, DEFAULT_CONFIG, loadConfig, saveConfig } from "./config"
import { DescCache } from "./desc-cache"
import { WsHub } from "./events"
import { fetchConfig } from "./fetch"
import { fastForwardUpstream, fetchRemoteUpstream, previewPull } from "./git"
import { getGithubDescription, getGithubInbox, ghAvailable, ghLoggedIn, githubRemoteUrl, githubSlug } from "./github"
import { InboxCache } from "./inbox-cache"
import { mapLimit } from "./map-limit"
import { isPortUnavailable, PORT, portCandidates } from "./port"
import { forgetRememberedPort, loadRememberedPort, saveRememberedPort } from "./port-state"
import { drainRepoLocks, pendingRepoOps, trackPending } from "./queue"
import { RepoCache } from "./repo-cache"
import { IdentityLedger } from "./repo-identity"
import { withRepoTarget } from "./repo-target"
import { type ApiExtras, createApi, type GithubRefreshResult, originAllowed } from "./routes"
import { createSerialQueue } from "./serial"
import { createShutdown } from "./shutdown"
import { diskStatic } from "./static"
import { clearStatsCache, evictRepoStats } from "./stats"
import { RepoStore } from "./store"
import type { GithubInbox, RepoStatus } from "./types"
import { RepoWatcher } from "./watcher"
import { WorklogIndex } from "./worklog-index"
import { readWorktreeMarker, worktreeMarkers } from "./worktree-marker"

export interface BackendOptions {
  configFile: string
  staticRoot: string // 前端 web/dist 的绝对路径
  version: string
  port?: number // 仅测试用；正常走 REPO_RADAR_PORT / DEFAULT_PORT
  allowPortFallback?: boolean // 端口绑不上时可否改用别的（默认 true）。显式端口/开发模式下必须关掉，见 portCandidateList
  devOrigins?: boolean // 是否放行 vite dev server（5173）作为同源。**只能在开发模式下为真**，见 routes.ts 的 DEV_ORIGINS
  extras?: Pick<ApiExtras, "autostart" | "shutdown" | "checkUpdate" | "pickDirectory" | "openDirectory" | "manualUpdates">
}

/** 一轮 inbox 补全里，某个仓库的「等我的」发生了变化。before 为 null 表示此前没有缓存（首次拿到） */
export interface InboxChange {
  repoId: string
  name: string
  slug: string
  before: GithubInbox | null
  after: GithubInbox
}

/** before/after 是否完全一致：InboxChange 这个名字承诺的是「变化」，
 * 之前实际塞进去的是「本轮所有拉取成功的仓库」（含毫无变化的）——两者不该混为一谈，
 * 名字要跟内容对上。before 为 null（首次拿到缓存）永远不算「一致」。 */
export function inboxEqual(before: GithubInbox | null, after: GithubInbox): boolean {
  if (before === null) return false
  return (
    before.prs === after.prs &&
    before.issues === after.issues &&
    before.ciFailed === after.ciFailed &&
    before.ciSha === after.ciSha &&
    before.ciCommittedAt === after.ciCommittedAt &&
    before.latestPr?.number === after.latestPr?.number &&
    before.latestPr?.createdAt === after.latestPr?.createdAt &&
    before.latestIssue?.number === after.latestIssue?.number &&
    before.latestIssue?.createdAt === after.latestIssue?.createdAt &&
    before.byViewer === after.byViewer
  )
}

/**
 * 手动刷新 GitHub「等我的」的前置判定：返回为什么这次刷新没法开始，null = 可以跑。
 * 只把「用户自己能解决」的三类原因挑出来（没有 GitHub 仓库 / 没装 gh / 装了没登录）；
 * 抽成独立函数是为了能脱离 HTTP 与端口脚手架单测这三条纯判定，后台轮询不走这里。
 * ghInstalled/ghSignedIn 可注入，测试不必真去 spawn gh。
 */
export async function manualRefreshReason(
  targetCount: number,
  ghInstalled: () => Promise<boolean> = ghAvailable,
  ghSignedIn: () => Promise<boolean> = ghLoggedIn,
): Promise<"noRepos" | "ghMissing" | "ghNotLoggedIn" | null> {
  if (targetCount === 0) return "noRepos"
  if (!(await ghInstalled())) return "ghMissing"
  if (!(await ghSignedIn())) return "ghNotLoggedIn"
  return null
}

export interface Backend {
  readonly port: number
  start(): Promise<void>
  stop(): Promise<void>
  /** 订阅 inbox 变化。每轮补全只发一次（批量），空轮不发——消费方据此聚合成一条通知而不是刷屏 */
  onInboxChanged(listener: (changes: InboxChange[]) => void): void
}

/** inbox 事件缝的投递器：维护订阅者列表 + 逐个兜错投递 + 清空。
 * 单独抽成一个不依赖 gh/网络的小工厂——不这样做的话，「订阅者抛错不影响其它订阅者」
 * 「空轮不投递」「多订阅者按顺序都收到」这三条保证只能靠真拉一轮 GitHub 数据才能触发，
 * 在 CI 与本机都不可靠，实际上就等于永远测不到。createBackend 内部用它；
 * stop() 时调 clear()，避免同一进程重复 start/stop 时监听器无界增长，也避免退出后
 * 残留的订阅者还在收晚到的一轮回调。 */
export interface InboxEmitter {
  subscribe(listener: (changes: InboxChange[]) => void): void
  emit(changes: InboxChange[]): void
  clear(): void
}
export function createInboxEmitter(): InboxEmitter {
  const listeners: ((changes: InboxChange[]) => void)[] = []
  return {
    subscribe(listener) {
      listeners.push(listener)
    },
    emit(changes) {
      if (changes.length === 0) return // 空轮不投递：消费方不必自己再判一次空数组
      for (const listener of listeners) {
        try {
          listener(changes)
        } catch (err) {
          // 订阅者（主进程的通知逻辑）抛错绝不能把补全轮次带崩——它只是个旁观者
          console.error(`[repo-radar] inbox 订阅者出错: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    },
    clear() {
      listeners.length = 0
    },
  }
}

/** 两轮结构触发的重扫之间的最小间隔（从上一轮**结束**算起）。
 *  取 60 秒与 watcher 的每仓库冷却常量一致，且远小于 30 分钟的兜底重扫 */
const STRUCTURE_COOLDOWN_MS = 60_000

/** 连续触发时冷却的上限。信号源持续不断时，冷却按 2 的幂从 STRUCTURE_COOLDOWN_MS 涨到这里为止。
 *  取 30 分钟与 autoScanMinutes 的默认值同一量级：退到顶之后，「持续有写入」这件事的成本
 *  与用户本来就接受的兜底重扫相当，不会再高。
 *
 *  不去读 autoScanMinutes 当上限：那要在 setTimeout 回调里 loadConfig，而它现在会对
 *  非 ENOENT 的读失败抛错——抛在定时器回调里没人接得住，整个进程就没了。 */
const STRUCTURE_MAX_COOLDOWN_MS = 30 * 60_000

/**
 * 「目录结构变了 / 监听丢了事件」→ 一轮兜底重扫。这是自愈链的最后一环：新仓库出现、老仓库
 * 改名或消失、监听缓冲区溢出（那一批事件已经永久丢了）都汇到这里，接不上的话受影响的仓库
 * 会静默停在过期状态——界面上只有它不动，进程里没有任何异常，用户无从判断。
 *
 * 前沿抑制、后沿触发：改一批目录名会连发一串信号，而一轮重扫经指纹缓存后约 1.3 秒，
 * 没必要为每条各跑一轮。抽成独立工厂是为了能单测——它整条链上唯一的触发条件是「内核报了
 * 一个我们无法在测试里稳定复现的失败」，塞在 createBackend 的闭包里就等于永远测不到。
 *
 * **防抖不等于速率上限，两者都必须有。** 防抖只压住「窗口内的一串」，而信号源本身可以是
 * 持续的：win/mac 的递归监听看得见 scan root 下的一切，于是任何「不在已知仓库内、路径段里
 * 又没有 IGNORED_DIRS」的写入都会产生一条信号——root 下的非仓库文件夹、草稿/笔记/下载目录、
 * 不是 git 仓库的项目，以及最容易撞上的：**任何被用户放进 excludes 的仓库**（它不进 scan()，
 * 所以永远不在归属表里）。这些位置只要在持续写入，旧写法就是每约 2 秒 + 重扫时长无限触发
 * 一轮全量重扫，而结构路径传的是 force=true，每一轮都要 stop() + start() 整套监听句柄——
 * 在 Linux 上就是 chokidar 的完整拆建，正是这轮重构要消灭的那笔开销，却以约 600 倍于
 * 它所取代的「每 30 分钟重建一次」的频率在跑；win/mac 上句柄便宜，但每约 3 秒约 100 个
 * git 进程同样不可忽略。
 *
 * 冷却期内的信号**延后**而不是丢弃：丢弃的话，「冷却窗口里克隆了一个新仓库、之后再没有别的
 * 写入」会一路错到 30 分钟兜底重扫（而那个开关用户可以关掉）。延后同样把稳态速率钉死在
 * 一轮 / cooldownMs，却不会漏掉任何一次真实的结构变化。
 */
export function createStructureRescan(deps: {
  rescan: (rebuild: boolean) => Promise<unknown>
  delayMs?: number
  cooldownMs?: number
  maxCooldownMs?: number
  log?: (msg: string) => void
  logError?: (msg: string) => void
}): { onStructureChanged: (reason: string, rebuild: boolean) => void; stop: () => void } {
  const delayMs = deps.delayMs ?? 2000
  const cooldownMs = deps.cooldownMs ?? STRUCTURE_COOLDOWN_MS
  const maxCooldownMs = deps.maxCooldownMs ?? STRUCTURE_MAX_COOLDOWN_MS
  const log = deps.log ?? ((m: string) => console.log(m))
  const logError = deps.logError ?? ((m: string) => console.error(m))
  let timer: ReturnType<typeof setTimeout> | null = null
  let armedRebuild = false // 已排上队的那一轮要不要重建句柄：窗口内任意一条 rebuild 信号就够
  let running = false
  let pending: string | null = null // 重扫进行中收到的信号，等这一轮收尾后按冷却重新排
  let pendingRebuild = false
  let stopped = false
  // 上一轮结构触发的重扫**结束**的时刻。从结束算起而不是从开始算起：重扫本身要跑几秒，
  // 按开始算等于把重扫时长白送给下一轮，冷却就压不住「重扫刚结束又立刻起一轮」
  let lastEndAt = Number.NEGATIVE_INFINITY
  // 连续触发的次数，冷却按它做指数退避。**缓冲区溢出不是一次性事件**：一棵正忙的树上它
  // 每分钟都在发生（作者机器实测 74 个仓库、每 62 秒一次，永不停），而固定冷却把稳态速率
  // 钉在「一轮 / 60 秒」——一整天 1400 轮全量重扫、每轮几十个 git 进程，只为补一批本来就
  // 会被下一轮兜底重扫捞回来的事件。退避让持续的信号源自己把频率降下去，而真正**偶发**的
  // 结构变化（安静了一阵之后克隆一个新仓库）仍按基础冷却立刻响应。
  let consecutive = 0
  const backoffMs = (): number => Math.min(cooldownMs * 2 ** consecutive, maxCooldownMs)

  function arm(reason: string, rebuild: boolean): void {
    // 安静得比「上一轮的退避冷却 + 一个基础冷却」还久 → 信号源不是持续的，退避归零。
    // 多加一个基础冷却是留出余量：冷却刚过期就来的那一条，大概率还是同一个持续源的下一拍
    if (Date.now() - lastEndAt > backoffMs() + cooldownMs) consecutive = 0
    else consecutive = Math.min(consecutive + 1, 20) // 夹住指数，别让它涨成 Infinity
    armedRebuild = rebuild
    const wait = Math.max(delayMs, lastEndAt + backoffMs() - Date.now())
    timer = setTimeout(() => {
      // 先置空再开跑。反过来的话，重扫期间到来的结构变化会被这个已经烧掉的定时器句柄
      // 一直抑制住——「重扫本身要跑一会儿，这期间新克隆了一个仓库」正好是它该管的事
      timer = null
      running = true
      const rebuild = armedRebuild
      log(`[repo-radar] 目录结构变化，触发重扫：${reason}`)
      void deps
        .rescan(rebuild)
        .catch((err) => {
          logError(`[repo-radar] 结构变化触发的重扫失败：${err instanceof Error ? err.message : String(err)}`)
        })
        .finally(() => {
          running = false
          lastEndAt = Date.now()
          const next = pending
          const nextRebuild = pendingRebuild
          pending = null
          pendingRebuild = false
          // stopped 必须查：stop() 之后这一轮的收尾仍会到达，不查就等于退出后又排了一轮
          if (!stopped && next !== null) arm(next, nextRebuild)
        })
    }, wait)
  }

  return {
    onStructureChanged(reason, rebuild) {
      if (stopped) return
      // 窗口里已经排着一轮/正在跑一轮，这条信号并进去。**原因可以合并，rebuild 不能**：
      // 合并掉的那一条若是「句柄已经死了」，不置位就等于把唯一能救回那棵树的动作扔掉，
      // 而它下一次连事件都不会有了，也就不会再有第二次机会
      if (timer) {
        armedRebuild ||= rebuild
        return
      }
      if (running) {
        pending ??= reason // 只记第一条原因，日志里够用；重扫是全局的，不按 root 切分
        pendingRebuild ||= rebuild
        return
      }
      arm(reason, rebuild)
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
      pending = null
      pendingRebuild = false
      armedRebuild = false
    },
  }
}

/**
 * 重扫链的排队 + force 语义，抽成独立工厂：塞在 createBackend 的闭包里既测不到下面这类
 * 只在特定时序下才会现身的缺陷，也没法用 deferred promise 精确摆出「已排队但还没开跑」这个窗口。
 *
 * `trigger(force)` 语义：
 * - 已有「排队未开跑」的一轮 → 共乘它（`SerialQueue.queued`）；
 * - 没有排队但有「进行中」的一轮且 `!force` 且扫描目标没变 → 也共乘（避免重复全量扫描）；
 * - 否则在链尾排新一轮，开跑时才读配置/目标（`run`/`scanTargets` 都是迟读）。
 *
 * **`force=true` 必须能让共乘到的那一轮「按重建执行」，即便它是被一次 `force=false` 的调用
 * 排上队的**：`trigger` 检查 `queued` 是同步的，而 `SerialQueue.share` 排的任务要等一个微任务
 * 才真正开跑——如果只把 force 存进闭包传给 `run`，一次 force=false 的触发把任务排上队之后、
 * 在它真正开跑之前又来一次 force=true，后者会因为「已经排队」直接共乘前者的 promise，
 * 而前者闭包里存的 force 早已经定成了 false。于是一次「树可能已经死了，必须重建」的信号会被
 * 一轮「大概率没变」的普通重扫悄悄吞掉，且死句柄不再发任何事件，之后也不会再有信号来救它。
 * 做法是仿照 backend.ts 里 `enrichGithubInbox` 的 `inboxForce`：force 请求先置位（`pendingRebuild`），
 * 真正开跑那一刻才读并清空——不管这次触发最终共乘到谁头上，这个「必须重建」的意图都不会丢，
 * 且多次 force 请求落在同一个窗口只会合并成一次重建（与结构变化本就有的防抖精神一致）。
 */
export function createRescanScheduler<T>(deps: {
  /** 实际要跑的重扫动作；rebuild 由调度器按上面的规则算出，不是调用方传的原始 force */
  run: (rebuild: boolean) => Promise<T>
  /** 当前扫描目标的快照，用于判断「进行中的一轮」能不能被共乘 */
  scanTargets: () => string
}): { trigger: (force?: boolean) => Promise<T>; drain: (timeoutMs: number) => Promise<boolean> } {
  const queue = createSerialQueue<T>()
  let runningRound: { promise: Promise<T>; targets: string } | null = null
  let pendingRebuild = false
  // 在飞的轮次数 + 归零时的唤醒队列，与 queue.ts 的 drainRepoLocks 同一形状。存在的理由只有一个：
  // 退出时必须等重扫链跑完再关监听。重扫的收尾会走 applyWatch → watcher.setRoots，那是「重新
  // 建立监听」的动作——先关后建等于关完又开，而重建出来的句柄再没有任何人会去关：Windows 上
  // 递归 fs.watch 一直握着 scan root 的目录句柄，那个目录在进程退出前谁也删不掉（EPERM）。
  // 改造前重扫收尾是无条件重装监听的，关停时谁先谁后无所谓；现在退出要真正把监听关掉，这条
  // 「先排空重扫、再关监听」的顺序就变成了硬约束。退出流程里那把 drainRepoLocks 覆盖不到这条链：
  // 它排空的是每仓库的 git 操作锁（withRepoLock），重扫链根本不走那把锁
  let inFlight = 0
  let idleWaiters: (() => void)[] = []
  const settle = (): void => {
    if (--inFlight > 0) return
    const waiters = idleWaiters
    idleWaiters = []
    for (const w of waiters) w()
  }
  function trigger(force = false): Promise<T> {
    if (force) pendingRebuild = true // 尽早置位：即便这次触发最终共乘到别人已排的一轮，也不会丢
    if (queue.queued) return queue.queued
    if (!force && runningRound && deps.scanTargets() === runningRound.targets) return runningRound.promise
    // 同步自增，必须在 share() 之前：SerialQueue.share 排的任务要等一个微任务才真正开跑，
    // 只在任务体里计数的话，退出恰好落在「已排队、还没开跑」这个窗口时 drain 会当场报「已排空」，
    // 监听随即被关掉，而这一轮紧接着开跑、收尾又把监听建了回来——正是要防的那件事
    inFlight++
    const round = queue.share(async () => {
      const rebuild = pendingRebuild // 迟读：开跑那一刻才决定，排队期间新增的 force 请求也算数
      pendingRebuild = false
      const started = { promise: deps.run(rebuild), targets: deps.scanTargets() }
      runningRound = started
      try {
        return await started.promise
      } finally {
        if (runningRound === started) runningRound = null
      }
    })
    void round.then(settle, settle) // 失败的一轮同样要解除等待，否则一次抛错就把退出卡到超时
    return round
  }
  /**
   * 等在飞的重扫跑完。返回是否等到了——超时返回 false，由调用方决定「等不到也得走」。
   * 与 drainRepoLocks 同一取舍：不做无限等待。一轮卡死的重扫（磁盘挂了、git 子进程僵住）
   * 若能让退出永远挂着，在托盘退出/关机路径上比慢几秒严重得多。
   */
  function drain(timeoutMs: number): Promise<boolean> {
    if (inFlight === 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      idleWaiters.push(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }
  return { trigger, drain }
}

// 导出给测试：inbox-cache 的 TTL 必须严格小于它并留出一轮执行时间，重抄一遍常数的话改这里不会有任何测试变红
export const INBOX_REFRESH_MS = 30 * 60 * 1000
const INBOX_RETRY_BASE_MS = 5 * 60 * 1000
const INBOX_RETRY_MAX_MS = 60 * 60 * 1000
const DRAIN_TIMEOUT_MS = 10_000
export function createBackend(options: BackendOptions): Backend {
  const { configFile, staticRoot, version } = options
  const wantedPort = options.port ?? PORT
  // 默认允许回退：backend 是库，「什么时候可以换端口」是宿主的策略决定（desktop/src/main.ts
  // 按「显式端口 / 开发模式」关掉它）。测试里两种都要能构造，所以做成显式选项而不是内部推导
  const allowPortFallback = options.allowPortFallback ?? true
  const portStateFile = join(dirname(configFile), "port-state.json")
  // 实际绑定的端口。原端口绑不上时会回退（见 start()），窗口 URL、托盘的 rescan、同源白名单
  // 全都得按这个值走，不能各自按 wantedPort 推
  let boundPort = wantedPort

  if (!existsSync(configFile)) {
    saveConfig(configFile, DEFAULT_CONFIG)
    console.log(`[repo-radar] 已生成默认配置 / created default config: ${configFile}`)
  }

  // 落盘文件损坏时的日志。四个文件都能「当空继续跑」，但绝不能静默：打包之后日志是唯一的
  // 诊断面，而账本损坏的表现是「所有改过名的仓库标签一夜之间全没了」——没有这行的话，
  // 用户和维护者都无从判断到底发生了什么，只能怀疑应用把数据搞丢了
  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))
  const onCorrupt = (file: string) => (err: unknown) =>
    console.error(`[repo-radar] ${file} 已损坏，本次按空文件继续 / corrupt, continuing as empty: ${errText(err)}`)
  // 落盘失败时的日志。缺了它，症状会**推迟到下次启动**才出现：本进程内存里的内容仍然正确，
  // 界面上一切正常、日志里一个字都没有；重启之后才发现写了半天全没落到磁盘上。
  // consequence 是给用户的那半句「所以会怎样」——四个文件的后果不是一个量级，账本那条是
  // 用户数据丢失（改过名的仓库全部丢标签/收藏/归档/便签），另外三条只是下轮重算
  const onWriteError = (file: string, consequence: string) => (err: unknown) =>
    console.error(`[repo-radar] ${file} 写盘失败 / write failed（${consequence}）: ${errText(err)}`)
  const descCache = new DescCache(
    join(dirname(configFile), "github-desc.json"),
    onCorrupt("github-desc.json"),
    onWriteError("github-desc.json", "重启后需重新联网拉取 GitHub 描述"),
  )
  const inboxCache = new InboxCache(
    join(dirname(configFile), "github-inbox.json"),
    onCorrupt("github-inbox.json"),
    onWriteError("github-inbox.json", "重启后需重新联网拉取 PR/CI"),
  )
  const repoCache = new RepoCache(
    join(dirname(configFile), "repo-cache.json"),
    onCorrupt("repo-cache.json"),
    onWriteError("repo-cache.json", "重启后首轮重扫要付全价，功能不受影响"),
  )
  // 身份账本：仓库改名/移动后继续用老 id，config.json 里按 id 存的标签/收藏/归档/便签不受影响
  const identity = new IdentityLedger(
    join(dirname(configFile), "repo-identity.json"),
    (err) => console.error(`[repo-radar] repo-identity.json 读取失败 / identity ledger load failed: ${errText(err)}`),
    onWriteError("repo-identity.json", "本次运行期间改名/移动过的仓库，重启后会丢失标签/收藏/归档/便签"),
  )
  const store = new RepoStore(
    () => loadConfig(configFile),
    (id, url) => descCache.get(id, url),
    // 前端那份要带上累计新到达数（队列「已处理」水位靠它，见 inbox-cache.ts）；
    // 下面算通知差值时取的仍是 get()——那条链只该看 GitHub 原样返回的内容
    (id, url) => inboxCache.getWithArrivals(id, url),
    repoCache,
    identity,
  )
  const hub = new WsHub()

  // 事件缝：主进程要据此弹系统通知。刻意只暴露「变化」而不是整个 inbox 状态——
  // 消费方不需要知道全量，只需要知道「什么变了、从什么变成什么」
  const inboxEmitter = createInboxEmitter()

  // 有 GitHub 远程、且 stale 判定为真的补全目标。inbox 与描述两个补全器共用这一份筛选——
  // 之前各抄一份，改挑选逻辑（如 origin 优先）就得改两处，漏一处两边的数据就对不上同一个仓库
  function githubTargets(stale: (id: string, url: string) => boolean): { id: string; url: string; slug: string }[] {
    return store
      .list()
      .filter((r) => r.error === null && !r.archived)
      .map((r) => {
        const url = githubRemoteUrl(r.remotes) // 主机名精确匹配 + origin 优先，与前端跳转同一挑选逻辑
        return { id: r.id, url, slug: url ? githubSlug(url) : null }
      })
      .filter((t): t is { id: string; url: string; slug: string } => t.url !== undefined && t.slug !== null && stale(t.id, t.url))
  }

  // 后台补全 GitHub「等我的」：对有 GitHub 远程、缓存缺失/过期的仓库限流拉取 PR/issue/CI，写缓存后 redecorate + 广播。
  // 与描述补全同样只读联网、gh 未装则跳过；扫描后触发，另有定时刷新（这些比描述变得频繁）。
  // promise 链 + 共乘：调用时若已有「排队未开跑」的一轮就共乘它（force 标记在开跑时才读，先到的设置都算数），
  // 否则在链尾排新一轮——↻ 手动刷新即便赶上上一轮正在收尾也一定跑到强制轮、等到它真结束
  // （单飞 + pending 标记有收尾关窗期会假成功；不共乘的话 gh 未登录时每个触发都排完整一轮，积压无上界）。
  const inboxQueue = createSerialQueue<void>()
  const inboxRetries = new Map<string, { delay: number; retryAt: number }>()
  let inboxForce = false // 手动刷新：下一轮忽略 TTL，强制重拉全部 GitHub 仓库
  function enrichGithubInbox(): Promise<void> {
    return inboxQueue.share(async () => {
      const force = inboxForce
      inboxForce = false
      const repos = githubTargets(() => true)
      const groups = new Map<string, typeof repos>()
      for (const target of repos) {
        const slug = target.slug.toLowerCase()
        const existing = groups.get(slug)
        if (existing) existing.push(target)
        else groups.set(slug, [target])
      }
      for (const slug of inboxRetries.keys()) {
        if (!groups.has(slug)) inboxRetries.delete(slug)
      }
      const now = Date.now()
      const targets = [...groups].filter(([slug, copies]) =>
        force || ((inboxRetries.get(slug)?.retryAt ?? 0) <= now &&
          copies.some((t) => inboxCache.isStale(t.id, t.url))),
      )
      if (targets.length === 0) return
      if (!(await ghAvailable())) return
      const changes: InboxChange[] = []
      // 同一 GitHub 仓库只请求一次，各本地副本保留自己的到达计数。
      await mapLimit(targets, 4, async ([slug, copies]) => {
        const cached = copies.map((t) => inboxCache.get(t.id, t.url)).find((inbox) => inbox !== null)
        const inbox = await getGithubInbox(copies[0].slug, cached ?? undefined).catch(() => null)
        if (inbox === null) {
          const priorDelay = inboxRetries.get(slug)?.delay
          const delay = priorDelay === undefined ? INBOX_RETRY_BASE_MS : Math.min(priorDelay * 2, INBOX_RETRY_MAX_MS)
          inboxRetries.set(slug, { delay, retryAt: Date.now() + delay })
          return
        }
        inboxRetries.delete(slug)
        for (const t of copies) {
          try {
            const before = inboxCache.get(t.id, t.url)
            inboxCache.set(t.id, t.url, inbox)
            const updated = store.redecorate(t.id)
            if (updated) hub.broadcast("repo:updated", { repo: updated })
            if (!inboxEqual(before, inbox)) {
              changes.push({ repoId: t.id, name: updated?.displayName ?? updated?.name ?? t.id, slug: t.slug, before, after: inbox })
            }
          } catch {
            /* 单个本地副本失败不影响其它 */
          }
        }
      })
      inboxEmitter.emit(changes)
    })
  }

  // 后台补全 GitHub 描述：同上走串行队列 + 共乘；缓存 TTL 7 天，通常一轮即 no-op
  const descQueue = createSerialQueue<void>()
  function enrichDescriptions(): Promise<void> {
    return descQueue.share(async () => {
      const targets = githubTargets((id, url) => descCache.isStale(id, url))
      if (targets.length === 0) return // 全部命中缓存：连 gh --version 都不必 spawn
      if (!(await ghAvailable())) return
      await mapLimit(targets, 3, async (t) => {
        try {
          const res = await getGithubDescription(t.slug) // 显式 owner/repo，不依赖 cwd 默认远程
          if (res === null) return // 查询失败（未登录/网络）：不缓存，下次重试——别把失败落盘成「确认无描述」压 7 天
          descCache.set(t.id, t.url, res.description)
          const updated = store.redecorate(t.id)
          if (updated) hub.broadcast("repo:updated", { repo: updated })
        } catch {
          /* 单仓库失败不影响其它 */
        }
      })
    })
  }

  let lastScanAt: string | null = null // 最近一次全量扫描完成时刻（ISO）；启动扫描跑完才有值
  // force 由信号自己带，不再无条件 true。true 的那一类是「这棵树已经死了」（EMFILE/EIO/
  // FSEvents 失败、root 被删或改名，见 watch-filter.ts 的 watchTargetLost）——重建监听是
  // 唯一能救回它的动作，收下又扔掉的话那个 root 下的仓库会在进程余下的生命周期里静默冻结，
  // 且不受兜底重扫开关保护（用户可能就是关着它）。
  // false 的那一类是「事件丢了但句柄还活着」（缓冲区溢出、看见不认识的路径）：目标集合一个
  // 没变，重扫收尾走 applyRepos 就够——递归 root 的句柄本来就覆盖新出现的仓库，只需要把它
  // 补进归属表。此前两类共用 true，于是每分钟一次的溢出都要把整套句柄拆了重建，纯属白干，
  // 还会在拆建窗口里真的丢事件，反过来给下一轮重扫提供理由
  const structure = createStructureRescan({ rescan: (rebuild) => rescanAndWatch(rebuild) })
  const watcher = new RepoWatcher((id) => {
    evictRepoStats(id) // 仓库有变化，作废其热力图缓存，避免统计落后于实时状态
    void store
      .refreshOne(id)
      .then((repo) => {
        if (repo) hub.broadcast("repo:updated", { repo })
      })
      .catch((err) => {
        console.error(`[repo-radar] 监听刷新失败：${err instanceof Error ? err.message : String(err)}`)
      })
  }, structure.onStructureChanged)

  const worklogIndex = new WorklogIndex(join(dirname(configFile), "worklog-index.sqlite"))
  // 本地扫描与远程刷新分别计时。
  const automation = createAutomation({
    worklogIndex,
    configFile,
    watcher,
    listRepos: () => store.list(),
    rescan: () => rescanAndWatch(),
    refreshRemotes: () => refreshRemotes(),
  })

  function remoteRefreshAction(cfg: Config, id: string): "pull" | "fetch" | null {
    if (cfg.autoFetchMinutes === 0 || cfg.archived.includes(id)) return null
    return (cfg.autoPullOverrides[id] ?? cfg.autoPull) === true ? "pull" : "fetch"
  }

  let refreshingRemotes = false
  async function refreshRemotes(): Promise<void> {
    if (stopped !== null || refreshingRemotes) return
    refreshingRemotes = true
    try {
      const cfg = loadConfig(configFile)
      if (cfg.autoFetchMinutes === 0) return
      const targets = store.list().filter((r) => r.error === null && r.upstream !== null && !cfg.archived.includes(r.id))
      await trackPending(() => mapLimit(targets, 4, async (repo) => {
        const { branch } = repo
        if (stopped !== null || branch === null) return
        try {
          if (readWorktreeMarker(repo.path) !== worktreeMarkers.get(repo)) return
          const checked = await fetchConfig(repo.path)
          if (!checked) return
          await withRepoTarget(repo, async (path, gitDir) => {
            const action = () => stopped === null && store.get(repo.id)?.path === repo.path &&
                readWorktreeMarker(path) === worktreeMarkers.get(repo)
              ? remoteRefreshAction(loadConfig(configFile), repo.id)
              : null
            const planned = action()
            if (planned === null) return
            try {
              if (checked.branch !== branch || checked.tracking !== repo.upstream ||
                !repo.remotes.some(r => r.name === checked.remote && r.url === checked.url)) return
              if (planned === "pull" && (await fetchConfig(path))?.key !== checked.key) return
              const preview = planned === "pull" ? await previewPull(path, repo.id, checked.key) : null
              const review = preview && "revision" in preview ? preview : undefined
              if (preview && !action()) return
              const upstream = await fetchRemoteUpstream(path, branch, review, checked.key)
              if (review && upstream && await fastForwardUpstream(path, gitDir, repo, upstream, review, () => action() === "pull")) {
                evictRepoStats(repo.id)
              }
            } finally {
              const updated = await store.refreshOne(repo.id, { skipCache: true })
              if (updated) hub.broadcast("repo:updated", { repo: updated })
            }
          })
        } catch (err) {
          console.warn("[repo-radar] Remote refresh failed for", repo.path, err instanceof Error ? err.message : String(err))
        }
      }))
    } finally {
      refreshingRemotes = false
    }
  }

  // rebuildWatch：true 时收尾走 applyWatch（拆了重建句柄），false 时只走 applyRepos（纯 JS 改映射表）。
  // 由下面的 rescanScheduler 按 force 算出（经 pendingRebuild 迟读合并，见 createRescanScheduler
  // 顶部注释——不是简单地把某次调用的 force 原样传下来）。两者背后是同一个判断：磁盘状态是否
  // 可能已经变化到「监听目标本身」需要用新眼光看待，而不是仅仅「有几个仓库的字段变了」：
  //   - 结构变化/溢出信号（树可能已经死了，见 watch-filter.ts 的 watchTargetLost）、
  //     clone/新建项目（服务端自己刚在磁盘上添了一个新仓库）、启动时的第一轮 —— 都是 force=true，
  //     监听目标集合本身可能变了，必须重建才能把新目标纳入/把死掉的树救回来；
  //   - 周期定时器、手动点「重扫」—— force=false，大概率什么都没变，applyRepos 足够，
  //     这正是要消灭的「每 30 分钟无条件重建几千个句柄」那笔开销
  // 误把这两条路合并成一条的后果：要么结构变化时收不到重建（死掉的树永久冻结，见 automation.ts
  // 的 applyWatch 文档），要么每轮重扫都重建（监听收窄就白做了）
  async function doRescanAndWatch(rebuildWatch: boolean): Promise<RepoStatus[]> {
    const repos = await store.refreshAll((scanned, total) => hub.broadcast("scan:progress", { scanned, total }))
    if (rebuildWatch) {
      await automation.applyWatch(loadConfig(configFile).autoWatch, repos)
    } else {
      automation.applyRepos(repos)
    }
    const ids = new Set(repos.map((r) => r.id)) // 剪掉已不存在仓库的缓存条目，避免落盘缓存无界增长
    descCache.prune(ids)
    inboxCache.prune(ids)
    repoCache.prune(ids)
    // 账本的 30 天年龄护栏尤其要命：条目一剪，那批仓库回来时会被当成全新仓库，
    // 标签/收藏/归档全丢——正是要靠这道护栏消灭的行为。护栏在 JsonStore.pruneStale 里
    identity.prune(ids)
    // 扫描完成时刻：界面据此显示「上次扫描 …」。只在全量扫描后更新——文件监听的单仓库
    // refreshOne 不算「扫描」，把它算进来会让这个时间永远显示「刚刚」，等于没有信息量。
    // 放在 applyWatch/applyRepos 之后：前者抛错时整轮扫描算失败（POST /api/scan 返回 500，
    // 界面弹红条），此时绝不能已经广播过「扫描完成」，让顶栏同时显示「上次扫描 刚刚」
    clearStatsCache()
    lastScanAt = new Date().toISOString()
    automation.reposReady()
    // 带上完整仓库列表：定时兜底重扫没有任何人在等 HTTP 响应，只发时刻的话服务端 store
    // 更新了、界面却还停在旧数据——新增/删除的仓库根本不会出现或消失，而顶栏偏偏在说
    // 「刚扫过」。repo:updated 只能表达「某个仓库变了」，表达不了「这个仓库没了」。
    // 列表必须现取而不是用上面 refreshAll 返回的那份：rebuildWatch 时重建几百个监听要花
    // 好几秒，这窗口里 refreshOne 广播过的新状态若被扫描前的旧快照整份盖回去，看板会
    // 凭空回退且没有补救事件（watcher 正处冷却期）
    const current = store.list()
    hub.broadcast("scan:done", { at: lastScanAt, repos: current })
    void enrichDescriptions() // 后台补全 GitHub 描述，不阻塞扫描返回
    void enrichGithubInbox() // 后台补全 GitHub「等我的」（PR/issue/CI）
    return current
  }

  // 重扫链 + 按需共乘：进行中的一轮在开跑时就定死了扫描目标（roots/excludes/manualRepos 快照）——
  //   目标没变（重复点「重扫」）→ 共乘进行中的一轮：不排第二次全量扫描，等待不翻倍、进度条不倒退；
  //   目标变了（保存了新扫描目录）→ 链尾排新一轮：开跑时才读配置，新目录必然被扫到，不会被旧一轮静默吞掉；
  //   已排队未开跑的一轮任何触发都可共乘（它开跑时读到的配置一定是最新的，force 也一定是最新的
  //   合并结果，见 createRescanScheduler 顶部的注释）
  const scanTargets = (): string => {
    try {
      const cfg = loadConfig(configFile)
      return JSON.stringify({ roots: cfg.roots, excludes: cfg.excludes, manualRepos: cfg.manualRepos })
    } catch {
      return "config-unreadable" // 配置损坏：快照恒等 → 触发都共乘；真正的报错由扫描链的 catch 记日志
    }
  }
  // force：磁盘刚被服务端自己改过（clone/新建项目）——进行中的一轮可能在写盘前就扫过了目标父目录，
  // 共乘它会漏掉新仓库，必须排新一轮；已排队未开跑的一轮仍可共乘（它开跑时读到的磁盘状态是新的）。
  // 同一个 force 也决定 doRescanAndWatch 收尾是否重建监听句柄（见其上方注释）——force=true 的
  // 三种情况（结构变化/溢出、clone/新建项目、启动首轮）恰好都是「监听目标集合本身可能变了」，
  // 而 force=false 的周期定时器/手动重扫恰好是「大概率没变」，两个判断背后是同一件事，
  // 不必也不该为「要不要重建监听」再引入第二个独立参数。排队/共乘/force 的合并语义都在
  // createRescanScheduler 里，抽出来是因为它有个只在特定时序下才现身的缺陷类别
  const rescanScheduler = createRescanScheduler<RepoStatus[]>({ run: doRescanAndWatch, scanTargets })
  const rescanAndWatch = (force = false): Promise<RepoStatus[]> => rescanScheduler.trigger(force)

  // 手动刷新 GitHub「等我的」：先回可行动的原因（没装 gh / 没登录 / 没有 GitHub 仓库），
  // 再强制标记跑一轮（跳过 TTL），跑完再返回。检查都只发生在手动路径上，后台轮询不付这笔开销。
  const refreshInbox = async (): Promise<GithubRefreshResult> => {
    const blocker = await manualRefreshReason(githubTargets(() => true).length)
    if (blocker !== null) return { ok: false, reason: blocker }
    inboxForce = true
    await enrichGithubInbox()
    return { ok: true }
  }

  const app = createApi(store, configFile, {
    worklogIndex,
    hub,
    rescan: () => rescanAndWatch(),
    rescanFresh: () => rescanAndWatch(true),
    setWatch: automation.setWatch,
    setAutoScan: automation.setAutoScan,
    setWatchLimit: automation.setWatchLimit,
    applyConfig: automation.applyConfig,
    worklogStatus: automation.worklogStatus,
    exportWorklogNow: automation.exportWorklogNow,
    syncRepos: () => automation.applyRepos(store.list()),
    lastScanAt: () => lastScanAt,
    watchCoverage: () => automation.coverage(),
    refreshInbox,
    boundPort: () => boundPort,
    devOrigins: options.devOrigins ?? false,
    version,
    ...(options.extras ?? {}),
  })
  const websocketServer = new WebSocketServer({ noServer: true })

  const wsUpgrade = upgradeWebSocket(() => ({
    onOpen: (_evt, ws) => hub.add(ws),
    onClose: (_evt, ws) => hub.remove(ws),
  }))
  app.get("/ws", async (c, next) => {
    if (!originAllowed(c.req.header("origin"), boundPort, options.devOrigins ?? false)) return c.text("forbidden", 403)
    return wsUpgrade(c, next)
  })
  app.use("/*", diskStatic(staticRoot))

  let server: ReturnType<typeof serve> | null = null
  let intervalTimer: ReturnType<typeof setInterval> | null = null
  let stopped: Promise<void> | null = null

  /** 绑定端口。失败走返回值；绑定成功后的运行期 error 只记日志——文件描述符耗尽时
   *  服务器也会 emit error，绝不能因此把健康实例拆掉。
   *  端口 0 时实际端口由系统分配，只能从 listen 回调的 AddressInfo 里读 */
  function bindOnce(p: number): Promise<{ ok: true } | { ok: false; err: NodeJS.ErrnoException }> {
    return new Promise((resolve) => {
      let listening = false
      const s = serve({ fetch: app.fetch, port: p, hostname: "127.0.0.1", websocket: { server: websocketServer } }, (info) => {
        listening = true
        server = s
        boundPort = info.port
        resolve({ ok: true })
      })
      s.on("error", (err: NodeJS.ErrnoException) => {
        if (listening) console.error(`[repo-radar] 服务器错误 / server error: ${err.message}`)
        else resolve({ ok: false, err })
      })
    })
  }

  /**
   * 本次启动要依次尝试的端口。
   *
   * 不允许回退时只有一个候选——绑不上就如实失败。这不是保守，是因为「悄悄换个端口」在两种
   * 场景下会制造出更难查的故障：
   * - 用户显式设了 REPO_RADAR_PORT：那是对外承诺（书签、反向代理上游、脚本），换掉之后
   *   它们全部 ECONNREFUSED，而界面一切正常
   * - 开发模式：vite 的代理目标在配置加载时就定死了，后端换端口 = /api 全部 502、
   *   WebSocket 连不上，看板空白且没有任何报错
   * 记住的端口排在最前（见 port-state.ts）：origin 稳定比用上默认端口重要。
   */
  function portCandidateList(): number[] {
    if (!allowPortFallback) return [wantedPort]
    const ladder = portCandidates(wantedPort)
    const remembered = loadRememberedPort(portStateFile)
    if (remembered === null || remembered === wantedPort) return ladder
    return [...new Set([remembered, ...ladder])]
  }

  const shutdown = createShutdown({
    stopListening: () => void server?.close(),
    drainOps: () => drainRepoLocks(DRAIN_TIMEOUT_MS),
    pendingOps: pendingRepoOps,
    // 与仓库锁共用同一个超时口径：两笔等待都只在病态情况下才会走满，最坏情况相加也是有界的，
    // 而「退出时把在飞的那一轮重扫等完」正常只需几百毫秒
    drainRescans: () => rescanScheduler.drain(DRAIN_TIMEOUT_MS),
    // dispose 而不是 close：退出之后不再接受任何重新建立监听的请求，见 watcher.ts 的 dispose
    closeWatcher: () => watcher.dispose(),
    flushCaches: () => {
      worklogIndex.close()
      inboxCache.flush()
      repoCache.flush() // 防抖窗口 1s：硬退会丢最后一轮缓存写入，下次启动白白付一轮全价
      // 账本丢一轮写入的代价比缓存大得多：本轮认领/铸造的结果没落盘，下次启动这些仓库
      // 会按新路径重新铸造 id，标签/收藏/归档当场对不上
      identity.flush()
    },
    closeConnections: () => (server as { closeAllConnections?: () => void } | null)?.closeAllConnections?.(),
    log: (m) => console.log(m),
  })

  return {
    get port() {
      return boundPort
    },
    onInboxChanged(listener) {
      inboxEmitter.subscribe(listener)
    },
    async start() {
      const candidates = portCandidateList()
      let bound = await bindOnce(candidates[0])
      if (!bound.ok && bound.err.code === "EADDRINUSE") {
        // 上一个实例刚退出时端口可能还在释放中（「退出 → 立刻重开」是常见动作）。
        // 等一拍再抢一次；仍失败才是真的被别的程序占着
        await new Promise((r) => setTimeout(r, 300))
        bound = await bindOnce(candidates[0])
      }
      // 顺着阶梯换。tried 必须跟着走：日志里报错的端口如果永远是第一个候选，第二跳之后就在
      // 说谎——「17420 绑不上，改试 19420」会让照着日志去查 excludedportrange 的人永远
      // 不知道 18420 也被占了，然后手动设成 18420 再失败一次
      let tried = candidates[0]
      for (const alt of candidates.slice(1)) {
        if (bound.ok || !isPortUnavailable(bound.err)) break
        console.warn(
          `[repo-radar] 端口 ${tried} 无法绑定（${bound.err.code}），改试 ${alt === 0 ? "系统分配的端口" : alt} / port unavailable, trying next`,
        )
        bound = await bindOnce(alt)
        tried = alt
      }
      if (!bound.ok) throw bound.err
      if (boundPort !== wantedPort) {
        // 两种情况都不是 wantedPort，但原因完全不同，日志不能混为一谈：沿用记住的端口时
        // wantedPort 往往是空着的，写「原 X 不可用」就是在说假话，会把照着日志排查端口占用的人带偏
        const reason =
          boundPort === candidates[0]
            ? `沿用上次记住的端口 / reusing remembered port`
            : `原 ${wantedPort} 不可用 / ${wantedPort} unavailable`
        console.log(`[repo-radar] 使用端口 ${boundPort}（${reason}）`)
        saveRememberedPort(portStateFile, boundPort) // origin 稳定优先，见 port-state.ts
      } else {
        forgetRememberedPort(portStateFile) // 用回了原端口，别把一次偶发冲突永久固化
      }

      intervalTimer = setInterval(() => void enrichGithubInbox(), INBOX_REFRESH_MS)

      // 启动扫描失败时，定时重扫仍可重试。
      let cfg = DEFAULT_CONFIG
      try {
        cfg = loadConfig(configFile)
      } catch (err) {
        console.error(`[repo-radar] 配置读取失败，本次按默认设置运行: ${err instanceof Error ? err.message : String(err)}`)
      }
      automation.start(cfg)

      // 不做遗留 clone 临时目录的启动清扫——见 scaffold.ts 顶部 CLONE_TMP_PREFIX 注释：
      // 这类残骸点号开头、scanner 本就忽略、界面上看不见，出现条件也苛刻，不值得为它
      // 维护一整套跨进程账本机制

      // force=true：进程刚起、watcher 里还没有任何句柄，必须让这一轮走 applyWatch 才能真正
      // 建立监听——若按 force=false 的默认值走，收尾会是 applyRepos（只改映射表，不建句柄），
      // 而此后所有周期重扫也是 applyRepos，等于这个进程自始至终一个监听句柄都不会建立
      rescanAndWatch(true)
        .then((repos) => console.log(`[repo-radar] 启动扫描完成：${repos.length} 个仓库 / startup scan done: ${repos.length} repos`))
        .catch((err) => console.error(`[repo-radar] 启动扫描失败: ${err instanceof Error ? err.message : String(err)}`))
    },
    stop() {
      // 幂等：托盘退出、窗口关闭、系统关机可能同时到达
      if (stopped === null) {
        stopped = (async () => {
          if (intervalTimer) clearInterval(intervalTimer)
          structure.stop() // 退出后不该再排一轮重扫
          automation.stop()
          inboxEmitter.clear() // 之前只增不减：同一进程反复 start/stop 会让订阅者无界增长，退出后也不该再收晚到的回调
          await shutdown("backend.stop")
        })()
      }
      return stopped
    },
  }
}
