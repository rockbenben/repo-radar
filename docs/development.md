# Development

```bash
npm install     # Node 22.13+ on the 22.x line, or Node 24+ (CI runs Node 26 Active LTS)
npm run dev     # starts the app after Vite binds 127.0.0.1:5173
npm test        # server + web + desktop test suites and typechecks
npm run lint    # biome check (lint + import order; no code formatting)
npm run check:workflows # check workflow shell blocks syntax with bash -n
npm run bench   # scan-concurrency benchmark on synthetic repos (a few minutes)
npm run pack    # package unpacked desktop app into dist-electron/
npm run dist    # build installers and packages into dist-electron/
```

## Stack

Electron shell + Node + Hono (all git via `spawn`, zero native deps) + Vite / React 19 / antd 6,
with chokidar + WebSocket for live updates.

The Hono server runs inside Electron's main process and the window loads it over `127.0.0.1`, so the
UI is plain HTTP + WebSocket — exactly what it would be in a browser. That is also why the API
validates the `Origin` header on every request: the only defence against another local page driving
your git repos.

## Layout

| Path | What lives there |
| --- | --- |
| `server/` | Hono API, git plumbing, scanner, file watcher, GitHub (`gh`) integration |
| `web/` | React board, detail panel, settings, 18-language i18n |
| `desktop/` | Electron main process: window, tray, autostart, graceful quit |
| `scripts/` | app and tray icons, scan and worklog benchmarks |

The build helpers live where they run from: `desktop/scripts/` (dev launch) and `build/` (installer
script), not the root `scripts/`.

## Benchmarks

`npm run bench` builds a throwaway set of git repos under the temp dir (300 by default, one in six
dirty) and times the cold scan path — `getRepoCore` → fingerprint → `getRepoHeavy` — at several
`mapLimit` concurrency levels, alternating pass order so file-cache warming can't favour one level.
It bundles the real `server/src` modules with esbuild rather than reimplementing them, so the
numbers describe the shipped code; flags: `--repos`, `--levels`, `--rounds`, `--keep`.

Measure concurrency this way, not by launching the app: the tray build is single-instance, the port
can move, and the startup scan interleaves with manual rescans, which makes any wall-clock read from
outside the process unreliable.

### Measure full scans

```bash
npm run bench --silent -- --store --repos=60 --rounds=1 > scan.json
```

Use `--repos=300` or `--repos=1000` for larger runs. Each round starts with an empty cache
and identity ledger. The script times `RepoStore.refreshAll()` on clean repositories, repeats
with a warm cache, then changes one repository, 1%, 10%, and 100% of them. It also adds,
removes, and renames repositories. The final case skips the single-repository notification
and verifies that a full scan recovers the change. It does not start the OS watcher.
Each sample reports elapsed milliseconds, Git processes, cache hits and misses, and memory.
The script checks paths, dirty counts, errors, and identity after a rename.

### Compare worklog queries

```bash
npm run bench:worklog --silent -- --repo=. --since=2025-01-01 --until=2026-12-15 --rounds=10 --rebuilds=10 > real.json
npm run bench:worklog --silent -- --repos=3 --commits=10000 --since=2026-11-16 --until=2026-12-15 --rounds=10 --rebuilds=10 > synthetic.json
```

Repeat `--repo=PATH` to read more local repositories. Keep their refs and config stable.
Both modes use temporary databases and remove them on exit. Set `--rebuilds` to repeat
first use with a new database in the same Node process. It defaults to one. The synthetic
mode also adds one commit to the first repository per update. Each update must start
exactly one Git process to read that repository's history.

Each pair compares the serialized responses byte for byte. The timer includes Git checks,
identity lookup, and JSON serialization. HTTP and rendering are outside the timer.
`cold` includes the first index build. `reopen` reads the saved database. Warm queries
alternate order for the whole interval and its last day. Compare `builds` and `updates`
separately from warm reads. Inspect `commits`, `failed`, and `spawns` before comparing
median and p95. Use a nonempty window with no failures for
speed claims. A 100× improvement requires an indexed median at most 1% of the baseline.
The report leaves `speedup` and `meets100x` null for fewer than ten rounds, empty results,
partial results, or warm queries that start any Git process. `zeroGit` checks all pairs.
With `--commits=50001`, the full window should report partial coverage for each repository.

Add `--profile=100` to the real repository command for a separate breakdown after
the timed pairs. Both windows must contain complete, nonempty results. The profiler
checks JSON equality and zero Git processes on every iteration. `profile.full.ms`
and `profile.narrow.ms` are cumulative times for freshness checks (`prepare`),
verified range reads including parsing (`read`), other query work including identity,
and serialization. Divide by `runs` for means. `nestedFs` counts and times synchronous
filesystem calls already included in those totals. `asyncReads` counts overlapping
file reads. `cpuMicros` includes the profiler and equality checks for the entire loop.
`memoryBefore` and `memoryAfter` are process snapshots in bytes, affected by garbage
collection and allocator reuse. They cannot isolate retained cache memory.
Use the alternating pairs above for speedups, since consecutive hot
queries can run faster than queries interleaved with Git.

To isolate new-process costs, alternate the default command with the same command
plus `--baseline-first` in separate Node processes. This reverses the build order
without changing the warm pairs. Compare the first operation in each process
(`cold.indexed.ms` by default and `cold.baseline.ms` with the flag). Use
`--rounds=1 --rebuilds=1` for this diagnostic only.

The in-memory range cache holds up to 16 complete SQLite results, each limited to
512 rows and 131072 characters of source text. Every request still checks Git
metadata and configuration contents. A change to the history fingerprint, repository
name or date range prevents reuse. Unsupported layouts fall back to Git.

## Tests

`npm test` runs three suites plus typechecks and release asset fixture tests. CI runs `npm run lint`,
`npm run check:workflows`, `npm test` and the build on Windows, macOS and Linux. The server suite drives
real `git` and the real file watching APIs, so it is run on all three — they behave differently enough
(paths and CRLF, FSEvents delivering events after a handle closes, inotify limits) that passing on one says
little about the others.

All three suites run on Node 26 in CI. Development startup requires port 5173 to be free.
Dead code checks run with `npx knip` (`knip.json` configures binary exceptions and desktop entry points).
Release targets consistency is checked with `node scripts/check-release-config.mjs`.

## Releases

Choose a stable version and push its tag, such as `v1.5.4`, on a commit that has passed CI.
The release workflow verifies the tag and injects its version into each build checkout.
Once all packages and update manifests pass validation, it uploads the assets to a draft,
checks their remote digests, and publishes the release. The first or a newer stable release
becomes Latest.

Retry failed jobs on the original run or use `gh workflow run release.yml --ref vX.Y.Z`.
The workflow can reuse a failed draft. Use a new version for corrections to a published release.

Windows x64 and ARM64 share one NSIS installer and updater manifest. Both Linux AppImage architectures have separate updater manifests. The two macOS DMGs use
manual updates. Release notes include download and signing information for the shipped packages.
