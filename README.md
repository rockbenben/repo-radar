# repo-radar

A local dashboard that watches all your Git repos and shows you which ones need you.

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE) [![365 Open Source Plan #027](https://img.shields.io/badge/365%20Open%20Source%20Plan-%23027-1f6feb)](https://github.com/rockbenben/365opensource)

[⬇ Download for Windows · macOS · Linux](https://github.com/rockbenben/repo-radar/releases/latest)

<details>
<summary>🌐 Languages</summary>

**English** · [简体中文](README.zh.md) · [繁體中文](docs/i18n/README.zh-Hant.md) · [日本語](docs/i18n/README.ja.md) · [한국어](docs/i18n/README.ko.md) · [Español](docs/i18n/README.es.md) · [Français](docs/i18n/README.fr.md) · [Deutsch](docs/i18n/README.de.md) · [Português](docs/i18n/README.pt.md) · [Русский](docs/i18n/README.ru.md) · [Italiano](docs/i18n/README.it.md) · [العربية](docs/i18n/README.ar.md) · [हिन्दी](docs/i18n/README.hi.md) · [বাংলা](docs/i18n/README.bn.md) · [ไทย](docs/i18n/README.th.md) · [Türkçe](docs/i18n/README.tr.md) · [Tiếng Việt](docs/i18n/README.vi.md) · [Bahasa Indonesia](docs/i18n/README.id.md)

</details>

<p align="center">
  <img src="docs/images/board-en.jpg" width="900" alt="repo·radar board: alert lamps across the top, a Needs action queue, and one card per repo with branch, working-tree state and one-click editor / terminal / folder" />
</p>

You have more Git repos than you can keep track of by hand. repo-radar watches all of them and shows you the few that need you now — so the rest stay off your mind.

It surfaces what you'd otherwise forget to check:

- **Work left unfinished** — uncommitted, unpushed or stashed changes, flagged before you lose them.
- **GitHub waiting on you** — open PRs, issues and failing CI, read through your own logged-in `gh`.
- **Projects going stale** — untouched too long, or overdue to ship.
- **Repos you've lost track of** — all of them on one screen, searchable, one click to open.

Whatever needs action rises to the top as a queue, one item per repo, ranked by urgency. Dismiss with ✓ and it stays gone until something actually changes — one exception: a dismissed stash comes back after 30 days, so a stash you truly forgot can't disappear for good.

## Supported

| Area | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Install | `.exe` installer | `.dmg` | `.AppImage` |
| Closing the window | drops to tray | drops to tray | quits — use **Launch at login** to keep it resident |
| Watching for changes | covers every repo under a scan directory | same | covers up to 200 repos — favorites first, then most recently active (raise or lift the cap in settings) |

**macOS 13 (Ventura) or newer** is required: Electron 44 dropped macOS 12, and this build ships Electron 45.

Everything runs on your machine and uses the `git` you already have — no account, no telemetry, nothing uploaded. The GitHub column (PRs, issues, CI) is optional and reads through the [`gh` CLI](https://cli.github.com/) you're already logged into; skip it and the rest still works.

## Install

Grab your platform's file from [Releases](https://github.com/rockbenben/repo-radar/releases) — no Node.js needed. The app isn't code-signed, so each OS warns on first run:

- **Windows** — on the SmartScreen prompt click *More info → Run anyway*.
- **macOS** — right-click → Open the first time. If macOS calls it damaged: `xattr -cr /Applications/repo-radar.app`.
- **Linux** — `chmod +x repo-radar-*.AppImage` first.

Rather not trust a binary? [Build it yourself](docs/development.md) — it's `npm install && npm start`.

On first launch click **Add scan directories** and point it at the folder your repos live *under* — `~/Projects`, not each repo one by one. It looks up to 6 levels down for anything containing a `.git`, and the board fills in. No JSON, no restart.

## The board

One card per repo — health color, branch, working-tree breakdown, ahead/behind, last commit, tags — with one-click **editor / terminal / folder**.

- **Find it** — search, or filter by language, `#tag` or signal lamp. ⌘/Ctrl-K opens a launcher.
- **Save a view** — any filter + sort + grouping, named and reusable.
- **Act in batches** — fetch / pull / push across selected repos, or run one shell command in all of them. One repo failing never stops the rest.
- **Work in place** — stage individual files, review side-by-side diffs, commit, switch or merge branches, and check GitHub PRs, issues and CI in the detail panel.
- **Single and batch fetches** — review the remote, branch mappings and commit IDs. If the configuration or a reviewed tracking branch changes, that repository is skipped. Fetch leaves local branches, tags and stale tracking branches alone.
- **Single and batch pulls** — review the live upstream branch and both commit IDs. Each repository fast-forwards only to the reviewed commit. If either branch, commit or remote changes, the app skips that repository and continues with the others.
- **Single and batch pushes** — review each local branch, full commit ID and remote destination branch. If a commit or destination changes while queued, that repository is skipped and the rest continue.
- **Commit and push** — push the exact new commit to a single destination branch. If the branch, commit ID or destination changes, or the destination is ambiguous, the app keeps the local commit and skips the push.
- **Preview merges** — divergent branches default to manual review. When a conflict-free preview is available, select **Merge and commit** to commit it automatically. If a hook changes the proposed commit, the merge stays pending for review.
- **Resolve conflicts** — switch between files, keep either side or both per hunk, edit the result and preview it. Choose a side across multiple files, including binary and modify/delete conflicts.
- **Start & move repos** — **+ New** creates a repo and puts it straight on the board; manifest export / import moves your repo list — paths, remotes, groups, tags — to another machine. Repos already under a scan directory are counted as already tracked on import rather than added again.

The lamps along the top are the alert types — no remote, detached HEAD, unpushed, uncommitted, behind, stashed. Switch off the ones you don't care about in ⚙ Settings.

Two more tabs: **Stats** (year-long commit heatmap, most and least active) and **Worklog** (filter commits by author and copy a date range as a Markdown weekly report; your last range and author are remembered, and an author filter that hides every commit says so).

A dark instrument-cockpit theme, localized into 18 languages, with text contrast tuned to WCAG AA in both light and dark.

## Staying current

The default is a 30-minute rescan plus the toolbar's manual rescan. The board shows the local Git state as soon as the scan completes.

File-watch auto-scan is **off by default** and opt-in from settings. It's local-only too, but with several projects building at once the kernel notification buffer overflows constantly, and an overflow means events we can no longer trust — the only safe answer is another rescan, rate-limited with exponential backoff to at most one per 30 minutes. Still too high a standing price for a glance-at-what-changed tool. Turn it on and new, deleted or renamed repos show up within seconds.

Rename or move a repo and it keeps its tags, star, archive state and notes. repo-radar recognises a repo by what's inside it, not by where it sits, so a moved folder is still the same project rather than a new one.

Full scans read local Git state. Set a separate **Remote refresh interval (minutes)** to keep upstream information current while you work. **Auto-pull** can also fast-forward clean branches after a scheduled refresh. Repository details let you override auto-pull for that repository.

The GitHub column uses the local `gh` CLI to query PRs, issues and CI. A background check runs every 30 minutes and after a rescan. It queries repositories with missing results or results last refreshed more than 28 minutes ago. Local copies of the same GitHub repository share a query each round. Failed queries keep the previous result and back off. The panel's manual refresh can retry immediately and reports when `gh` is missing or not logged in.

## Runs quietly in the background

Closing the window drops repo-radar to the tray **on Windows and macOS**, so rescans, watching and GitHub alerts keep running; on Linux it quits, because there is no dependable tray there. On Windows and Linux a click on the tray icon brings the board back; on macOS the icon opens its menu, where that is the first entry — and where Quit lives on every platform.

Quitting waits up to 10 seconds for git work already in flight — a batch pull, a stash drop — so nothing is cut mid-write and leaves a stale `.git/index.lock` behind. If that isn't enough it exits anyway and says so in the log.

Turn on **Launch at login** and it starts headless with your session. Optional desktop notifications fire only when something *new* reaches your GitHub "waiting on me" — a PR, issue or failing CI, never on first load.

## Configuration

Scan directories, excluded folders and the open commands are editable in ⚙ Settings → Scanning & open commands. The rest of your settings live in `~/.repo-radar/config.json`, which you rarely need to open — pure display choices (saved views, theme, language, the activity log, the Worklog date range and author filter) live in browser storage instead. The [configuration reference](docs/configuration.md) has the full field list, the cache files beside it, and the environment variables for running a second instance.

## Known limits

- **In-app updates are opt-in, never forced.** The startup check is off by default; when you turn it on it only asks GitHub for the latest version. Downloading and installing each need your confirmation. macOS builds stay manual until signing lands — grab the new installer from Releases.
- **A move that slips past the recognizing scan gets a hint, not a silent loss.** When the automatic match misses, the fresh card offers *"likely a moved copy of the old path"* — click **Migrate** and the tags, star and notes follow it. It only fires for repos scanned at least once on this build (the ledger needs to have seen their remote), and never for a destination you haven't added as a scan directory.
- **Linux has no dependable tray**, so closing the window quits instead of minimizing.
- **Repos you added one by one, outside a scan directory, aren't recognised that way** — move one and you point it at the new path yourself.
- **Discarding changes leaves submodules and nested git repos alone**, and says so rather than reporting a clean sweep.

## About the 365 Open Source Plan

Project **#027** of the [365 Open Source Plan](https://github.com/rockbenben/365opensource) — one person + AI, 300+ open-source projects in a year.

[Submit your idea →](https://365.aishort.top/) · [Discord](https://discord.gg/PZTQfJ4GjX) · [Telegram](https://t.me/aishort_top)
