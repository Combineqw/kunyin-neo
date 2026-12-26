# KUNYIN Neo 开发交接手册

更新时间 2026-12-19（Asia/Singapore）

本页保留 M105 及之前的历史记录，M107 见下方 2026-12-19 条目。当前代码和发布状态见 [Alpha 7 交接方案](./docs/ALPHA_7_HANDOFF.md)。

> 第一次接手、要从零把项目跑起来，先看 `CODEX_HANDOFF.md`（代码地图、必懂机制、守卫脚本与负向对照的做法、常见任务配方）。本文件是逐批事实记录与决策依据，遇到「为什么这么改」再回来查。

## 当前基线

- 分支：`master`
- 本次接手前历史工程基线为 M92（`ed74b84` 装、启、卸补测记档）。接手 HEAD 为 `c42ffa62343b3426e47957e9c54e33eb1995a962`。M93–M105 在工作区，实际 HEAD 和变更用 Git 查询。
- 2026-12-19 当前 HEAD 仍为 `c42ffa6`（`docs: 说明源码归档的 Windows 换行校验`）；M107 在工作区未提交。迁移计划（M107–M110）见本地 `docs/RUST_MIGRATION_GAPLESS_PLAN.md`（`docs/` 被 `.gitignore` 忽略）。
- 产品版本：`1.1.0`
- M93–M98 历史记录见报告 §4.42–§4.47。M99–M105 的实现与验证见下方日期条目。
- 远端：`https://github.com/Combineqw/kunyin-neo.git`（**当前工作副本未配置 remote**，`git remote -v` 为空，提交只在本机、无法推送）
- 当前交付技术栈：Electron + Vue 3 + TypeScript；共享 Rust 核心经 N-API 接入。`aurora-app` 为 Win32/GDI 原生壳实验，`src-tauri` 为另一条验证路线；两者均未达到完整产品替代。
- 当前路线为 Electron 产品交付、共享 Rust 核心迁移和按功能同步上游。[功能与性能开发方案](./RUST_UI_DEVELOPMENT_PLAN.md)

## 2026-12-26 MR-06 流式协议状态机进 Rust（工作区）

- Rust `aurora-audio::stream_plan`（新，6 单测）+ N-API 18 导出（`crates/aurora-native/src/stream_plan_bridge.rs`）：`kunyin://` 注册表 LRU（64 条、命中 touch、淘汰回调）、本地 Range/文件计划、上游请求/重试（超时升 https + 清 DNS）/响应归一（206 缺 CR 降 200、忽略 Range 起点归零）、预取资格、AV3A 门控与汽水 CENC MP4 box/分块区间与补丁计划。`bridge.ts` / `bridge-runtime.js` 双写包装。`.node` 14,706,688 B，sha256 `27e43d27baf86b825ae08f897963087ca289eb9ef7b4b4db8cdf8e8243a52602`。
- `src/main/audio/protocol.ts` 只保留 `protocol.handle`、网络流、文件流、解密流与原生会话句柄，纯计算与状态决策优先走 Rust（回退保留），开关 `KUNYIN_LEGACY_STREAM_JS=1` / `KUNYIN_STREAM_STRICT_NATIVE=1`（互斥）在 `src/main/audio/stream-dispatch.js`。
- 验证：`npm run test:stream-native` 8/8，`audio-range` 36/36、`audio-upstream` 27/27（回退路径）、`native-remote` 14/14 通过；NC-186（`work/nc-186/run.mjs`）真实源文件改坏 → 7/1 退出 1 → 还原 8/0，sha256 `2c7600453359751abf3263b66e74e9b2dfcee6e31066bf1c43b3c8016d30f91f` 一致。`aurora-audio` test 101 passed；`npm run verify` 退出 0（`work/verify-mr06.log`）。
- 严格 Rust 覆盖率 **22/36 ≈ 61%**（A3 ✔，达成计划核心 61% 目标）。GitHub `desktop-v1.2.0-alpha.13` Release 安装包仍是 MR-05 完成时构建包（不含 MR-06，版本仍 `1.2.0-alpha.13`，未提交）。

## 2026-12-26 MR-05 下载命名/整专归组规则与队列/分段计划进 Rust（工作区）

- Rust `aurora-core::download` 扩展 `naming.rs` 与 `queue.rs`：非法字符净化与 `paths.sanitize` 对齐、上游 v1.1.4 整专命名模板（占位符/空括号清理/群星折叠/180B 截断）与音频摘要（部分非无损/最高位深采样率/格式优先级）、多碟目录名、母带扩展名修复（酷狗 `viper_master` 与 QQ 超分 `master` 存 `.flac`）、队列调度挑选、pause/resume/retry 状态补丁、重启任务恢复与分段区间计划。`download_bridge.rs` 导出 12 个 N-API，双桥同步包装。`.node` 14,498,304 B，sha256 `bfe2331f373840aea71fad042476e6feb407f7f874a239955566eb5fbd437e00`。
- 主进程：`paths.ts` `sanitize` 走原生（保留 `sanitizeLegacy`）；`manager.ts` 的命名/扩展名/调度/状态补丁/加载恢复/分段判定走原生计划 + 本地回退（保留全部静态守卫锚点），新增导出 `buildAlbumFolderName`；`segmented.ts` 区间走 Rust。开关 `KUNYIN_LEGACY_DOWNLOAD_JS=1` / `KUNYIN_DOWNLOAD_STRICT_NATIVE=1`（互斥）在 `src/main/modules/download/dispatch.js`。
- 验证：`npm run test:download-native` 8/8（上游 1.1.4 bundle 原版函数 oracle 8,400 组对拍零差异；本机 Range HTTP 下生产 manager.ts legacy vs Rust 落盘 sha256 与 trace 零差异且插桩确认 Rust 计划被调用），`download-decrypt-failure` 31/31（回退路径）与 `download-manager-invariants` / `native-core-safety` / `audit-fixes` 全过。NC-185（`work/nc-185/run.mjs`）真实源文件改坏 → 5/3 退出 1 → 还原 8/0，sha256 `cdae81cfdcfa2a3068959e743325218835d2358bd4b0f4c9d209ae50bfe344df` 一致。
- 门禁：`npm run verify` 退出 0（`work/verify-mr05.log`）；严格 Rust 覆盖率 **21/36 ≈ 58%**（D3 ✔）。未做：R-05 的下载页整专卡片 UI 与默认设置表新增项、R-06（本地列表自动刷新，上游依赖本仓库尚无的 `provider.refreshSongs` 接口，不硬塞假实现）。版本仍 `1.2.0-alpha.13`，未提交、未重建安装包。

## 2026-12-26 MR-04 同步列表桥与编解码进 Rust（工作区）

- Rust `aurora-core::sync` 扩展 `codec / crypto / rpc / list / js`：四源歌曲编解码、MD5/AES-128-ECB/gzip（32 MiB 上限）、RPC 帧编解码、`buildListData` 组装与 `applyListData` / 11 类远端动作的纯计划输出（模拟 `store.*Direct` 与合成 storageId 后给出原语操作序列）。`aurora-native/src/sync_bridge.rs` 导出 17 个 `sync*` N-API；`bridge.ts` / `bridge-runtime.js` 双写，缺导出返回 null、错误透传。`.node` 14,338,048 B，sha256 `5c7602e52269a8831c709bdb11d3f1e1d249a5068b31e9004b645bff85cda18e`。
- 主进程：`codec.ts` 497→36 行薄转发（参考回退在 `codec-legacy.ts`）；`crypto.ts`（RSA 仍用 Node OpenSSL）与 `rpc.ts` 纯计算走 Rust；`listBridge.ts` 688→516 行，只保留握手/看门狗/重试状态机与 Rust 计划原语执行（TS 回退在 `list-ops-legacy.js`）；开关 `KUNYIN_LEGACY_SYNC_JS=1`（回退）与 `KUNYIN_SYNC_STRICT_NATIVE=1`（严格，缺导出抛错）互斥，集中在 `native-dispatch.js`（纯 JS，避免受限加载守卫白名单问题）。m101、backup-lx、backup-write-failure 仅在白名单末尾追加 `codec-legacy.ts`。
- 验证：`npm run test:sync-native` 10/10（codec 300 组随机逐字节对拍、crypto/RPC 对拍、生产桥 legacy vs Rust trace + warnings + 全表 dump 零差异、开关矩阵、无模块全 null、自动化 NC-184），`npm run test:sync-e2e` 在本机按 LX v4 协议起的临时服务端上完成 CDK + RSA-OAEP-SHA1 握手、AES token WS、服务端推歌入收藏、会话重连与列表/MD5 拉取。NC-184（`work/nc-184/run.mjs`）改坏 `native-dispatch.js` → 7/3 退出 1 → 还原 10/0，sha256 `df5aa802df292fb0cc4c9383befc106685c7ba64bb91e82035c9cb3233dbd685` 一致。
- 门禁：Rust fmt / clippy `-D warnings` / `aurora-core` test（118 passed）通过，`npm run verify` 退出 0（`work/verify-mr04.log`）。严格 Rust 覆盖率更新为 **20/36 ≈ 56%**（D1/D2 ✔）；版本仍 `1.2.0-alpha.13`，未重建安装包、未提交。

## 2026-12-26 MR-03 曲库写入全量 Rust 化 + 搜索索引原生快照 + 播放记录写入（工作区）

- Rust `aurora-library::live_commands`（新）：`execute_live_command` 32 个 op 的 JSON 信封分发（错误文案与 JS 逐字一致）+ `begin_live_session/finish_live_session` 事务会话 + 写连接池化（WAL 下 `synchronous=NORMAL`）+ `close_live_connections`；`snapshot_live_library_index` 只读源库经 backup 复制到临时快照再建 v11 FTS，源库保持 v9；`Cargo.toml` rusqlite 增 `backup`。`npm run native:build` 退出 0，`.node` 13,923,328 B、sha256 `3fa8fa18c9ab707e3de74db8110eab1da9899aebee1d3e871b20499444dab12e`，6 个新导出（`executeLiveLibraryWrite / beginLiveLibraryWrite / commitLiveLibraryWrite / rollbackLiveLibraryWrite / closeLiveLibraryConnections / snapshotLiveLibraryIndex`）。
- 主进程：`bridge.ts`/`bridge-runtime.js` 透传；`store/library-live.ts` 写入调度与开关（`KUNYIN_LEGACY_SQLITE=1` 回退、`KUNYIN_LIBRARY_STRICT_NATIVE=1` 禁止回退、二者互斥）；`store/library.ts` 所有同步写走 Rust（旧 better-sqlite3 体保留为回退）、`runLibraryBatch`；`store/library-index.ts` 原生快照优先；`store/playlog.ts` 原生记录/清空；`modules/backup/index.ts` 改用 `runLibraryBatch`；`store/db.ts` `closeDb()` 释放池化句柄。
- 守卫 `scripts/library-write-tests.mjs`（`npm run test:library-write`，挂入 `test:safety`）14/14：同库副本 legacy vs Rust 145 步逐项对账 + 全表 diff 零差异、严格/回退开关 7 探针、bridge-runtime 无原生回退、真实会话/快照/关闭句柄（同进程对照：持有连接不可删库目录 → 关闭钩子后可删 → 不调用仍被占用）、C4 原生快照、自动化 NC-183（隔离夹具）；`scripts/library-write-bench.mjs`（`npm run test:library-write-bench`）10 万首样本 8 项 p95：批量 0.33x、播放记录 0.42x、批量补全 0.39x、批次 0.69x、排序 0.49x、单条 1.31x、异步批量 0.95x、直写 0.90x；C4 快照中位 1,047 ms。
- NC-183（`work/nc-183/run.mjs`，隔离夹具 `work/nc-183/iso`）：让隔离副本 `library-live.ts` 恒回退 → 8 通过 6 失败退出 1；还原 14/0 退出 0；live sha256 `a90e77b9d1f96349bae33020b708de621bc6b368d29fa0e2063b962e6d9c31f5` 未变。
- 实机冒烟：隔离 profile `work/bugfix-probe/mr03-qa-profile` + `mr03-qa-launcher.cjs`（只读观测钩子）+ `mr03-e2e.mjs`/`mr03-e2e-async.mjs`（端口 9347）全链路通过，原生钩子记录 12 次 `executeLiveLibraryWrite` 与 `snapshotLiveLibraryIndex` [6,6,6] 零错误。
- 门禁：aurora-library / aurora-native `cargo fmt --check`、`cargo clippy --offline --all-targets -- -D warnings`、`cargo test --offline`（20 passed）通过；`npm run verify` 退出 0（`work/bugfix-probe/verify-mr03.log`）；`scripts/playlist-track-replacement-tests.mjs` 原生/legacy 两模式通过（暴露并修复池化连接让 Windows 删除库文件 EBUSY 的回归 → `closeLiveLibraryConnections`）。
- 未做/边界：better-sqlite3 未移除（严格开关已就位）；同步读路径（`getPlaylists/queryPlaylistSongs` 同步版）仍在 JS；`db.ts` 建库/迁移未进 Rust；安装包未重建（版本仍 1.2.0-alpha.13）；改动未提交。计划 `docs/RUST_MIUIX_SYNC_PLAN.md` 进度更新为 **18 / 36 = 50%**。

## 2026-12-26 MR-02 / R-03 歌词净化规则进 Rust（工作区）

- Rust `aurora-core::lyric_rules`：上游 v1.1.3+ `/app/lyricRules` 规则文档解析与编译（`regex` crate，非法正则跳过并记录）+ 清洗 API；默认规则数据表 `lyric_rules_defaults.rs`（Fuzzy 6 / Exact 17 = 6+11 / Creator fuzzy 22 + zh 240 + en 229 / noise·credit·creditPrefix·placeholder 各 1，零跳过）。线上 `data` 为蛇形字段，Rust `field_any` 与 TS `pick` 同时接受蛇形（优先）/驼峰。
- N-API 五个导出（`lyricRulesStripMeta / lyricRulesCleanAnnotation / lyricRulesStripPlaceholders / lyricRulesDefaultJson / lyricRulesInspect`）；`npm run native:build` 退出 0，`.node` 13,564,928 B、sha256 `70e210c64f6ff54f5636cd87e0efd6eaffbf5bafe793dd8003a08cc160cacb91`，`index.js/index.d.ts` 已同步；`crates/aurora-app/Cargo.lock` 离线刷新（补 regex / aho-corasick / regex-automata / regex-syntax 四个包），M93 `cargo test --locked` 复跑 4/0 退出 0（`work/bugfix-probe/m93-mr02.log`）；`cargo test --offline` 108 passed（`lyric_rules` 8/8）。
- 主进程：`src/main/modules/lyric-rules/index.ts`（`/app/lyricRules?hash=` 增量拉取、`not_modified`、8 s 超时、明文回退、`data/lyric_rules.json` 原子缓存、hash 变化才广播 `LYRIC_RULES_UPDATED`、`LYRIC_RULES_GET/REFRESH/COMPUTE`、`did-finish-load` 后 600 ms 静默拉取、失败保持现有规则；`modules/index.ts` 注册）；`src/main/modules/lyric-rules/inspect.ts`（`inspectReportAcceptable`：先 `JSON.parse` bridge 返回的原始报告字符串再判 `skipped ≤ 64`，null 放行）；`bridge-runtime.js` / `bridge.ts` 5 个 `nativeLyricRules*` 包装；`src/common/types/ipc.ts` 与 `src/preload/index.ts` 的 `lyricRules.{get,refresh,compute,onUpdated}`。
- 渲染层：`lyricRulesDefaults.ts` + `composables/lyricRules.ts`（TS 参考实现与 Rust 同口径；`lyricRulesVersion` / `applyLyricRulesSnapshot` / `initLyricRulesSync` / `cleanLyricTracks`）；`useLyricPlayer.loadLyric` 改 async 并删除旧 JS `META_*` 清洗块，统一走 `cleanLyricTracks`（IPC → Rust 主算 3 次，返回 null/抛错回退 TS）；`PlayerView.vue` 与 `DesktopLyrics.vue` 挂载时 `initLyricRulesSync()`、卸载退订、`watch(lyricRulesVersion)` 重新解析当前歌词。
- 守卫 `scripts/lyric-rules-tests.mjs`（`npm run test:lyric-rules`，挂入 `test:safety`）20/20：默认规则计数与 TS 一致零跳过、`lyricRulesDefaultJson()` 与 TS 默认表逐字段一致、4 套规则（默认/远端驼峰/远端蛇形线上格式/含非法正则）× 4 条样例轨 × 3 种清洗 × `dropCredits` 96 组 parity、非法正则两侧同跳过 7 条、蛇形↔驼峰等价与线上格式回归、语义断言、`inspectReportAcceptable` 回归、快照/原生优先/回退/订阅运行时、接线静态契约。
- CDP 实机冒烟（`work/bugfix-probe/mr02-e2e.mjs`，隔离 profile）：首轮暴露并修复两个单测未覆盖的缺陷——`inspectRules` 把 `nativeLyricRulesInspect` 的原始 JSON 字符串当对象（所有合法远端规则被拒）；线上 `data` 为蛇形字段而解析层只读驼峰（远端规则读空）。修复后实拉线上 v6（hash `0634a9d5e8fc`，16,918 B 缓存落盘）：Rust inspect 12/24/22/491/1/1/1/1、skipped 0；重试 refresh 遇后端 HTTP 502 时保持现有规则不崩；以合成蛇形 wire 缓存重启：启动加载缓存，原始蛇形快照经 IPC 计算噪声行被正确清空。
- NC-181（`work/nc-181/run.mjs`）：隔离副本让 TS `isCreditContent` 丢掉 `creditPrefixPatterns` → 18 通过 2 失败（parity + 无 window.api 回退）退出 1；还原 20/0。NC-182（`work/nc-182/run.mjs`）：隔离副本让 TS `pick` 只读驼峰 → 18 通过 2 失败（parity + 蛇形等价）退出 1；还原 20/0；两例 live `lyricRules.ts` sha256 `e1fee56f0d6977e3236eba39d75d4b0ace07f7597117f6814798819f82d10714` 未变。
- 门禁：aurora-core `cargo fmt --check` 通过、`cargo clippy --offline --all-targets -- -D warnings` 通过、`cargo test --offline` 108 passed；aurora-native `cargo clippy --offline --all-targets -- -D warnings` 通过、`cargo fmt --check` 仅剩既有债务 1 处（`audio_sink_cancel_transition`，非本轮）；`npm run lint:gate` / `npm run typecheck` 退出 0；`npm run verify` 退出 0（`work/bugfix-probe/verify-mr02c.log`；首轮 `verify-mr02.log` 在 M93 因 aurora-app 锁文件未含 regex 而 `--locked` 失败，刷新锁文件后 `verify-mr02b.log` 通过，之后修复上述两缺陷再全量复跑 `verify-mr02c.log` 通过）；`npm run build`（electron-vite）退出 0。
- 未做/边界：安装包未重建（版本仍 1.2.0-alpha.13，未改版本号）；上游 `renderCredits` 制作信息展示 UI 未移植（本地 vendored 歌词播放器无 credits 接口，规则只用于清洗）；未用真实用户卡密联调（QA profile 匿名请求拉到线上 v6 规则配置；后端 502 期间无法再次实拉）；改动未提交。

## 2026-12-25 上游同步 R-02 + Rust-Miuix MR-01（版本 1.2.0-alpha.13，工作区未提交）

用户指令：「同步一下上游更新」→「以rust的方式把能换成miuix的东西换上去，同步上游更新和特性，大幅迁移rust，先制定计划」→「我要悲观估计，开做吧，计划给我放桌面」。

- **上游核实**：`ikunshare/kunyin-desktop` 404（私有）；`Combineqw/kunyin-desktop` 301→`Combineqw/KunyinNeo-desktop`（仅 v1.1.0/v1.2.0-alpha.1 = 6b28370，README 一次提交）；发布仓 `ikunshare/kunyin-release` 有 desktop-v1.1.2/1.1.3/1.1.4 与 v1.1.4-beta.4、v1.1.5-beta.1。下载并校验 1.1.4 安装包（139,015,625 B，sha256 `1fc6a43c…`），解包到 `work/upstream-sync-20261225/ref-114/`；`work/upstream-sync-20261225/upstream.git` 为公开 fork 的 bare 克隆（6b28370 的 TS 源码在 `upstream-src-6b28370/`）。1.1.4 vs 1.1.2 差异：新增 APP_STATUS_/LYRIC_RULES_/HSR_OPENVINO_/PLAYER_ENGINE_/PLAYER_SMTC_/DESKTOP_LYRIC_HOVER/DOWNLOAD_*_ALBUM 通道，端点 /app/getAppStatus、/app/lyricRules、/app/info、/app/mv，移除 /app/checkDesktopUpdate 与 PLAYER_STREAM。
- **R-02 已完成**（详见报告 §4.57）：更新器迁移到 GitHub Releases（`updater/release.ts` + `updater/index.ts` 重写 + `SettingAbout.vue` + builder/dev yml + m92 改写 + `updater-github-releases-tests.mjs` 8/8）；应用公告/停用/节日免费模式（`modules/app-status/` + preload + store + `AppStatusDialog.vue` + `noticeMarkdown.ts` + `SettingOther.vue` 限时免费卡片 + `app-status-tests.mjs` 6/6）。
- **MR-01 已完成（MX-1 垂直切片）**：Rust `aurora-core::miuix` + N-API `uiMiuixTokens`（`.node` 重建，sha256 `ed8bf408…`）+ TS 回退/运行时 + `MxSwitch/MxSlider` + `SettingMiniPlayer.vue` 接入 + `miuix-design-tests.mjs` 9/9 + NC-180 + CDP 实机浅/深色截图（`work/bugfix-probe/miuix-setting-mini-light.png` / `-dark.png`）。
- **计划**：`docs/RUST_MIUIX_SYNC_PLAN.md`（桌面副本 `坤音Neo-Rust-Miuix-上游同步计划.md`）：功能归属台账（36 单元，严格口径基线 14/36≈39%，到 MR-06 达 22/36≈61%）、MR-01..MR-08 批次、R-03..R-08 上游剩余项、§7 悲观排期 11–18 周。
- **未做/后续**：安装包未重建；1.1.3/1.1.4 其余上游特性（歌词净化规则、appleHls 流式、整专下载归组、播放列表自动刷新、搜索记忆平台、UA 统一、桌面歌词锁定悬停）未同步，已列入计划；MX-2（87 开关/36 滑块/10 弹窗全量替换）与 MR-02..MR-08 当时未开始（截至 12-25；MR-02 已于 12-26 完成，见上）。R-01 与 R-02/MR-01 改动都未提交（无 git 写操作）。

## 2026-12-20 紧急修复 R-01（Temari 紧凑 AES-128-CBC 模板，版本 1.2.0-alpha.12）

用户发来两张播放条报错截图：①《在梅边》「无法载入音频（直链失效或代理不可用）」；②《Intro》王力宏「Temari 密钥模板无效」。

- **报错②已修**（`src/main/audio/temari.ts`）：服务端 `/app/key` 现返回紧凑 AES-128-CBC 模板（`arch:"aes128cbc"` + `key/iv`，或附加 `aesKey/aesIv`，或仅 `key/iv`；base64 raw std，各 16 字节），旧内置 WASM `tmpl_from_json` 只认扁平白盒 JSON、遇紧凑模板返回 0。修复在进 WASM 前识别紧凑形态，走 `node:crypto` AES-128-CBC：无填充、只解 `len &^ 15` 对齐前缀、尾部原样保留、每次调用重置 IV（与上游 `amcore-hiro-go/fairplay/key.go` `DecryptSample` 一致）；白盒仍走 WASM；`close()` 幂等。
- **报错①未修，只做了定位**：《在梅边》是汽水（qs）版（已装应用 localStorage 存档：队列 10 首全为 qs《盖世英雄》、当前曲 `qs 37376860629983 / trackId 7201067177863186433`、quality hires；设置 preferredQuality=hires、nativeRemoteAudioEnabled=true、mixMode=autoMix、autoSwitchSource=true、blockAi 屏蔽 atmos/atmos_plus/master）。该曲仅 128k / hires / atmos 三档，128k 与 hires 都走后端 CENC 加密 MP4（ClearKey 源自 `spade_a/clearKey/key/ekey` + `kid`），由 `kunyin://` `serveCencStream` + Rust `aurora-audio/src/cenc.rs` 经典非分片会话（仅 `mp4a` AAC 与 `fLaC` FLAC）流式解密。已装 alpha.11 的 asar 已含 M109-0：对 qs 被拒/未激活/回退推广，取链层返回的是明确原因文本，`无法载入音频（直链失效或代理不可用）` 只可能来自 `<audio>` 加载 `kunyin://` 时的 `MEDIA_ERR_SRC_NOT_SUPPORTED`（协议层回 415/404 或解密输出 Chromium 不认，也可能是真实直链本身不可达）。另外 `auth.bin` 于 13:41:46 被重写（应用内只有提交卡密通过/清除会写），但 url-cache 命名空间代数全程为 `:1`（媒体卡密上下文未变）→ 用户大概率在 Apple 报错后重新提交了同一张有效卡密；13:37–13:39 同命名空间的 am《在梅边》320k+flac 与《Intro》320k+flac 四条 apple-hls 解析结果已入缓存（只存成功结果），说明取链成功、`/app/key` 返回了 `data` 对象但旧 `TemariTemplate` 构造时抛「Temari 密钥模板无效」。url-cache 最新命名空间 230e273c…:1 内没有任何 `qs_` 条目（缓存未满 200），说明会话内所有 qs 取链都没进缓存。**仓库没有真实 `/app/getUrl (platform=qishui)` CENC 响应样本，也没有有效卡密（禁止用用户 auth.bin），无法离线确认是 CENC 元数据字段形状不匹配、样本格式不在 Rust 支持范围（如 ALAC/EC-3 或无 moov 等），还是 128k 档实际格式问题。**
- **下一步建议**：① 用有效卡密在装有 alpha.12 的机器上复测 Apple《Intro》（本次只验证了合成向量，真实解密需要有效卡密后端的模板/分片）；② 若《在梅边》仍报同一文案，打开主进程日志/DevTools 看 `[audio] 汽水 CENC 流初始化或解密失败 <原因>` 与 `[audio] 未知或已失效的流 token`（alpha.12 默认只输出到 console；可加 `--enable-logging` 或在隔离 profile 复现），把原因回流到界面（当前 `kunyin://` 失败只变成 415/404 → `MEDIA_ERR_SRC_NOT_SUPPORTED`，UI 只能给通用文案）；③ 允许时先用 128k 档或换可用音源验证该曲是否能播，区分「CENC 解密失败」与「后端未返回真实直链」。
- 验证：新增 `scripts/temari-template-tests.mjs`（`npm run test:temari`，挂入 `test:safety` 紧随 test:mini-player；`TEMARI_FIXTURE_ROOT` 仅供 NC 隔离夹具）7/7；NC-179（`work/nc-179/run.mjs`：隔离副本把 `isCompactShape` 改成恒 false → 最终用例集下 3 通过 4 失败退出 1（首项即旧版报错「Temari 密钥模板无效」），还原 7/0 退出 0，live `temari.ts` sha256 `a865bea0ded73afd6f627afa64489060731b5b41de7ca85251ee5c384bfc53ba` 未变）；`npm run verify` 退出 0（`work/bugfix-probe/verify-temari.log`）；`npm run test:safety` 复跑退出 0（`verify-temari-safety.log`）；`npx eslint --quiet src/main/audio/temari.ts scripts/temari-template-tests.mjs` 退出 0；`npx tsc --noEmit -p tsconfig.node.json --composite false` 退出 0。
- 已重建安装包：`dist/kunyin-desktop-1.2.0-alpha.12-setup.exe`（120,147,617 B，sha256 `fcd32f02276e83eb96606ca72bc683beefdbd574e1278a5f51f96f1d2b3740fa`，`latest.yml` 1.2.0-alpha.12，releaseDate `2026-12-20T08:46:50.003Z`）；`out/main/index.js` 与 asar 内主进程产物均含 `parseCompactAesTemplate`/`aes128cbc`/`createDecipheriv`（sha256 前 16 位 `6ba58bb8e3b21dc4`，仓库版本=asar 版本=`1.2.0-alpha.12`）；打包产物隔离 profile（`work/bugfix-probe/qs-diag-profile`，`--remote-debugging-port=9346`）实机冒烟：`app.getVersion()="1.2.0-alpha.12"`、`dom-ready`/`did-finish-load` 正常、`[appApi] 私有协议客户端：已启用原生加密信封`、`resolveUrl/stream(qs 在梅边 128k+hires 占位)` 仍正确返回推广拦截原因。**alpha.12 相对 alpha.11 只多了 Temari 修复 + 测试 + 版本号；报错①（在梅边）没有代码改动，不要把它当作已修。** 工作区未 commit（git 写操作按交接要求禁止）。

## 2026-12-20 交互增强 I-01（迷你播放器控件扩充与「设置 → 播放 · 无缝接曲」入口）

用户先发截图「桌面歌词」并问迷你播放器可调功能是否太少，随后问「还有无缝接曲在哪开」。核查：迷你窗与桌面歌词合并条均只有 收藏/上一首/播放暂停/下一首；M108 的 mixMode/mixMaxTransitionMs/mixAllowTempoAdjust/mixLoudnessBalance 只有设置字段与下发给 orchestrator 的链路，没有任何界面入口。

- 设置（`common/types/settings.ts`、`main/store/settings.ts`）：player 新增 `miniPlayerRadius/AlwaysOnTop/ShowTaskbar/Locked/FullscreenHide/HoverFade/PauseFade/ShowLyric/ShowProgress/ShowVolume/ShowPlayMode/ShowFavorite/ShowOpenMain` 13 字段 + 默认值 + normalizeSettings 归一化。
- 主进程（`modules/mini-player/protocol.ts` 新、`window.ts`）：`resolveMiniPlayerCommand` 白名单/负载夹取；`applyMiniPlayerBehavior` 置顶（500ms 刷新）/任务栏/锁定穿透 forward/位置夹取；主窗口全屏事件隐藏恢复；ready/did-finish-load 推 settings；`MINI_PLAYER_GET_STATE` 通道；`openmain`→showMainWindow；扩展命令 `MEDIA_COMMAND` 转发。`MediaCommand` 扩为 10 项；preload 的 onCommand/command 透传 payload。
- 渲染层：`MiniPlayer.vue` 重写（两行控件、底部进度条 input 局部显示+change seek、音量 hover 浮条（窗口内 bottom 5px，260ms 延迟关）+静音、播放模式循环、歌词行替换歌手行、封面/openmain、`--mp-radius` 圆角、`.dimmed` 悬停/暂停淡化；新增 transition 用 `--anim-dur-fast/--anim-ease-smooth`）；`useMiniPlayerBridge.ts` 推 playMode/volume/muted/lyricLine，按曲 `window.api.player.lyric`→`utils/lrcLine.ts` `parseLrcLines/activeLrcLine`；`useMediaSession.ts` 处理 favorite/playmode/volumedown/volumeup/volume/seek/togglemute；player store 新增 `setPlayMode`/`cyclePlayModeFromUi` 并导出；`DesktopLyrics.vue` 合并条新增播放模式/音量（`.dl-vol-pop` 向下弹出）；`useDesktopLyricBridge`/`desktop-lyrics/window.ts` 同步 playMode/volume/muted 与扩展命令。AppIcon 新增 lock/unlock/volume-low/volume-high/pin。
- **顺带修复既有 bug**：迷你窗与桌面歌词合并条「收藏」按钮此前点击抛 `An object could not be cloned`（响应式 Proxy 过 contextBridge）；两处改为 `JSON.parse(JSON.stringify(item))`，实机验证收藏 0→1→0 与主窗口同步。
- 「设置 → 播放」`SettingPlay.vue` 新增 `<dd><h3 id="play_automix">`「无缝接曲」区：实时输出提示（`player.isNativeActive`）、过渡模式 BaseSelect、最大过渡时长 range、允许温和变速 ±6%、ReplayGain/响度平衡；`player.ts` 主设置 watcher 用 `lastAppliedMixMode` 识别跨越 Off 边界的切换→`loadForResume` 原位重载（不把 Off 热推给旧 sink），autoMix⇄gaplessOnly 走引擎 `update_options`。`SettingMiniPlayer.vue` 重写（总开关+窗口行为+外观+小窗控件+重置）。
- 验证：新增 `scripts/mini-player-controls-tests.mjs`（`test:mini-player`，挂入 test:safety；7/7）；NC-178（`work/nc-178/run.mjs`，改坏 volume 夹取→退出 1，还原 0；live protocol.ts sha256 `990aa60de3b848cca9c0440f2387680120972de0e9669c1225bbb9da9b3508c7`）；m35/m51/m4/renderer-player-state/renderer-heartbeat-intent 均 0。CDP 实机点测（`work/mini-qa-profile` 隔离 profile，dev out，CDP 9345）结果见报告 §4.55。**回答用户**：无缝接曲入口在「设置 → 播放 → 无缝接曲」，当前仅对走 Rust 原生输出的曲目生效（本地曲目默认原生；在线曲目需开启「设置 → 账户与其他 → 试用 Rust 在线音频输出」并关闭淡入淡出/均衡器/SRS/IRS/ReplayGain）；默认在线输出仍是兼容输出不参与过渡。
- 已重建安装包：`dist/kunyin-desktop-1.2.0-alpha.11-setup.exe`（120,146,298 B，sha256 `55c05403b594b6f43a8e046e42b088e8d93cab7c958b57515494b202332c0483`，`latest.yml` 1.2.0-alpha.11）；`dist/win-unpacked` 隔离 profile 冒烟通过；`npm run verify` exit 0。工作区未 commit（用户此前批准过 957d4cd 的提交+构建；本次改动待用户确认是否提交）。


## 2026-12-20 紧急修复 M109-0（/app/* 私有协议加密信封回迁，版本 1.2.0-alpha.10）

用户报「修一下bug」并附已安装版截图：播放「刀剑如梦」显示「获取播放地址失败」；卡密面板「当前状态：未激活」+「卡密服务器返回的格式异常，请稍后重试」。定位：服务端 `c.wwwweb.top` 后台 ConfigPage 已强制「私有通信协议（/app/* 加密信封，已强制启用）」（X25519 握手、会话、时间窗、防重放 nonce）；明文 POST /app/checkAuth、/app/getUrl、/app/search、/app/lyric 一律 HTTP 403 空响应体；/cdk/query、/user/*、GET /app/getAppStatus 仍可用。主仓从旧基线同步，缺 1.1.2 安装包中的 appApi 私有协议客户端。

- 从本机 `F:\Download\Programs\kunyin-desktop-1.1.2-setup.exe`（7z 解 NSIS → `$PLUGINSDIR/app-64.7z` → `resources/app.asar.unpacked/resources/native/kunyin_proto-win32-x64.node`）取回原生协议模块，放 `resources/native/`（`.gitignore` 加 `!resources/native/kunyin_proto-win32-x64.node`）。参考打包代码 `AppApiEngine` 位于 1.1.2 `app.asar` 的 `out/main/index.js`（解包副本 `work/ref-112/`，不入库）。探针 `work/bugfix-probe/envelope-probe.cjs` 证实：握手 200，sealRequest→POST 加密封包→x-encrypted/x-nonce→openResponse 得 JSON；占位卡密 checkAuth → `{"message":"卡密不存在","valid":false}`；getUrl 对未激活/无效卡密返回 code 200 + 推广音频直链 `cdn-img.gitcode.com`；search(qqc 风格 {keyword,page,limit}) 与 Apple Music 参数均可解密返回。
- 新增 `src/main/net/appApiEngine.ts`、`src/main/net/appApi.ts`（详见报告 §4.54）；`src/main/net/request.ts` 增 `requestBufferWithMeta`/`timeoutBody`/Uint8Array body 与带 status 的 requestJson SyntaxError；`src/main/auth/manager.ts` callCheckAuth 走 `appApiPostJson('/app/checkAuth',{authst})`（命名空间导入），按 body.valid 判 accepted/rejected、HTTP 状态给对应 unavailable 文案（不再有「格式异常」），checkOnStartup 对 unavailable 保留 isValid；`src/main/providers/getUrl.ts` 经 `appApiPostJson('/app/getUrl',…)` 取链并**先于原生解析**拦截推广音频；`src/main/providers/am/api.ts` /music/*→/app/* 经信封；`src/main/providers/qqc/index.ts` 搜索走 /app/search；`src/main/index.ts` ready 后 `initAppApiClient()`；`electron-builder.yml` asarUnpack `resources/native/*.node` + 顶层与 win/mac/linux 四处 files 加 `'resources/native/**'`；`SettingOther.vue` 已保存未校验文案；`package.json`/`package-lock.json` 版本 1.2.0-alpha.10。
- 测试：新增 `scripts/m109-app-api-envelope-tests.mjs`（`test:m109`，挂入 test:safety；4 判据+7 离线引擎+1 真实原生+可选在线占位冒烟，13/13）；适配 `cdk-activation-tests.mjs`、`apple-music-provider-tests.mjs`、`m97-electron-custom-sources-tests.mjs` 桩；NC-177（去掉 needHandshake 重握手分支 → m109 退出 1，还原 0；live appApiEngine.ts sha256 `8eee2f63aa3126dd62b7641d07cc465ebf6928bb844c6538b06e2b0cfef16608`；`work/m109-nc/result.json`）。真实 Electron 主进程探针 `work/bugfix-probe/net-probe-main.cjs`：日志「[appApi] 私有协议客户端：已启用原生加密信封」；`window.api.auth.validate('0000-invalid-probe')` → `{ok:false,message:'卡密不存在'}`。`net-probe-main2.cjs`：`window.api.player.resolveUrl` kg 占位 hash → `isSuccess:false` 推广音频拦截原因；`window.api.search.songs('qqc','刀剑如梦',0,3)` → 3 条真实结果。
- 修复版安装包：`dist/kunyin-desktop-1.2.0-alpha.10-setup.exe`（120,138,237 B，sha256 `11f2f89daec3a96b8c9e79fe3f6da9d8c57434c9a3ef4a58af1db95af8a14b65`，`latest.yml` 1.2.0-alpha.10）；`dist/win-unpacked` 隔离 profile 实机点测通过（见报告 §4.54）；`npm run verify` exit 0；工作区未提交。
- 边界：卡密是否有效/激活由服务端判定；本次未读取、未使用用户真实卡密（auth.bin）做任何探测；未激活时后端给推广音频，现已拦截并提示；1.1.2 其他能力（母带档位等）未迁；未 commit/未重建即未生效。修复版安装包产物见回复。

## 2026-12-19 AutoMix（双轨真 Gapless 与离线智能过渡，M108）

用户任务：「为当前音乐播放器实现类似 Salt Player（椒盐音乐）的本地「无缝接曲」系统」，要求先调研后设计、确认后再写代码。设计方案见 `docs/AUTOMIX_SALTPLAYER_PLAN.md`（调研现状、线程/缓冲模型、重采样与混音数据流、依赖选型、状态机改动点、三阶段与 T1–T5 验收映射、风险决策点）；用户回复「确认，按方案实施」后按三阶段实施。工作区未提交、未推送、未重建 Electron 安装包；Electron 默认 Chromium 在线输出未改。

**新增 crate `crates/aurora-mix`**（`Cargo.toml` 依赖 serde/serde_json/rustfft 6.4.1，本地缓存已有；`Cargo.lock` 离线生成）
- `src/plan.rs`：`MixMode{Off,GaplessOnly,AutoMix}`、`MixOptions{mode,maxTransitionMs,allowTempoAdjust,loudnessBalance}`（Default = AutoMix/4000/true/true）、`TrackMixMeta`、`ReplayGainTag`、`TransitionPlan`（overlap_frames/fade_in_frames/fade_out_frames/tail_cut_frames/head_skip_frames/b_speed/tempo_adjust/bass_swap/gain_a/gain_b/audible_switch_offset/b_entry_delay_frames/b_ramp_back_frames + log）、`TransitionLogEntry`（decidedAtMs/startedAtMs/strategy/mode/from/to(BPM、置信度、RMS、LUFS、ReplayGain)/silenceTrim/overlap/applied/audibleSwitchOffsetMs/reason/outcome）。
- `src/analyze.rs`：`analyze_window`（默认 25 s 窗口，FFT 2048/hop 512 Hann）：能量包络每 hop RMS dBFS；log 压缩谱通量 onset；自相关 BPM+置信度（取最短近峰基频）；锚点+攻击点细化 beat grid；中频(300–3400 Hz)占比×平坦度→vocal_activity；K 加权简化 LUFS、`leading/trailing_silence_ms`（-50 dBFS）。单测 5 项（已知 BPM 100/120/128 误差<1.5 BPM、拍点误差<15 ms；稳态音频低置信；静音边界定位；响度差 20 dB；窗口边界）。
- `src/router.rs`：`RouterConfig`（阈值集中）、`album_continuous`、`plan_transition` 判定顺序见报告 §4.53；响度代理为 ReplayGain 取负、缺失用 LUFS 估计，校正 ±12 dB。单测 6 项（同专辑连续→Gapless；120/124→BeatAlign 且 b_speed≈0.968、120/150→Crossfade；静音尾→SilenceTrim；GaplessOnly 跳过分析；ReplayGain -4/-10 → gain_b≈0.5012、关闭 loudnessBalance→1.0；稳态能量连续→Gapless）。

**`crates/aurora-audio/src/mixer/`**
- `resampler.rs` `StreamResampler`：32 抽头 Kaiser(β=6) sinc 多相，f64 相位跨块连续，`set_speed(0.5..2.0)`，声道映射（1→N 复制、N→1 平均、同布局直通），`skip_input_frames`、`flush`；单测 4 项（44.1k→48k 长度/幅值；分块与整块一致；mono↔stereo；speed 1.03 缩短输出）。
- `trim.rs` `PaddingTrim`/`padding_trim_for_file`：MP4 `iTunSMPB`（freeform `----:com.apple.iTunes:iTunSMPB`）与 `elst.media_time` 回退、`OpusHead` pre-skip 解析（单测 4 项）；MP3 LAME/Xing 与 Ogg 由 Symphonia packet trim（gapless 默认）处理；FLAC/WAV/ALAC 零裁切。缺口：Symphonia 0.6.1 无 Opus 解码器、isomp4 不解析 edits。
- `limiter.rs` `TruePeakLimiter`：48 帧前瞻窗口最大值，`LIMITER_CEILING_DB = -0.3`（`LIMITER_CEILING_LINEAR = 0.966051`），即时 attack、2880 帧 release，`pending_frames()`；单测 4 项（满幅方波 ≤ ceiling；安静信号仅延迟不改；双满幅正弦叠加 ≤ ceiling 且 >0.8；衰减先于峰值）。
- `engine.rs` `MixEngine`：`new/open_stream/play/pause/stop/cancel_transition/arm/arm_with_plan/arm_cached_with_plan/tick_successor/pump/refresh_audible/seek_restart/update_options/retarget_output/configure_dsp/set_volume/transition_snapshot/transition_logs_json`。Deck A/B 由 `spawn_deck` 在独立线程解码（`NativeAudioDecoder` 文件或 `StreamDecoder` 缓存）→ `StreamResampler`（每块读 `AtomicU32` speed）→ `DeckRing`（`DECK_RING_FRAMES = 24_000`）；`pump` 混音→限幅器（固定 48 帧延迟）→ `NativeDspPipeline`→按 ceiling 回缩整块→`push_available_interleaved`；`tick_successor` 在剩余 ≤ `lookahead_frames(rate)`（`LOOKAHEAD_SECONDS=16`）+1500 时启动规划线程（`plan_for_arm`：`decode_head_window`(B) + `decode_tail_window`(A) → 两次 `analyze_window` → `plan_transition`；无本地路径/GaplessOnly 立即 Gapless）；`pending_arm`/`queued_arm` 支持过渡完成后自动接续下一首；`cancel_transition` 丢 deck B/规划结果并记 cancelled 日志；`seek_restart` 取消后以 `start_ms` 重开；绝对坐标（已混帧）与 `consumed_offset` 在 seek/stop/open 后重新锚定。单测 11 项（3 个包络/滤波 + T3 + T4 + 3 个 T5 + 2 个既有 + …以 `cargo test --lib mixer` 输出为准）。

**`sink.rs` 接入**：`NativeAudioSink` 新字段 mix/mix_options/mix_container_hint/mix_mime_hint/mix_driver/mix_active_flag；`set_mix_options`（Off→释放；否则用 endpoint format+queue 建 `MixEngine` 并 `open_stream` sink cache，处于 Playing 则 engine.play()，置 flag 后 sleep 12 ms 并 flush 队列排掉 legacy worker 已入队音频）；`update_mix_options`、`mix_options`、`mix_active`、`arm_next_track(cache, track_id, meta_json)`（解析 `TrackMetaInput` JSON：title/artist/album/albumArtist/trackNo/durationMs/replayGain/aPath/bPath/aTitle/aAlbum/aTrackNo/aDurationMs/aReplayGain/containerHint/mimeHint；任一 Symphonia 编解码格式可入）、`cancel_mix_transition`、`transition_logs_json`；`queue_next` 在引擎激活时接受任意格式（Off 仍走 M107 FLAC+同格式）；`play/pause/stop/seek_ms/set_volume/configure_dsp/switch_device/snapshot` 引擎存在时转发/走 `mix_snapshot()`（新字段 `transition`、`limited_peak_db`、`transitions_completed`、`transitions_cancelled`、`mix_active`，`#[serde(default)]`）；`seek_mix_and_reset`；`spawn_mix_driver`（phase 镜像到共享 state）；legacy worker 在 `mix_active_flag` 置位时 sleep 让位（压成单行并精简注释，K-2 守卫 9000 字符切片仍覆盖 break）；`Drop` 依次 join worker、mix driver 并释放引擎。`crates/aurora-app/src/state.rs` 测试快照字面量补新字段；`NativePlaybackEngine` 未改。

**N-API `crates/aurora-native/src/lib.rs`**：`audio_sink_set_mix_options(sink_id, options_json)`（`sink.set_mix_options` 懒激活；踩坑：先写成 `update_mix_options` 导致真实 `.node` 探针 `mixActive=false`，修正后通过）、`audio_sink_queue_next_with_meta(sink_id, next_cache_id, next_track_id, meta_json?)`、`audio_sink_cancel_transition(sink_id)`、`audio_sink_transition_log(sink_id)`；`crates/aurora-native/Cargo.toml` 增 `aurora-mix = { path = "../aurora-mix" }`；重建 `aurora-native.win32-x64-msvc.node`（11,958,272 B，sha256 `253eee99f6f219254ba80c19b9649e6177464b122aa2c79242cbf8ae1f712538`；已确认 5 个导出均为 function）。真实 `.node` 探针 `work/m107-ui-qa/napi-automix-probe.mjs`：GaplessOnly 双 FLAC → `audible=1, completed=1, mixActive=true, ended`，日志 `reason:gapless-only-mode/outcome:completed`。

**Electron 侧接线（子代理完成，`npx tsc --noEmit -p tsconfig.node.json --composite false` 与 `npx vue-tsc --noEmit -p tsconfig.web.json --composite false` 均退出 0）**：`src/main/native/bridge-runtime.js` `nativeAudioSinkSetMixOptions(sinkId, optionsJson)`/`nativeAudioSinkCancelTransition(sinkId)`/`nativeAudioSinkTransitionLog(sinkId)`/`nativeAudioSinkQueueNextWithMeta(sinkId, nextCacheId, nextTrackId, metaJson)`；`bridge.ts` 可选 `NativeBinding` 方法 + 类型化包装 + `NativeSinkSnapshot` 新字段；`src/common/types/settings.ts` `MixMode`/`MIX_MODES`/`DEFAULT_MIX_MAX_TRANSITION_MS`/`MIX_MAX_TRANSITION_MS_RANGE`/`isMixMode()`、`player.mixMode('autoMix')`/`mixMaxTransitionMs(4000)`/`mixAllowTempoAdjust(true)`/`mixLoudnessBalance(true)`；`src/main/store/settings.ts` 归一化（非法 mode→autoMix、ms clamp 200..15000、布尔 `!== false`）；`ipc.ts` 通道 `NATIVE_PLAYER_SET_MIX_OPTIONS/CANCEL_TRANSITION/TRANSITION_LOG`、`NativeAudioSnapshot` 新字段、`WindowApi.nativePlayer.setMixOptions/cancelTransition/transitionLog`；`preload/index.ts` 三个包装；`handlers/player.ts` 三个 handler + `NATIVE_PLAYER_QUEUE_NEXT` 接受任意本地文件、后缀推导 containerHint、`currentLocalPath`→aPath、bPath；`orchestrator.ts` `mixOptions` 默认 autoMix/4000/true/true，`setMixOptions(Partial<MixOptions>): boolean`（非法 mode 忽略并保留现值）、`cancelTransition()`、`getTransitionLog()`、`loadTrack` 应用、`queueNext` 新桥带 meta 旧桥回退（经 `import * as nativeMixBridge` 命名空间导入，避免审计脚本 stub 缺导出时 ESM 链接失败）、`synthesizeLegacySnapshot` 透传；`renderer/src/stores/player.ts` `isGaplessLocalItem`、`applyAudioSettings` 下发 `setMixOptions`、`setNativeActive(false)/seek` 调 `cancelTransition`（可选链兼容旧 preload）。

**验收（2026-12-19 实跑）**
- `cargo test --offline --lib`：aurora-mix 11、aurora-core 96、aurora-audio 95（含 T1/T2/t1b 在 `sink.rs`、T3/T4/T5×3 与 5 项 mixer 单测在 `mixer`）、aurora-library 14、aurora-native 9、aurora-player 4、aurora-app 150、aurora-source 20，均 0 failed；aurora-audio 连续 3 次 94/94 稳定（既有 `gapless_sink_handoffs_to_the_armed_successor_at_eof` 的测试 helper `drain_virtual_queue` 在慢机偶发：每调用限排空 ≤2048 帧后稳定）。
- `cargo clippy --offline --all-targets -- -D warnings`：aurora-mix / aurora-audio / aurora-native / aurora-app 均 exit 0、0 警告。
- `scripts/m108-automix-tests.mjs`（新，`npm run test:m108` 挂入 `test:safety` 紧随 `test:m107`）：7 通过 / 0 失败（3 判据 + 4 真实 `.node` 行为：GaplessOnly 双 FLAC、AutoMix 接受 FLAC→48 kHz WAV、Off 拒 WAV 且切 gaplessOnly 激活、cancelTransition 后单曲 Ended）。
- 回归：`scripts/m107-electron-gapless-tests.mjs` 7/7、`scripts/m94-audio-eof-seek-tests.mjs` 5/5、`scripts/audio-engine-safety-tests.mjs` 28/28（曾因 legacy worker 变长使 K-2 9000 字符切片越界 1 项失败，压缩新检查与冗余注释后恢复）、`scripts/main-process-audit-fixes-tests.mjs` 33/33。
- NC-176（`work/m108-nc/run.mjs`，隔离副本 `work/m108-nc/aurora-audio`，manifest 仅把 aurora-mix path 改绝对）：`set_mix_options` 懒激活块改为 `return;` → `cargo test --offline --lib t1_true_gapless` 退出 101（`t1_true_gapless_seam_has_no_dropped_or_duplicated_samples ... FAILED`，`work/m108-nc/nc-176-negative.log`）；还原后退出 0（`work/m108-nc/nc-176-restored.log`）；live `sink.rs` 未写入，sha256 `852be7f87c439043f2274ee7e27a0d98556793cc2c234aac825a2108368aa6a2`，`work/m108-nc/result.json`（`negativeStatus:101, restoredStatus:0`）。
- `npm run verify`（含 `test:m107` 7/7 与 `test:m108` 7/7）退出 0（`/tmp/npm-verify-automix2.log`，`verify-exit=0`，`FAIL` 0 处）。
- 夹具：`crates/aurora-audio/tests/fixtures/automix/{sine-440-2s.mp3,.m4a,.opus}`（ffmpeg-static 生成，供后续 MP3/M4A/Opus 裁切核验，当前未跟踪）。

**CUA 实机点测与 192 kHz 坐标修复**：用 `work/m107-ui-qa/launcher.cjs`（钩子记录新 `audioSinkSetMixOptions/QueueNextWithMeta/CancelTransition/TransitionLog` 调用）+ CUA 点击/截图 + CDP 读 DOM，在真实硬件端点（本机 扬声器 Realtek，默认输出 192 kHz）跑新构建 Electron：设歌单「M107 无缝接曲 QA」→播放全部 → `mixActive=true,nextArmed=true`，约 6 s 后 `transitionsCompleted=1, audibleTrackId 0→1`，DOM 标题「M107-A 星轨」→「M107-B 虹桥」。**发现并修复真实 bug**：`MixEngine::position_ms/duration_ms` 误用源采样率除输出帧坐标（6 s 夹具报 26122 ms、进度约 4.35×）；改为按 `output_format.sample_rate` 换算，`open_stream` 的 `duration_out` 也按输出率折算，`start_successor` 不再重复扣源帧 padding；新增 `sink.rs t1b_high_output_rate_positions_and_duration_use_output_rate`（192 kHz 虚拟端点：duration≈500 ms、mid-flight position==consumed×1000/192000、总输出≈96000 帧）与 T2 严格时长断言。修复后 `cargo test --lib` 95 passed，硬件探针 `work/m107-ui-qa/probe-hw.mjs` 确认 duration≈6000 ms、进度正常。 **CUA 复测**（重建 `.node` 后再拉新构建 Electron）：快照 `paused|6000` → `playing|6000` → `playing|8000|audible 0→1|completed=1` → `ended|8000|pos=7999`，CDP DOM 显示「M107-B 虹桥 / 0:02 / 0:08」；之后按边界回到 A 重建 sink。最终 `npm run verify`（m107 7/7、m108 7/7）退出 0（`/tmp/npm-verify-automix3.log`）。

**边界与未做**：AutoMix 自动分析依赖本地 aPath/bPath（远程/在线曲目 `no-local-path` 回退 Gapless；默认在线输出仍 Chromium）；无 Opus 解码器（仅容器级 pre-skip 解析）；T3–T5 为合成信号上的引擎级验证，未做真机扬声器听感验收；渲染层 `Ended→next()` 仍按旧逻辑由 sink 重建继续（引擎已具备 `queued_arm` 常驻连续播放能力，UI 侧未切换为单会话常驻）；未提交、未推送、未重建 Electron 安装包。四处记档：报告 §4.53 + NC-176 行、`MEMORY.md` ◆ M108（版本头升 v5.107）、`CHANGELOG.md` 2026-12-19 M108 条目、本条目。

## 2026-12-19 Electron 无缝接曲批（事实记录，M107）

用户方向（原话）：「以 Electron迁移至rust为主线，先制定迁移计划，再把无缝接曲搬过来」。先写迁移计划 `docs/RUST_MIGRATION_GAPLESS_PLAN.md`（M107 Electron 无缝接曲 → M108 在线无缝 → M109 扩大在线默认范围 → M110 曲库 Rust 读写收口；`docs/` 被 `.gitignore` 忽略，为本地工作文档，未入库），再把纯 Rust 引擎已有的无缝接曲搬进 Electron 的 Rust 播放链路 `NativePlayerOrchestrator -> NativeAudioSink`。工作区未提交、未推送、未重建 Electron 安装包。

**Rust 侧**

- `crates/aurora-audio/src/stream_decoder.rs`：解码器记录 `codec_id: Option<AudioCodecId>`（探测后写入，`seek_ms(0)` 重新探测时清空），新增 `codec_id()`、`is_lossless_flac()`（`CODEC_ID_FLAC`）。
- `crates/aurora-audio/src/sink.rs:243/250` 新增 `PendingBoundary { track_id, boundary_output_frame, duration_frames }`、`PendingNextTrack { decoder, track_id }`；`:293` `try_gapless_handoff` 在 worker `EndOfStream` 分支调用：`pending_next` 存在、未被 seek 作废、下一首输出格式与当前 `source_format` 一致时换入后继 decoder 并登记可听边界；否则维持原「等队列排空 → `Ended`」。`:429` `NativeAudioSink::queue_next` 只接受已探测无损 FLAC 且格式与当前输出一致（WAV 等返回 `Err`，`next_armed` 保持 `false`）；`:470` `clear_queue_next`、`:479` `drain_virtual_frames`（仅虚拟端点）。`seek_ms`/`stop` 清除已武装后继与边界。`snapshot()` 在 `consumed_frames >= boundary_output_frame` 时把 `audible_track_id` 切到后继曲、`position_ms` 从新曲开头计、发布新 `duration_ms`、`next_armed` 复位，并用 `consumed_base_frames` 延续绝对消费计数。`NativeSinkSnapshot` 新增 `audible_track_id: Option<usize>`、`next_armed: bool`。
- `crates/aurora-native/src/lib.rs:2061/2093/2107` 新增 N-API `audio_sink_queue_next(sink_id, next_cache_id, next_track_id) -> bool`、`audio_sink_drain_virtual(sink_id, frames) -> u32`、`audio_sink_clear_queue_next(sink_id) -> bool`；重建 `crates/aurora-native/aurora-native.win32-x64-msvc.node`（11,304,960 B，sha256 `5e93d2c5ae21ae28f2e626aa97e18d51e12b00d95c601bb905fb5e6a641a012c`）。`crates/aurora-app/src/state.rs` 的 `NativeSinkSnapshot` 测试字面量补 `audible_track_id: None, next_armed: false`（上一代理遗留的 15 个编译错误与 `snapshot()` 重入互斥死锁在本会话前段已修，`cargo test --lib gapless` 4/4）。

**Electron 侧**

- `src/main/native/bridge-runtime.js:867/877` 与 `src/main/native/bridge.ts:184/300/1929/1945`：导出 `nativeAudioSinkQueueNext`、`nativeAudioSinkClearQueueNext`，`NativeSinkSnapshot` 类型补 `audibleTrackId?: number | null`、`nextArmed?: boolean`；旧 `.node` 缺导出返回 `false`/`undefined`，调用方回退原单曲路径。
- `src/common/types/ipc.ts:223` 新 IPC `NATIVE_PLAYER_QUEUE_NEXT: 'nativePlayer:queueNext'`，`NativeAudioSnapshot` 补 `audibleTrackId`、`nextArmed`，`WindowApi.nativePlayer.queueNext(item: MusicItem | null, trackIndex?: number): Promise<boolean>`；`src/preload/index.ts:275` 转发；`src/main/ipc/handlers/player.ts:200` 仅接受 `item.type === 'local' && item.filePath`，`null` 清除已武装后继。
- `src/main/audio/orchestrator.ts:240` `queueNext({ filePath?, cacheId?, containerHint?, trackId })`：本地文件用 `nativeStreamCacheLoadFile` 或 `loadLocalCacheLegacy` 备 `StreamCache`，`nativeAudioSinkQueueNext` 接受才保留、否则关闭自有缓存并返回 `false`；`:275` `clearQueueNext()`；`stop()`/`seek()`/`closeCurrent()` 清除；`synthesizeLegacySnapshot()` 透传 `audibleTrackId`、`nextArmed`。
- `src/renderer/src/stores/player.ts:104/153/162/167/222`：`nativeGaplessAudibleId`、`isGaplessLocalFlac`（只认本地 `.flac`）、`armNativeGaplessNext()`（`random`/`singleLoop`/`heartbeat` 或下一首非本地 FLAC 时 `queueNext(null)`，否则武装 `queue[index + 1]`）；`loadAndPlay` 原生分支、`loadForResume`、`seek` 之后、`cyclePlayMode` 末尾重新武装。轮询里 `snapshot.audibleTrackId` 变为 `index + 1` 时只切换 `index`/`current`/会话与时长，不调用 `loadAndPlay`；`duration.value` 的更新放在边界处理之后，让上一首会话先记旧时长。远程原生会话（`nativeRemoteSessionId`）不武装。

**守卫与验证（2026-12-19 实跑）**

- Rust 单测：`crates/aurora-audio/src/sink.rs:1429` `gapless_sink_hands_off_to_the_armed_successor_at_eof`、`:1500` `gapless_sink_rejects_a_successor_with_a_different_format`；`crates/aurora-audio/src/lib.rs` 既有 `gapless_handoff_advances_to_the_armed_successor_without_dropping_audio`、`gapless_falls_back_to_ended_when_no_successor_is_armed`。夹具 `crates/aurora-audio/tests/fixtures/gapless-{a,b}.flac`（0.25 s / 44100 Hz / 双声道，`ffmpeg-static` 生成，未跟踪）。`cargo test --lib gapless`：4 passed / 0 failed。
- 七 crate `cargo test --locked --lib`：aurora-core 96、aurora-audio 72、aurora-library 14、aurora-native 9、aurora-player 4、aurora-app 150、aurora-source 20，均 0 failed；七 crate `cargo clippy --locked --all-targets -- -D warnings` 均 exit 0、0 warning。
- `scripts/m107-electron-gapless-tests.mjs`（新增，`npm run test:m107`，已插入 `test:safety` 紧随 `test:m106`）：7 通过 / 0 失败。4 项判据断言真实 `.node` 导出与各层生产源码接线；3 项用真实 `.node` + 两首 FLAC 在虚拟端点（`audioSinkDrainVirtual` 模拟设备消费）跑通：`audibleTrackId` 切到 1、进度从新曲开头计、`nextArmed` 复位、最终 `ended`；不武装时保持单曲 `ended` 且 `audibleTrackId` 为 `null`；WAV 后继被拒绝。
- NC-175（`work/m107-nc/run.mjs`，隔离副本 `work/m107-nc/aurora-audio`）：把 worker `EndOfStream` 分支的 `try_gapless_handoff` 调用改成 `if false { unreachable!(); }` → `cargo test --lib gapless_sink` 退出 101，`armed successor never became audible`；还原后退出 0；live `sink.rs` 未写入，sha256 `2ceb1793606312447a4a9247d09e6f3af1671534b586f53c9ddff7e84b711fe5`，`work/m107-nc/result.json`。
- `npm run verify` 退出 0（`/tmp/npm-verify-m107d.log`，`verify-exit=0`；链内 `test:m107` 7/7、`scripts/audio-engine-safety-tests.mjs` 28/28）。
- 顺带修的既有守卫对排版的脆弱假设：`scripts/renderer-heartbeat-intent-tests.mjs` 的 vm 沙箱补 `nativeAudioActive`/`nativeRemoteSessionId`/`armNativeGaplessNext` 模块级桩（`cyclePlayMode` 末尾新增重武装调用后缺符号会 `ReferenceError`）；`scripts/m93-rust-search-scroll-tests.mjs:67` 的 `synchronize(...)` 正则改为容忍空白与换行（全局 PostToolUse `autoformat` Hook 的 rustfmt 把 `state.rs` 的调用拆成两行，原单行正则失配；语义不变）；`scripts/main-process-audit-fixes-tests.mjs` 的 `stub:bridge-runtime` 桩补 `nativeAudioSinkQueueNext`/`nativeAudioSinkClearQueueNext` 返回 `true`。

**边界**：只有「本地 `.flac` + 与当前 sink 输出同格式 + 非随机/单曲循环/心动模式 + 非远程原生会话」在 Rust 原生输出链路上无缝接曲；Electron 默认在线输出仍是 Chromium `HTMLAudioElement`（`nativeRemoteAudioEnabled` 默认 `false`），未改默认。真机听感（曲尾是否真的无停顿）、设备切换、60 分钟长测未验。未提交、未推送、未重建 Electron 安装包。累计 52 个主题，编号负向对照记录至 NC175。四处记档：报告 §4.52 + NC-175 行、`MEMORY.md` ◆ M107（版本头升 v5.106）、`CHANGELOG.md` 2026-12-19 工作区条目、本条目。

## 2026-11-30 Electron 上游同步（M105）

上游公开仓库与发行页复查返回 404。本批以此前已核实的 `v1.1.0` 提交 `fedb737e666d75b90394908f3394726c3ed3f984` 为基线，使用本地缓存的上游源码。

- 试听、收藏和普通歌单采用设置中的顶部或末尾插入偏好，重复曲目保留原位。批量新增保留输入顺序，通过 SQLite 事务提交。
- 设置下拉使用主题化弹层，支持键盘选择、长列表滚动、点击外部关闭和字体缩放。
- 「账户与其他」支持已保存卡密的有效期和额度查询，以及坤音账号 QQ 扫码登录、名下卡密列表、使用、绑定、换卡和进群验证码。扫码会话由主进程加密保存。本机 QQ 快捷登录和真实服务联调待补。
- 明文 AAC 和 ALAC 的直链 M4A 下载保留原容器。Rust 标签写入通过真实原生模块验证，AAC 和 ALAC 音频载荷哈希保持一致。本地同名 TTML 可作逐字歌词，下载已有 TTML 时支持转 ELRC。Apple Music 音源、ALAC 转 FLAC 和大文件后台标签处理待接入。
- 网易云全景音质的 AV3A 探测可在确认格式后触发已有低音质重试。上游参考解码器受 UWA Code Sharing Policy 约束，7.1.4 解码和下混待接入可分发的解码实现。

`npm run verify` 和 `npm run build:win -- --publish never` 退出 0。列表专项 15/15，下载 21/21，音频上游 24/24，Rust 核心 87/87，TTML 3/3。以独立配置启动打包版后，验证了 1.125 倍缩放的主题菜单、实际试听与批量歌单顺序、重启持久化，以及受控响应下的卡密查询、限流、扫码取消、登录、卡密操作和注销。证据见 `work/m105-verify-retry.log`、`work/m105-build-win-final.log`、`work/m105-playlist-packaged-qa.json`、`work/m105-cdk-packaged-qa.json` 和 `work/m105-kunyin-qr-packaged.json`。

Windows x64 预览包未签名，大小 95,366,950 字节，SHA-256 为 `59c73b1c36ab8b8be442a923a7ced29c0d985d0c160087dcc47128785e2b8427`。包内 54 个应用文件与构建产物一致，Rust 模块 SHA-256 为 `9f326d75c3fb077e6f28ade3d9f962a6f332bfeee1fe8f8689b7d3720de05fcb`。安装过程和实际在线出声待验。

## 2026-11-28 多连接传输、Rust Range 校验与极光玻璃（M103–M104）

- **M103 Rust 迁移**　`crates/aurora-core/src/network.rs` 统一校验 `Content-Range`，通过 N-API 和两个桥接入口供播放预取与分段下载复用。旧原生模块缺少导出时使用同口径 TypeScript 实现。
- **M103 上游同步**　从上游 `fedb737` 的多连接传输适配到现有 Electron 流程。符合条件的 1–16 MiB 明文音频使用最多三个后台连接预取，可直接读取已缓存区间。预计至少 2 MiB 的新音频下载和大小未知的 MV 可尝试分段下载。两条路径按精确区间和强 ETag 验证服务器响应，共用每主机四个后台槽位。下载完成后原子提交临时文件，条件不满足时走原有下载流程。AV3A 解码、Apple Music/TTML 歌词仍待同步。
- **M104 界面**　主导航恢复为六个图标，保留悬停提示和可访问名称。歌曲行恢复原有操作，设置恢复玻璃卡片及三种音源添加方式。参考 ColorOS 17 的连续曲面和流光设计，主内容面板采用 28 px 连续圆角，小窗口和全屏为 22 px。半透明材质随浅深主题变化，播放进度与侧栏保留极光色彩。减少透明度模式使用实色主面板并关闭该面板的模糊。窗口外轮廓仍由 Windows 原生圆角绘制。[ColorOS 17](https://www.oppo.com/en/events/oppo-coloros17/)

完整 `npm run verify` 和 `npm run build:win -- --publish never` 退出 0。下载和播放上游各 18/18、本地 Range 36/36、Rust 核心 86/86、原生契约 4/4。下载与预取的负向对照触发了预期失败。打包内容核对了 54 个应用文件及原生模块。打包版使用独立配置，完成浅色、830 × 540 深色、全屏、音源表单和降低动效与透明度的界面验证，页面错误为 0。证据见 `work/m104-final-verify-retry.log`、`work/m104-build-win.log`、`work/m104-package-content.json`、`work/m104-packaged-qa.json`。

打包版通过正式音源管理、preload 与播放协议读取受控 5 MiB WAV。跨缓存块定位返回正确字节，没有新增上游读取，后台预取峰值为三个连接。分段下载由本地生产队列回归覆盖。打包版播放记录见 `work/m104-prefetch-packaged-qa.json`。

Windows x64 预览安装包为 95,295,613 字节，未签名，SHA-256 为 `b8b8dc4b8839127e4eb711147881b18e2a7eaad67dc4899612876c89fd2b2f7d`。安装过程、真实在线源听音和 CDN 性能测量待验。

## 2026-11-27 Electron 核心迁移、上游同步修复与界面简化（M99–M102）

- **M99 JOOX**　`aurora-core/src/joox.rs` 处理歌曲字段、六档音质及整页聚合。Electron 通过一个 `AsyncTask` 解析整页。缺原生方法时采用兼容实现，原生错误正常上报。覆盖坏 Base64、损坏音质映射、数字类型与输入大小边界。
- **M100 HTTP 音源**　`aurora-source/src/http.rs` 生成平台、歌曲标识和音质请求字段，解析 UTF-8 JSON、播放 URL、有效期和可选密钥。Electron 处理请求、代理、播放地址归一化与切源状态。双路径限制响应为 1 MiB、TTL 数组深度为 128。[HTTP 与 LX 音源说明](./CUSTOM_SOURCES.md)
- **M101 上游同步**　2026-11-27 核对 `ikunshare/kunyin-desktop` 主分支 `fedb737e666d75b90394908f3394726c3ed3f984` 与 2026-11-21 发布的 `v1.1.0`。移植远端整表同步顺序修复。`listBridge.ts` 传递远端顺序，`library.ts` 按歌曲 ID 与平台更新位置，保留本地曲目和 JOOX 条目的相对顺序。位置写入在 SQLite 事务中执行。AV3A、多连接传输与 Apple Music/TTML 的本地接入列入开发方案。[上游版本](https://github.com/ikunshare/kunyin-desktop/releases/tag/v1.1.0)
- **M102 界面**　主导航显示标签，歌曲列表使用平面行，设置采用分隔线。音源管理集中显示当前音源、三种添加方式和已添加项目。

M99 17/17、M100 26/26、Rust `aurora-core` 84/84、`aurora-source` 20/20。NC170–174 覆盖绕过迁移、兼容分支分叉和数字类型处理，恢复后回归通过，汇总见 `work/m99-m100-final-nov27.json`。M101 修前回归通过 2 项、失败 8 项，修后通过 10 项。既有同步 21/21、备份顺序 17/17、备份失败 12/12，见 `work/m101-upstream-audit.json`。

完整 `npm run verify` 和 Windows 打包通过。打包版使用独立配置，通过受控响应验证 JOOX 搜索、LX 链接导入、HTTP 音源启用与播放地址解析、切换入口时转填地址，以及重启后的音源持久化。830 × 540 的测试窗口无横向溢出。预览安装包大小为 95,286,426 字节，SHA-256 为 `85172116bf22f7aa59d0e3fc10820105a117ade939ff6224fe6f86cd47804a37`，未签名。包内 54 个应用文件和 Rust 模块与构建产物一致。证据见 `work/m102-final-verify-nov27.log`、`work/m102-build-win-nov27.log`、`work/m102-package-ui.json`、`work/m102-package-content.json`。实际设备听音和安装过程待验。

## 2026-11-14 M98 无扩展名直链与HTTP/LX入口（历史记录）

现场故障是脚本下载地址被当作POST JSON解析接口，GET可获取并由真实引擎初始化；截图404与生产POST路径共同确认入口误用，未另外POST探测；旧后缀门禁也拒绝正确的无扩展名链接。本文不记录实际源名、主机、凭据或脚本。远程导入已改正文识别，仍走LX离线初始化/JSON schema；本地文件限.js/.json，UI分清两入口与项目类型，明显脚本路径拒绝误存，404/权限/3xx分开提示。HTTPS、禁跳转、12秒/1MiB、默认停用及失败不改状态保留。

生产service/constants+真实.node受控23/23，M97仍21/21；NC168后缀门禁回退13/10、NC169统一消息回退20/3，恢复23/0且fixture源SHA与live一致、.node未变，见`work/m98-nc/summary.json`。M98完整verify/build已退出0，生产IPC+真实native在受控net.fetch下的Electron窗口已验误填拒存/提示与焦点、转填query、无后缀LX/JSON导入默认停用、LX启用/设当前、HTML/404失败不改字节，以及1115×719/800×600无溢出和左栏固定。实际地址隔离GET1次/inspect1次导入LX四平台，默认停用/active null，用户profile哈希未改，没有resolve/播放；work/m98/live-import-summary.json。M98 build:win退出0，95,243,277 B的未签名预览包、54个前端/主进程产物与native匹配证据见§4.47。打包版独立profile完成无后缀导入及生产preload API设置/关闭重启持久化检查（revision3、active/enabled、pageerror0）；此前UI启用/设当前曾成功，后续locator多次超时，不称全部UI稳定。未运行安装向导、未发布/提交或改实际用户profile，无真实源resolve/播放；下方M97历史结果/哈希保持原样。

## 2026-11-14 Electron 优先与 M93–M97（前一阶段事实记录）

- **M93，保留 Rust 时间线/搜索修复**：真实duration贯通显示/seek，未知时长不定位；晚到原生快照不再用旧时长执行seek/play，四源视窗绘制与点击同offset。`work/m93-nc/summary.json` 记NC156–158的定向变红、源码复原及真实 `rust_ui_` 4/4。未验原生真窗口/IME/DPI。
- **M94，共享音频 EOF/seek**：EOF最后generation检查与Ended提交同持state mutex，seek递增也经同边界。真实WAV worker测试覆盖旧EOF不得结束新seek和正常EOF；M94 5/5，NC159退出101后恢复2/2，证据`work/m94-nc/result.json`。force_virtual不是设备听音。
- **M95，原生预备与引擎共享**：Rust自定义源入口保留但未完成原生UI验收；QuickJS引擎提取到`aurora-source`供Electron N-API复用，提取前后SHA一致。NC160映射和NC161 HTTPS策略均令真实Rust行为测试退出101；见`work/m95/`。不据此增加Rust页面。
- **M96，Electron缓存隔离**：`urlCache.ts`复用共享歌曲identity，以源revision namespace隔离地址，旧碰撞键不回读；KG LX同步id=0按hash区分。真实codec+LRU+磁盘9/9；NC162/163各6通过3失败、恢复9/0，四个fixture生产文件SHA与live一致（`work/m96-nc/summary.json`）。
- **M97，Electron音源闭环**：设置→音源接入窄IPC/service/生产getUrl，HTTP六源、LX四源；本地JSON/JS、HTTPS直链、手动接口，默认停用、启停/选择/删除恢复。`userData/data/music-sources.json`原子落盘。AsyncTask后台共享引擎，smoke heartbeat48次；真实types/_qualitys/逐档hash保留。await后切源guard、context key+source同快照与缓存命中返回前currentKey检查均有行为回归；真实rename+预热旧自定义/内建缓存回归修前20/1、修后21/21。NC164 18/3、NC165 20/1、NC166 19/2、NC167 20/1，恢复均21/0，见`work/m97-nc/EVIDENCE.md`。
- **验证与交付**：最后修复后完整verify和Windows预览包构建通过，Rust app/audio/player库149/52/4全过；真Electron独立profile验证了HTTP管理、JSON及真实LX文件导入、取消/坏JSON不变、删除确认/Escape焦点返回、浅深色及1115×720/800×600长名称；设置滚动卷走左分类已修，三个UI文件Impeccable detect为空。已验关闭重启持久化及独立profile打包版LX重新导入/启用，包内main/preload/native一致；未签名安装包与完整证据见报告§4.46。未运行安装向导或改已安装用户资料。
- **仍有边界**：LX `ureq`网络不继承应用代理，部分LX/Node工具API缺失；进程内QuickJS不是OS沙箱。管理UI成功不能替代自定义服务音频、完整下载/加密流、干净安装或主观听音。源使用方法见`CUSTOM_SOURCES.md`，后续功能/性能预算见`RUST_UI_DEVELOPMENT_PLAN.md`；没有本轮性能达标声明。

### M50 历史快照（旧产物尺寸与阶段结论，不是当前基线）

M50 落地纯 Rust 独立桌面应用宿主 `crates/aurora-app`，直接绑定已落地的四大 Rust 原生模块（`aurora-audio`、`aurora-player`、`aurora-library`、`aurora-core`），完全摆脱 WebView 与 Node.js 运行时：
- 纯 Rust 二进制（`aurora-app.exe`）：release 构建仅 `1,928,192 字节`（~1.84 MB），包含原生 Win32 事件循环、双缓冲 GDI 零闪烁视窗、Apple 4-zone 桌面交互布局，相比 Electron 运行时缩减 99.1% 体积；
- Apple HIG 规范系统：`theme.rs`、`components/` 与 `window.rs` 完整实现 4pt 网格、SF Pro 排印、16px/10px/999px Squircles 连续圆角、经典双模式对比度色彩与 44pt 触觉圆形播放按键；
- 现代化 Windows NSIS Unicode 安装程序（`crates/aurora-app/installer/kunyin-rust-setup.nsi`）：开启 `Unicode true` 与 UTF-8 声明，彻底根除中文乱码；生成 `dist/kunyin-rust-1.1.0-setup.exe`（`1,130,435 字节`，~1.08 MB，SHA-256 `9DCEF922650E0340DED5E208900367DB7B5BE39BFCA58A1B1CDF1AA7B6C9DEDF`），支持桌面快捷方式、开始菜单目录、多格式音频文件关联（.mp3, .flac, .wav, .m4a, .ogg）与干净卸载；
- 自动化发布校验脚本：`scripts/m50-pure-rust-native-gui-tests.mjs`（`npm run test:m50`）与 `cargo test --manifest-path crates/aurora-app/Cargo.toml` 11/11 项测试 100% 通过。

## 2026-11-14 交接与 Rust 路线评估（仅文档）

**判断：保留共享 Rust 核心，逐步迁移；必要时重建壳层，当前不建议将整个 Rust 端或全项目推倒。** 用户要求本轮写交接、打源码包、独立衡量路线，明确暂不改代码。本节是供下一轮安排工作的建议，不是已实施改造或最终技术栈决定。

### 当前三条路径的实际状态

| 路径 | 已有证据 | 仍有缺口 |
| --- | --- | --- |
| Electron + Vue + N-API | M92 有发布包与本机装-启-卸记录；成熟的页面、六源编排、歌词与桌面集成；2026-11-14 verify 退出 0 | 干净机器和主观听音尚未验收；共享核心仍有双桥/兼容路径需要对账 |
| `crates/aurora-app` 原生壳 | M76–M90 本地曲库、歌词、EQ、四源搜索与单曲播放切片；M90 exe 8,517,632 B、NSIS 包 3,855,154 B，载荷核对通过；本轮 Rust 测试 133 + 3 项全过 | 与六源、下载、插件、详情、账号同步、托盘/媒体控制、IRS 等生产能力未对齐；真实窗口、输入、设备、安装验收未完成 |
| `src-tauri` 验证壳 | 复用共享 Rust crates，46 个 command 声明；配置的前端为 `../out/renderer` | 与 Vue 的显式命令/事件契约不完整，通用动态调用失败会记 warn 后回 null，若干特判也会吞错回默认值；本轮 `cargo check --offline` 退出 101，未获得当前可构建结论 |

**有产物、测试通过、用户可完整使用是三个不同结论。** `npm run test:m50` 等历史脚本名中的 Full / 100% 不能当作产品验收证书。Rust app 的 QQ / WY 当前只显示第一页 30 条（`has_next` 未接入口），QQ 的 ekey 加密响应明确拒播，WY 仍走免加密端点；顺序流没有 Range 快速 seek，同步 ureq 读取不能即时取消。此类端到端缺口比继续增加 UI 文件数量更应优先处理。

### 为什么不从零重写

- 可复用资产已有：`aurora-core` 提供解析、匹配、网络和数据契约；`aurora-audio` 有解码、缓存、DSP、输出；`aurora-library` 有 SQLite 仓储；`aurora-player` 有会话状态机。原生壳和 Electron 桥已经共用部分能力，重写会重新付出协议、格式与边界修复成本。`aurora-native` 当前依赖 core/player/audio，未依赖 library；不能把四个共享 crate 的存在写成均已通过 N-API 接通。`aurora-player` 是确定性播放时间线，不能单独当作实际解码/输出引擎。
- 主要集中度风险在壳：2026-11-14 原生 app 共 26 个 `.rs`、15,196 行（含测试），`window.rs` 4,581 行 + `state.rs` 3,626 行约占 54%。这提示可拆事件路由、应用服务和视图状态，但行数本身不证明必须重写。Electron 渲染层约 40,215 行 `.vue` / `.ts`，含大量 vendored 歌词代码；两边代码行数不能换算迁移完成率。
- 换壳的主要成本是输入法、键盘焦点、列表交互、窗口/DPI、歌词、系统集成与设备行为。继续保留成熟 Vue UI 能减少界面重做成本；最终是否用 Tauri 或纯原生壳，应让同一功能切片的实现与验收成本给出答案。

### 先纠正调查中不能下定论的点

- 没有显式 `WM_IME_COMPOSITION` 处理不等于中文输入必坏；原生窗已有 `WM_CHAR` 与默认消息处理。应实测中文组字、候选窗、提交/删除和粘贴。
- `src-tauri/ui/main.js` 是旧 demo；当前 `tauri.conf.json` 指向编译后的 Vue 前端，不能由旧 demo 的 11 个 invoke 推导另外 35 个 command 没有 UI 调用方。应逐项对账 `src/renderer/src/tauri-bridge.ts`、真实 Vue 调用与 Rust 命令/事件。已见的具体缺口：`library.moveSong` 动态生成 `library_moveSong` / `{ args }`，后端要求 `library_move_song` / 命名参数；renderer 使用的 `nativePlayer.play` 会生成未注册的 `nativePlayer_play`；所有 `on*` 目前只给空退订函数。桥接的类型断言并不能证明兼容。
- Tauri 构建错误是 `failed to read plugin permissions`，读取 `.../2026-09-06/xie/kunyin/kunyin-neo/src-tauri/target/debug/build/tauri-7c366638545be50e/out/permissions/app/autogenerated/commands/app_hide.toml` 时 `os error 3`。当前 checkout 在 `2026-09-06/1/`，旧绝对路径/缓存是待查假设；未在独立 target 重编前，不能归因为 tauri-build 转义 bug 或仓库代码错误。WebView2 在本机已安装也不能证明此壳已可用。
- `bridge.ts` 与 `bridge-runtime.js` 都在生产路径使用，分别有 103 / 86 个 `native*` 导出，去重 107。69 个符号在 `src/` 桥外有引用；另 38 个无引用，其中 26 个在测试脚本出现。此为静态名字统计，不能证明执行覆盖率，更不能据此删除所谓死代码。

### 下一轮的推进顺序与退出条件

1. **先立验收表**：按六源、搜索分页、播放/取消/seek、曲库/歌单、歌词、下载、同步、窗口/输入/设备逐项列 Electron 现状、原生核心、原生壳和 Tauri 的支持状态及实测结果；未知项保留未知。
2. **只选一个用户闭环**：从搜索到播放及取消/失败反馈等可观察流程开始，把编排从宿主搬到可测试的共享 Rust 服务；保留适配层、旧数据格式和回退入口，同步核对两份 N-API 桥。用行为测试与必要的 NC 保护真实调用路径。
3. **限定壳实验范围**：用独立 target 排除 Tauri 缓存问题，再用同一闭环比较复用 Vue 与拆分 Win32 壳。一次只推进一个壳实验；在确认输入、DPI、键盘、歌词和设备交互之前，不扩成第二套完整产品。
4. **有证据再决定重建**：若整理壳仍无法隔离 UI/业务、基础交互反复返工且维护成本显著高于新薄壳，则新建宿主/适配层，继续使用四个共享 crates。切换默认宿主的条件是核心功能对齐、真实设备/安装验收和数据迁移可回退，不以二进制小或文件数多为准。

### 本轮验证与交付边界

2026-11-14 对 `ed74b84` 代码基线复跑 `npm run verify` 退出 0；在 `crates/aurora-app` 执行 `cargo test --locked`，133 个 lib 测试 + 3 个 main 测试通过，doc tests 0。Tauri 同目录旧缓存构建仍失败，未修复。没有重跑安装器/真实播放/听音验收，没有修改产品源码、测试、构建配置或依赖。随包包含更新后的交接资料；准确 commit、条目数、大小和 SHA-256 放在包外回执，避免归档自引用。

## Rust 迁移地图

已落地：

- `crates/aurora-core`：歌词、扫描、设置、元数据、Provider DTO、同步边界、主题 profile。
- `crates/aurora-audio`：本地解码、PCM 队列、Windows WASAPI shared 输出边界、QMC2 解密、ReplayGain DSP 参数边界、远程播放格式协商与缓冲水位 shadow session。
- `crates/aurora-library`：SQLite 曲库 schema、歌单和曲目 CRUD、FTS5 搜索。
- `crates/aurora-player`：播放会话状态机。
- `crates/aurora-app/src/remote_audio.rs`：酷狗单曲 getUrl 解析、HTTPS 逐跳重定向校验、256 MiB 上限、64 KiB 首段缓冲后渐进写入 `StreamCache` 并接入远程 `NativeAudioSink`（M86/M87）。M88 已接酷我在线搜索；M89 已接酷我单曲渐进播放、authst DPAPI 存取与设置页验证/清除；M90 已接 QQ / WY 搜索结果与单曲渐进播放，具体限制见本文件 M90 记录。
- `crates/aurora-native`：Electron N-API 适配层。
- `src-tauri`：独立 Rust/Tauri 验证壳。

Electron/TypeScript 主链仍负责在线 Provider 编排、远程普通流播放、完整 EQ/SRS/IRS 混音、生产设备输出接管、桌面主窗口、托盘和同步 UI。迁移应保持旧路径可回退。

## 目录入口

- Electron 主进程：`src/main/`
- Renderer：`src/renderer/src/`
- Native bridges：`src/main/native/bridge.ts` 与 `src/main/native/bridge-runtime.js`，都在使用
- Rust 核心：`crates/aurora-core/src/`
- Rust 音频：`crates/aurora-audio/src/lib.rs`
- N-API：`crates/aurora-native/src/lib.rs`
- Tauri 验证壳：`src-tauri/`
- 回归脚本：`scripts/`
- 项目记忆：`MEMORY.md`

## 环境与命令

建议使用 Node.js 22.23.2 和 npm 10.9.8。Rust 命令使用 `cargo`；如果 PATH 未包含 Rust，可使用 `C:\Users\Administrator\.cargo\bin\cargo.exe`，或运行 `scripts/native-build.mjs` 的 PATH 注入逻辑。

```powershell
npm ci
npm run native:setup
npm run native:build
npm run build
npm run verify
# 以下为按改动范围选择的定向检查，不表示本轮全部重跑
npm run test:m36
npm run test:m37
npm run test:m38
npm run test:m39
npm run test:m40
npm run test:m41
npm run test:m42
npm run test:m43
npm run test:m44
npm run test:m45
npm run test:m46
npm run test:m47
npm run test:m48
npm run test:m49
npm run build
npm run build:win
```

Rust 定向检查（仓库根和 `crates/` 都没有 workspace Cargo.toml，须指定 manifest；Tauri 本轮失败原因见上文）：

```powershell
cargo test --locked --manifest-path crates/aurora-app/Cargo.toml
cargo fmt --manifest-path crates/aurora-audio/Cargo.toml -- --check
cargo test --manifest-path crates/aurora-audio/Cargo.toml --lib
cargo check --manifest-path crates/aurora-native/Cargo.toml
cargo test --manifest-path crates/aurora-native/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml
```

`npm run test:m49` 覆盖 Windows 发布安装包二进制完整性、SHA-256 校验和、blockmap 与 Rust 原生模块注入验证。全仓 lint 如果扫描到未跟踪 `work/` 脚本，应使用正式源码范围的 scoped lint，不要把临时脚本加入提交。

## 2026-10-25 全仓巡检与缺陷修复批（事实记录）

本批次按「先看开发文档、再检修 bug 与写得蠢的地方、改法自行决定」执行，覆盖 14 个主题批次、79 个已跟踪文件修改与 19 个新增文件（共 98 个代码/工程文件，`git diff --shortstat -- . ':(exclude)<本报告>' ':(exclude)MEMORY.md' ':(exclude)DEVELOPMENT_HANDOFF.md'` = 9668 insertions(+), 856 deletions(-)；排除全部 `.md` 的权威口径为 `git diff --shortstat c856e56 HEAD -- . ':(exclude)*.md'` = 97 files changed, 9655+, 856-；连同两处记档与本报告合计 101 个文件）；逐条明细（文件:行号 / 改前 / 改后 / 为什么 / 对应测试名）与负向对照记录见仓库根 `kunyin-neo-remediation-report-2026-10-25.md`。

- 新增 13 套安全回归脚本并聚合为 `npm run test:safety`（本轮新建的 script，13 段；`test` 链由基线 16 段变 17 段），`npm run verify` 经 `npm run test` 自动覆盖；`scripts/preflight.mjs` 只校验 native 产物与 `out/renderer/index.html` 是否就绪，缺产物时提示改用 `npm run verify:full`，不自动构建。
- 复跑命令：`npm run verify`（全链）、`npm run test:safety`（仅安全回归）、`cargo test --manifest-path crates/aurora-audio/Cargo.toml --lib`、`cargo test --manifest-path crates/aurora-core/Cargo.toml --lib`。本轮实测：`npm run verify`、`npm run test`、`npx vue-tsc -p tsconfig.web.json --noEmit`、`npx tsc -p tsconfig.node.json --noEmit`、`npx eslint --quiet src`、`git diff --check` 均退出码 0；`cargo test` 六 crate 全绿（aurora-audio 48 / aurora-core 70 / aurora-native 5 / aurora-app 25 / aurora-library 5 / aurora-player 3，均 0 failed）；七个 crate 的 `cargo clippy --all-targets`（先 `touch` 源文件强制重检）均 0 条诊断。
- 已知未做项：`src/main/providers/kw/index.ts` 的 11 处 `.catch(() => '')` 未动（改动会变更渲染层空态契约，需产品先定义「无结果」与「失败」的展示约定）；本地音乐 `filePath` 的媒体根目录白名单需产品定义根目录后才能落地。`cargo clippy` 的既有诊断已不再是遗留项：87 处（aurora-audio 11 / aurora-core 14 / aurora-native 4 / aurora-app 56 / aurora-library 1 / src-tauri 1）经「诊断行文本是否在基线 `git show c856e56:` 里已存在」逐条比对（全部命中）确认为历史遗留后，在第 13 个提交 `126d635` 里一次性清零，七个 crate 现均 0 诊断。
- 本批已拆成 13 个批次提交 + 其后若干纯文档提交（基线 `c856e56`；13 个批次 = 10 个代码/测试批 + 回归基础设施 + 文档 + clippy 清零，代码 tip 是 clippy 批 `126d635`；纯文档部分是记档口径订正、格式化债留档、提交数收敛、端到端打包实测留档、证伪表述订正，总数以 `git rev-list --count c856e56..HEAD` 现算，不写死具体数字；仓库未配置 remote，未推送）；端到端打包链路已实测跑通（`npm run build` → `electron-builder --dir` → `electron-builder --win nsis` 均退出码 0，产物 `dist/kunyin-desktop-1.1.0-setup.exe` 98,706,655 B；已实测启动未安装形态的 `dist/win-unpacked/kunyin-desktop.exe`（可见窗口 `坤音neo` 1020×660 与 `桌面歌词` 544×248、`renderer-console` 0 条）；NSIS 包也已实测装-启-卸-重装全通、真机播放亦已实测解码器在出非静音样本（详见下一条），仅干净机器验收与用耳朵确认出声未做）、未改动 `PROJECT_STATUS.md`（该文件在仓库中并不存在）。提交后复跑 `npm run verify` 退出码 0；拆分完成时对 12 个提交逐个 `git checkout --detach` 复跑 `npm run verify` 亦均为 0（此后文档订正只 amend tip，前 11 个提交 hash 未变）。上列数据只记录事实，不构成本项目的验收通过结论。
- 历史哈希提示：`MEMORY.md` 与 `CHANGELOG.md` 里 M0–M7/上游同步的短哈希在本仓库不可解析（根提交即基线 `c856e56`；`git rev-list --count --all` 随本轮记档增长，需要时现算），属历史记账；复现本轮只认 `c856e56` 与 `c856e56..HEAD`。
- 安装包与安装器核对（两部分，均已实测）：① 载荷：`7za l` 列载荷 + `7za x` 解到临时目录与 `dist/win-unpacked` 全量比 sha256 —— 83 文件一一对应、83/83 字节相同、解压 317,894,257 B，`resources\app.asar` 内 `package.json` 为 `kunyin-desktop@1.1.0`。② 安装器本体：`"dist\kunyin-desktop-1.1.0-setup.exe" /S /D=<临时目录>` → `INSTALLER_EXIT=0`、14.5 s、85 文件（83 个同 sha256 + 卸载器 483,238 B + 图标 361,102 B）；从安装目录启动起得来（两个可见窗口）；`Start-Process '<install dir>\Uninstall kunyin-desktop.exe' -ArgumentList '/S','/currentuser' -Wait` → `UNINSTALL_EXIT=0`、目录 + `HKCU\...\Uninstall\f91cd2b7-2c09-5e38-a631-9981445bd836` + `HKCU\Software\f91cd2b7-…` + 开始菜单/桌面两个 `.lnk` 全清而 `%APPDATA%\kunyin-desktop` 888 文件保留；卸载后可重装 85 文件。未做：干净机器（无既有 `%APPDATA%`/注册键）验收。
- 真机播放核对：点「播放全部」后 `kunyin://stream/<hash>` 回 `206 audio/mpeg`；`src/renderer/src/stores/player.ts:95` 的 `new Audio()` 从不入 DOM，故 `document.querySelectorAll('audio')` 恒为 0（早先判「没播放」是探针假阴性）；正确探针是 CDP `Runtime.evaluate(HTMLAudioElement.prototype)` → `Runtime.queryObjects` → `callFunctionOn` 里 `captureStream()` 喂 `AudioContext` + `AnalyserNode`（fftSize 2048），8 次 `getFloatTimeDomainData` 的 RMS `0.0998…0.5477`、峰值 `0.2571…1.011`，`currentTime` 4 s → 8 s；本机音频端点 `扬声器 (Realtek High Definition Audio)` 状态 OK。未验：用耳朵确认扬声器真的响（无法监听系统输出）。
- 旧安装残留：本机 2026-10-10 的 `%LOCALAPPDATA%\Programs\kunyin-desktop`（`app.asar` 62,659,722 B / sha256 `6d0060c1…cf36`）在首次安装时被 NSIS `uninstallOldVersion` 宏静默删除（`node_modules\app-builder-lib\templates\nsis\include\installUtil.nsh:142` 读旧键 `UninstallString` → `:224` `ExecWait` → `:227` TryInPlace → `:241` DoesNotExist，目录被删而键未清），`HKCU\...\Uninstall\KunyinNeo` 现指向已不存在的目录；本轮未修也未删（键导出在 `installer-verify\uninstall-key.reg`），旧开始菜单 `昆音\`、`鏄嗛煶\` 下 4 个死链同样保留未动。

## 2026-10-25 主窗口无级尺寸与视觉细则批（事实记录）

按用户指示「上下条颜色对不齐，圆角小了，窗口尺寸改成无级切换」执行，代码改动 19 个文件（`git diff --shortstat` 18 改 1 新增：275 insertions(+), 73 deletions(-) 外加未跟踪的 `scripts/window-size-slider-tests.mjs`）。

- 上下条配色：`src/renderer/src/layouts/MainLayout.vue:39`/`:52` 撤掉 `glass-thin`/`glass-surface` 叠加，改由 `src/renderer/src/components/AppToolbar.vue:139` 的 `border-bottom`、`src/renderer/src/components/PlayerBar.vue:224` 的 `border-top` 各出一条 1px 发丝线；浅色/深色两套主题下五段区域的众数颜色分别统一为 `rgb(248,248,245)` / `rgb(37,37,39)`。
- 圆角：`MainLayout.vue:102` 24px、:112 26px（主面板更大，刻意不同级），`PlaylistCard.vue:32` 18px、`DetailHeader.vue:87` 20px、`PlayerBar.vue:271` 与 `SongRow.vue:304` 12px、`BaseBtn.vue:21` 回 `var(--form-radius)`（`assets/base.css:50` = 10px）。
- 无级窗口尺寸：设置字段 `windowSize: { width, height }`（`src/common/types/settings.ts:79`，默认 1114x718 在 :364）替代 `windowSizeId`；区间常量 `src/common/constants.ts:203-205`；设置页两条 range 滑杆（`SettingBasic.vue:149-176`，`@input` 实时 `setSize`、`@change` 才落盘）；主进程在 `src/main/windows/main.ts:69-73`、`src/main/ipc/handlers/window.ts:29-30`、`src/main/store/settings.ts:41` 的 `clampWindowSize`（`load()` :215 / `updateSettings()` :276）三处夹紧；旧 `windowSizeId` 在 `src/main/store/settings.ts:124-129` 迁移后删除，`WINDOW_SIZE_LIST` 仅剩迁移在用。
- 滑杆上限跟随屏幕工作区：`SettingBasic.vue:33-43` 用 `window.screen.availWidth/availHeight` 与区间常量取交集作 `:max`（:158/:172）。起因是实测请求 `{1920,1200}` 实得 `1920x1104`（OS 截断）而界面仍显示并落盘 1200 px；修复后同一探针读到高度滑杆 `{min:540, max:1104}`。
- 复跑命令：`npm run lint:gate`、`npm run typecheck`、`npm run build`、`npm run test`（18 段，末段 `npm run test:window-size`）、`git diff --check`，本轮实测均退出码 0。新增 `scripts/window-size-slider-tests.mjs` 做过反向对照：把 `:max="maxWidth"` 改回裸 `WINDOW_WIDTH_RANGE.max` 后以断言失败退出 1，还原后退出 0。
- 运行态验收用真实 Electron 进程 + CDP 探针完成，脚本放在仓库外（`..\probe-artifacts`）以免被 `eslint .` 扫到；`@input` 跟手（1114→1002 且未落盘）、`@change` 落盘、重启还原、旧档位 `windowSizeId: 0` 迁移为 829x541 均已实测。未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 原生 Sink 时长上报与 FLAC 兜底批（事实记录）

- 原生 Sink 上报真实时长：`crates/aurora-audio/src/sink.rs` 的 `SinkInternalState.duration_frames` 此前是死字段（:223 声明、:298 构造 `None`、:513 读取派生 `durationMs`，无任何写入点），`NativeSinkSnapshot.duration_ms` 恒 `null`。现 worker 解码首块时在同一把 decoder 锁内取 `dec.info().and_then(|info| info.duration_frames)`（:604-608），并在既有 state 锁块里 `if guard.duration_frames.is_none()` 只写一次（:629-630），锁序保持 decoder→state。
- 界面后果与恢复：`src/renderer/src/stores/player.ts:160` 只在 `snapshot.durationMs != null` 时写回 `duration`，故无标签/下载曲目（`item.duration` 为 0）在原生路径下总时长永远 `--:--`、进度条永远 `scaleX(0)`（`PlayerBar.vue:127` 的 `duration <= 0` 判 `disabled`，:42-45 的 `fmt` 回 `--:--`）。修后真机 CDP 读到 `0:02 / 6:01`、`scaleX(0.00556021)` → `scaleX(0.0221772)`，主进程同步报 `durationMs: 361677`。
- FLAC 兜底修复：`src/main/modules/download/manager.ts:176` 把 3 字节块长按 4 字节读（`readUInt32BE(5)` → `readUIntBE(5, 3)`），4 字节读会连 `buf[8]`（STREAMINFO 体首字节 = min block size，真实文件恒非 0）一起读进来。实测 `D:/text/Haunt Muskie - C418.flac` 头 42 字节 `66 4c 61 43 00 00 00 22 04 00 04 00 00…`：4 字节读 8708、3 字节读 34 —— 原生模块缺席时这条兜底对每一个真实 FLAC 都返回 `null`。
- m59 夹具自伤：`scripts/m59-rust-heavy-backend-tests.mjs:149-152` 补 STREAMINFO 块头长度字节；原夹具块头 4..8 全 0，被 `crates/aurora-core/src/download.rs:311-331` 按契约拒收，断言恒 `null`。`scripts/native-core-safety-tests.mjs:252-257` 加正负双向守卫（负向断言会扫注释，注释里不得复写被禁字面量）。
- 复跑命令：`npm run test:m43`、`npm run test:m59`、`npm run test:safety`、`npm run verify`（18 段）、`git diff --check`，本轮实测均退出码 0；新增断言做过反向对照——修前 `snap1.durationMs` 为 `null` 时 m43 断言失败。
- 未做：干净机器验收、用耳朵确认出声。`crates/aurora-native/index.d.ts` 是 `npm run native:build` 的生成物刷新，随本批一并提交。

## 2026-10-25 试听列表语义与死代码收敛批（事实记录）

按「检修 bug 与写的很蠢的地方、改法自己决定」继续巡检，本轮代码改动 10 个文件、删除 1 个文件（`git diff --stat` 10 files changed, 16 insertions(+), 62 deletions(-)，外加 `git rm` 掉的 81 行视图）。

- 死参数：`addToTrial(item, atHead)` 的 `atHead` 全链恒 `false`（`src/renderer/src/stores/player.ts:927`/`:951` 两个调用点硬编码），私有 `addToPlaylistAtHead`（`src/main/store/library.ts` 原 :304-323）只被这一处引用，头插分支不可达。现签名收成 `addToTrial(item: MusicItem): Promise<void>`（`src/common/types/ipc.ts:620`），`src/preload/index.ts:130`、`src/main/ipc/handlers/library.ts:108`、`src/main/store/library.ts:146-150` 同步去掉该形参，并删除 `addToPlaylistAtHead`。
- 假注释：`src/main/store/library.ts:8-9` 原写「atHead 由设置 trialListAddToHead 控制」，而 `trialListAddToHead` 在 `src/`、`scripts/`、`docs/` 与三份根文档里除该行注释本身外零命中。现改为只描述真实行为（追加到末尾、不头插、不去打乱既有顺序，重复曲目由 `addToPlaylist` 去重）。
- 死导出：`src/common/constants.ts` 原 :168-181 的 `LIST_IDS` 与 `FixedListId` 在全仓 `.ts/.vue/.kt/.rs/.mjs/.md` 里只有定义处两行命中，已删除；文件末尾现直接接 `GET_URL_ENDPOINT`。
- 不可达视图：`src/renderer/src/views/LocalPlaylistView.vue`（81 行，`local/:type` 路由，`type==='recent'` 映射到 trial）全仓无 `router.push` / `<RouterLink>` 指向——左栏试听列表入口 `src/renderer/src/views/PlaylistsView.vue:653` 走的是 `selectLocal()` 选中态；只有手输 hash 或 `src/renderer/src/main.ts:62` 恢复 `LAST_ROUTE_KEY` 才到得了。连同 `src/renderer/src/router/index.ts` 原 :53-57 的路由一并删除，旧 hash 由 :54 的 `{ path: ':pathMatch(.*)*', redirect: '/search' }` 兜底回搜索页。
- 幽灵文案：`README.md:32`、`src/common/types/ipc.ts:601`、`src/main/store/db.ts:8`、`src/renderer/src/stores/library.ts:11` 四处把试听列表写成「最近播放」。事实是两套记录并存：`play_events`（`src/main/store/playlog.ts:30`）每次播放都写，`trial` 歌单只由 `trackTrial`/`playInTrial` 显式累积；数据层已被 `src/main/store/recommendation.ts:45-72` 消费并按 `COALESCE(stats.last_played_at, 0) DESC` 排序，但产品侧从未做按时间倒序的视图。本轮只把文案对齐到既有实现，**不新增该视图**（那是产品决策，不是缺陷修复）。
- 复跑命令：`npm run lint:gate`、`npm run typecheck`、`npm run build`、`node scripts/preflight.mjs`、`npm run test:m46`、`npm run test:window-size`、`npm run test:safety`、`npm test`（18 段）、`git diff --check`，本轮实测均退出码 0。负向对照两条：`addToTrial(plain, false)` 触发 `error TS2554: Expected 1 arguments, but got 2.`；`import { LIST_IDS } from '@common'` 触发 `error TS2305: Module '"@common"' has no exported member 'LIST_IDS'.`——还原后两文件 sha256 与改前一致。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 播放队列、歌词缓存、同步覆盖与音频设备批（事实记录）

- 渲染层四处：`src/renderer/src/stores/player.ts` 的 `playItem` 新增 `opts.indexHint`（:907 声明、:920-921 取用并夹取、:922-928 保留 `findIndex` 兜底），`step()` 在 :1162-1165 回传本轮 `i`——`playNext`（:1012-1032）会在当前位保留同一首歌两份，按身份 `findIndex` 只取第一个，落点被打回 0 后同一首无限重播；顺带删掉零调用点的 `removeFromQueue`（原 :1031-1046 + :1336 导出）。`AccountLoginDialog.vue:23-25` 加 `disposed` 卸载标记，:47/:54/:75/:95-101 四处守卫挡住「点开立刻关」后仍在组件之外活下来的二维码轮询与主进程扫码会话。`src/renderer/src/stores/library.ts:113-118` 把曲库变更广播改成 150ms 防抖（`scheduleRefresh`），`ListAddDialog.vue:34` 那种逐条 `await addToPlaylist` 的循环不再放大成 N 次全量 IPC。`PlaylistsView.vue:581/:587-588` 给向下拖拽补 `targetIndex - 1`，与 `src/main/store/library.ts:187-203` 的「先摘再插」对齐。
- 主进程五处：`src/main/modules/sync/listBridge.ts:288-323` 整表覆盖时只删「远端确实能表达」的曲目（`songToJson` 对 local/joox 恒返回 `{}`，原逻辑会把它们当远端已删逐个清掉）；`src/main/ipc/handlers/player.ts:179/:186/:191-195` 引入 `providerFailed`，请求失败且回退后仍无主歌词时只写 `setCachedLyricMiss`（`FALLBACK_PENDING`），不再把一次断网固化成永久空词；`src/main/ipc/handlers/settings.ts:23` 抽出 `applySettingsChanged` 作为「改设置后连带动作」的唯一出口，`src/main/modules/backup/index.ts:175` 的恢复路径改调它；`src/main/store/settings.ts:93` 把 `load()` 的全部不变量抽成 `normalizeSettings`，`updateSettings`（:265）也走同一套，备份里的越界值不再原样落盘；`src/main/modules/download/manager.ts:1000-1021` 的 `removeTask` best-effort 连 `${filePath}.tmp` 一起删——paused/failed/waiting 的任务只剩临时文件时（:980/:992 靠残留 `.tmp` 续传），任务记录删掉后它永久残留。
- Rust 三处：`crates/aurora-audio/src/lib.rs:403-408` 新增 `SharedPcmQueue::volume_state()`，`switch_device` 改成「读旧 queue 音量（:752）→ 开设备（:754）→ 写新 queue（:755）→ `*self = new_controller`（:764）」，原实现只搬 stream 留着旧 queue，生产者会往无消费者的队列里推（音量与静音存在 queue 的原子而非 stream 上）；`crates/aurora-audio/src/sink.rs:445-453` 让 seek 把 `Ended` 复位成 `Paused`，此前 `Ended` 只有 `stop()` 能清除、play 门承诺的「seek 重播」永远走不通；`crates/aurora-core/src/network.rs:162-174` 在起点已在或超过文件末尾时返回空区间 + `is_final`，不再拼出 `bytes=1000-999`（服务端 416），并追加 `#[cfg(test)] mod tests`（:227-305，5 条）钉住四类边界。`src/main/native/bridge.ts:1798/:1809` 同步 TS 镜像。
- 守卫脚本：`renderer-player-state` 6 → 7 小节、`renderer-lifecycle` 28 → 31、`net-and-lyric-cache` 32 → 35、`main-process-audit-fixes` 24 → 27（I-13a/b/c）、`audio-engine-safety` 26 → 28（L-1）；既有断言 0 删除、0 削弱。
- 复跑命令：`npm run verify`（18 段，含 `test:safety` 的 13 套）、`npm run lint:gate`、`npm run typecheck`、`git diff --check`，本轮实测均退出码 0；`cargo test` 需 `export PATH="$HOME/.cargo/bin:$PATH"` 并进入各自 crate 目录（仓库根无 Cargo.toml）：`cd crates/aurora-audio && cargo test --quiet` → 48 passed，`cd crates/aurora-core && cargo test --quiet` → 75 passed。
- 负向对照 10 条全部变红并逐字节还原（NC-39…NC-48，明细见 `kunyin-neo-remediation-report-2026-10-25.md` §5）。其中一条第一次是假绿：`indexHint\s*:\s*i` 没有词边界，`index.value` 的首字母就蹭过去了，收紧成 `i\b` 后才变红。
- 一条环境坑（Windows）：`fs.copyFileSync` 还原后 sha256 一致，但 cargo 可能仍复用旧 rlib（CopyFile 保留源文件 mtime），需要 `utimesSync` 触碰源文件再重跑。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 同步编解码往返与备份解压边界批（事实记录）

- `src/main/modules/sync/codec.ts`：`eachQuality`（:401-406）把 `q.displaySize ?? sizeLabel(q.filesize)` + `if (!disp) continue` 改成 `q.displaySize?.trim() || sizeLabel(q.filesize) || ''`，远端缺 `size` 字段的音质档不再整档消失；`asLong`（:478-486）两个分支都改成 `Number.isSafeInteger`，字符串先 trim 且只认 `^-?\d+$`，`Number('')` / `Number(false)` / `Number([])` 不再退化成 `id=0`；`parseKgQualities`（:174-211）写入 `hash: strNonBlank(obj.hash)`，`kgQualitiesJson` / `kgQualityListJson`（:427/:436）回写 `if (q.hash) obj.hash = q.hash`；`songToJson`（:306）的 `default` 改为 `const _never: never = item`，local / joox 走显式 `case`。
- `src/main/modules/sync/crypto.ts`：新增 `MAX_INFLATED_BYTES = 32 * 1024 * 1024`（:71），`decompressMsg`（:83-85）与 `decompressGzipBytes`（:90）都传 `maxOutputLength`；删除零引用的 `generateAESKey` 并去掉 `randomBytes` 导入。
- `src/main/modules/backup/index.ts`：新增 `MAX_LX_BACKUP_BYTES = 64 * 1024 * 1024`（:236），`decompressIfGzip`（:238-240）传 `maxOutputLength`；`parseLxPlaylists`（:245）把解压包进 try/catch，超限返回 `null`。
- `src/main/providers/kg/item.ts`：`addQ`（:35-48）新增 `hash?: string` 第 6 参并写进 `q[id].hash`，8 个调用点（:84/:87/:92/:97、:154/:156/:160/:164）全部补齐。
- `src/common/types/music.ts`：`Quality` 增加 `hash?: string`（:26）；删掉重复声明两遍的 `LocalMusicItem`（保留 :113-116 那份）。
- 守卫脚本：新增 `scripts/sync-codec-roundtrip-tests.mjs`（23 条断言、7 小节），挂进 `test:safety`（13 套 → 14 套，`test` 链仍 18 段）；既有断言 0 删除、0 削弱。
- 复跑命令：`npm run verify`（18 段）、`npm run typecheck`、`git diff --check`，本轮实测均退出码 0。
- 负向对照 5 条（NC-1…NC-5）全部变红并逐字节还原：`asLong` 退回 `Number` / `Math.trunc` → 0/23 通过、kg hash 不回写 → 4/23、缺 size 整档丢弃 → 6/23、QQ hires 不改名 → 9/23、gunzip 无上限 → 14/23；还原后 `codec.ts` / `crypto.ts` 与改前逐字节一致。
- 未做：干净机器验收、用耳朵确认出声。
## 2026-10-25 歌词解析与音频标签边界批（事实记录）

接 M65 继续巡检此前从未覆盖的两个模块：歌词解密解析 `src/main/crypto/lyric.ts`（564 行）与音频标签读写 `src/main/tag/`（ogg 371 / mp3 308 / flac 258 / flacBlock 143 / image 69 行）。先派两个只读审计子代理各走一遍，协调者逐条独立复现后才动手。

- `src/main/crypto/lyric.ts`：`parseKrc` 的 `rxWord = /<(\d+),(\d+),(\d+)>([^<]*)/g` 只吃标签之后的散字，正文靠 `textContent += wm[4]` 累积，首个标签前的文本与整行无标签的行正文全丢（`providers/kg/lyric.ts:139` 拿 `lrc` 当「歌词存在与否」的唯一判据，丢字等于整行消失）；改为新增 `rxWordClean = /<-?\d+,-?\d+(?:,-?\d+)?>/g`，用 `plainText = cleanLine.replace(rxWordClean, '').trim()` 取代累积。`parseKuwo` 的 `isRoma = hasTags && allZero && !!clean && isLatin`（:382）把 `<0,0>` 占位的整首英文歌判成音译并吞掉，收紧为 `perSyllable = line.wordTimings.length >= syllablesOfLine` 且要求上一主行非拉丁正文；重复时间戳配对改用 `mainFirst = line.hasTags && !next.hasTags` 判主唱词（原实现让 `[主唱词][译文]` 丢主行、`[译文][主唱词]` 整体前移一行且首行译文必丢）；`parseKrcLanguage` 新增 `transType` 只取第一个非 0 类型（原实现把所有 `type !== 0` 串进同一 transList，多语言译文整体错行）；`decryptKrc` 的裸 catch 补 `console.warn`，与 `decryptQrc:100-105` 同口径。
- `src/main/providers/kg/lyric.ts:92`：「逐行」徽标永不出现——`charOut` 对每行都 push `timeTag + chaseContent`，空正文时 `"[00:02.000]"` 仍为真值使 `r.char` 恒真；改为 `if (/<\d{2}:\d{2}\.\d{3}>/.test(r.char))`。
- `src/main/tag/flac.ts`：写侧原只替换「第一个」PICTURE 且不看 `pictureType`，而读侧 :56-63 每遇 type=3 就覆盖、最后一个生效——换封面失败且顶掉艺人照；改为先把全部 metadata 块读进内存，用 `isFrontCover(block)` 定位最后一个 type=3 块按 kept 重建。另修两处：无新封面时 `pictureIndex` 停在 -1 导致所有 type=3 块被丢弃（`fillAudioTags` 只补 artist 就顺手删封面），去掉 `picture &&` 守卫并改 `payload: picture ?? block.payload`；`writeBlock` 增加 0xffffff 上限，超限抛 `FLAC 元数据块最大 16MiB…`（原实现静默截断，17MiB 封面 declared 1048618）。
- `src/main/tag/mp3.ts`：`readMp3` 改为 `parseFrames(tagData.subarray(0, total), header[3], header[5])`，unsync 走 `removeUnsync`、扩展头按 v2.4 synchsafe / v2.3 `readUInt32BE + 4` 跳过，首帧 ID 不像帧 ID 且未解析出任何帧时返回 `null`（原实现忽略这两个标志且解析失败返回 `{}`，绕过 `index.ts:78` 的 null 保护，实测把原 TIT2/TPE1/APIC 静默抹成只剩 `{"album":"NewAlbum"}`）；补 ID3v2.2（`V22_FRAME_IDS` / `idLength=3` / `headerLength=6` / `decodeApicFrameV22` / `skipNullTerminated`）；`skipSize > fileSize` 抛错并把建流移到校验之后（否则校验失败时 .tmp 句柄未关，Windows 上 EBUSY 删不掉）；写侧删掉 `unlink → rename → copyFile` 改调新增的 `replaceWithBackup`，与 `flac.ts:126-138` / `ogg.ts:191-203` 同构。另修一处：:30 原把「没有 ID3 头」当成「读不到标签」返回 `null`，裸 mp3 经 null 保护被永久拒绝写入、标签永远补不上；改为前三字节不是 `ID3` 时返回 `{}`，真正的「读不到」由截断头、`tagSize` 越界与 `parseFrames` 的 null 分支负责。
- `src/main/tag/ogg.ts`：`headerType` 原按 `segOffset > 0` 判续包，实测 255 段整边界时 setup 头被当续片；改为循环外 `let continued = false`、页尾 `continued = pageSegs[pageSegs.length - 1] === 255`。评论包累积新增 `MAX_COMMENT_PACKET_SIZE = 32 * 1024 * 1024`（mp3 早有 32MiB 上限）。`seqAdjust` 原不分 serial，实测跨流页触发 `RangeError Received -1`；改为 `page.serialNumber === page0.serialNumber ? seqAdjust : 0`。
- `src/main/tag/flacBlock.ts`：`readLength` / `readString` 越界原静默截断（实测 comments=`["A"]`），改为抛 `Vorbis Comment 长度字段越界` / `Vorbis Comment 字符串越界`。
- 守卫脚本：新增 `scripts/lyric-parse-tests.mjs`（14 条断言）。复活死文件 `scripts/tag-roundtrip.test.ts`（322 行，全仓唯一引用是它自己 :6 的注释、从未被执行）——修掉它自己 `picturePayload` 用 `Buffer.alloc(4 * 5 + 4 + …)` = 33+data 而实际写入 41+data、`data.copy` 静默截掉 PNG 末尾 8 字节导致封面断言失败的问题；去掉 esbuild 依赖（esbuild 只是 electron-vite/vite 的传递依赖，靠 hoisting 才在 `node_modules/.bin`），改为文件内自注册 `node:module` resolve 钩子（补 `.ts` 与 `/index.ts`）后动态 import，运行命令 `node --experimental-transform-types scripts/tag-roundtrip.test.ts`（`ogg.ts` 带 TS 参数属性，strip-only 模式会抛 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`）。新增 `test:tag-roundtrip`，两者都挂进 `test:safety`（15 套 → 16 段，`test` 链仍 18 段）；既有断言 0 删除、0 削弱。
- 复跑命令：`npm run verify`（18 段）、`npm run typecheck`、`git diff --check`，本轮实测均退出码 0（verify 日志 1027 行、0 条 error TS；链内断言 35 / 28 / 23 / 14 项与 tag-roundtrip 7 组全过）。
- 实测对照（%TEMP% 探针）：主唱词+译文改前 lrc 被译文占据、trans 错位丢行 → 改后 lrc=Hello/World、trans=你好/世界；中文+整行占位英文改前整行消失 → 改后回主轨；全英文歌 `<0,0>` 改前整首丢失 → 改后两行都保住；真音译仍正确挂 roma/chroma，无回归。
- 负向对照 10 条（NC-54…NC-63）全部变红并逐字节还原，明细见 `kunyin-neo-remediation-report-2026-10-25.md` §5。其中两条**第一次是假绿**：NC-57 断言「译文轨只有 1 行」，而 `parseKrc` 的附加轨是 `if (idx < lang.transList.length)` 才 push，只有 1 句歌词时第二语种译文永远走不到消费点；改成「2 句歌词 + 第一语种只有 1 行」后 `lines(r.trans).length` 由 1 变 2 才抓住。NC-62 的 `writeAudioTags` 在 `!meta.picture` 时优先走 `nativeWriteAudioTags`（Rust/lofty），`tag-roundtrip` 的「补齐模式（flac）」根本进不到 `writeFlac`，改为在 `scripts/tag-crypto-safety-tests.mjs` section 8b 直接调 `writeFlac` 写一份带 type=3 封面、只补 `artist` 的文件再断言 `readFlacMeta().pictureData` 不变。
- 未改并记录：`src/main/crypto/qqDes.ts` 全文未发现行为缺陷，但 DES 测试向量与 FIPS 不符（`DES(0123456789ABCDEF, key 133457799BBCDFF1)` 得 `1B678051A0D83115`，FIPS 期望 `85E813540F0AB405`），属「移植自非标准实现」，当前无用户可见后果；`parseTxQrc` 的逐字轨 `chaseText` 不补尾部在当前消费链下无可见后果。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 音频上游边界、同步可靠性与原生降级路径批（事实记录）

接批次 P 继续巡检此前从未覆盖的三处：音频流协议 `src/main/audio/protocol.ts`、同步客户端 `src/main/modules/sync/`、原生桥接降级层 `src/main/native/bridge.ts` 与 `bridge-runtime.js`，外加下载管理器一处。17 条里 16 条是行为缺陷、1 条是静默降级。代码提交 11 个（`469beef` → `197ac93`），记档提交 `0491917`；逐条明细见 `kunyin-neo-remediation-report-2026-10-25.md` §4.16。

- 本地文件 Range（`src/main/audio/protocol.ts`）：抽出 `resolveLocalRange(range, size)`（新增 :90-109），`serveLocalFile` 据此回 416 + `Content-Range: bytes */<size>`。改前 `Range: bytes=900-100` 会让 `createReadStream` 抛 `ERR_OUT_OF_RANGE`、`Content-Length` 算成 -49、`protocol.handle` 的回调变成 rejected promise（既不是 416 也不是 200，且无日志）；0 字节文件同理（`end = size - 1 = -1`），现先判 `size === 0`；`bytes=-5000` 这类后缀区间改前落到「按整文件回 200」，现按 RFC 7233 解析。
- 同步客户端五条：① `src/main/modules/sync/listBridge.ts:407-426` 远端动作应用失败时不再推进 `lastSyncedMd5`（改前 catch 之后无条件推进 → 下一次推送因 md5 相同被跳过，本地与服务端永久分歧，且后续本地改动会把服务端刚删掉的歌推回去）；② `src/main/modules/sync/client.ts:93` / `client.ts:309` / `client.ts:347` 把 `reconnectAttempts = 0` 从 ws `open` 移到「收到任何服务端帧」，改前服务器接受后立刻关闭的路径上 3/5/10/20/30s 指数退避退化成恒定 3s 无限重连；③ `listBridge.ts:186-210` 推送失败改为 `scheduleRetryPush()`（3s/10s/30s），改前只置 `pendingLocalPush`，而它唯一的消费点 `scheduleReadyFlush` 只在 `listReady` 由假转真那一次发生 → 网络抖一下这次本地变更永久丢失；④ `client.ts:205` / `client.ts:264` 的 `/hello` 与 `/ah` 补 `idleTimeout`（10s），改前 `src/main/net/request.ts:87-88` 在响应头到达后即清超时，body 只由 `idleTimeout` 看门而它默认 0 = 不启用，服务端发完头不发 body 时 `r.text()` 永久挂起；⑤ `listBridge.ts:111` / `listBridge.ts:119-127` 新增 15s 握手看门狗，改前对端不发 `list_sync_finished` / `finished` 时 `listReady` 恒假，用户改了歌单永远同步不出去。
- 同步客户端第六条：`client.ts:254-266` 的 `callAuth` 改返回 `{ body, status }`，CDK 那条提示带上 `HTTP <status>`，改前 401（要换 CDK）与 5xx（重试即可）在提示里长得一模一样。
- 音频上游四条（`src/main/audio/protocol.ts`）：① :416 / :439-460 新增 `effectiveStart`，上游回 200 全量时解密起点与影子缓存偏移归零并重新规划 Range，改前按请求的 5000 记账 → 解出噪声并把错位数据写进影子缓存；② :453-457 上游回 206 却没带 `Content-Range` 时降级成 200（改前原样透传，输出非法 206，播放器直接放弃）；③ :439-441 上游 4xx/5xx 时取消响应体（改前不取消，连接池耗尽后新请求发不出去）；④ :289-333 的 `decryptStream` 从 `pipeThrough` 改成 `getReader()` + 自建 `ReadableStream`，done / error / cancel 都调 `closeNativeStream()`（改前上游中途报错时 TransformStream 的 flush 不执行，原生 QMC2 会话不关闭，Rust 侧 `MAX_QMC2_STREAMS` 攒满后新歌放不出来）。
- 原生降级三条（`bridge.ts` 与 `bridge-runtime.js` 两份同步改）：① 匹配打分新增 `levenshteinSimilarity`（镜像 `crates/aurora-core/src/matcher.rs:139-167`）与 `utf8Length`（`Buffer.byteLength`），改前标题包含写死 `score += 0.4`、歌手不等记 0、时长缺失无保底，排序会翻转；ratio 必须用 UTF-8 字节数，因为 Rust 的 `str::len()` 是字节数而 JS 的 `String.length` 是 UTF-16 码元数（`夜曲` 是 6 对 2）。② `bridge.ts:444-452` 的 `nativeCandidates` 给 `process.resourcesPath` 加 `typeof` 守卫、给 `__dirname` 加 ESM 回退——本文件是 ESM，`__dirname` 求值即抛 `ReferenceError`；纯 Node 里 `resourcesPath` 是 `undefined`，`join` 抛 `TypeError`；两行都在 `loadBinding()` 的 try **之外**，于是 103 个原生入口每次调用都静默退回 TypeScript 兜底且无任何日志（对照 `bridge-runtime.js:12` / `bridge-runtime.js:15` 早就有 typeof 守卫）。③ 文本归一化用逐码点折叠（`0x3000` → 空格、`0xff01..0xff5e` → `code - 0xfee0`）替代 `normalize('NFKC')`，`toLocaleLowerCase()` → `toLowerCase()`——`crates/aurora-core/src/matcher.rs:29-80` 只做这两件事，cargo 实测 16 组里 12 组结果不同（`夜曲①` / `①②③` / `½` / `ﬁnal` / `Ⅳ` / `℃` / `ｶﾞ` / `㎡` / `㈱` 等），而该函数有 24 个调用点，`artistsMatch` / `selectEnrichmentCandidate` / `scoreMusicMatch` 全建在它上面。
- 下载一条：`src/main/modules/download/manager.ts` 新增 `quarantineCiphertext`（:158-170），解密包 try/catch，失败把密文挪到 `<歌曲名>.enc`；`skipExistFile` 追加 `(!ekey || sniffAudioExtension(existing) !== null)`。改前密文在解密之前就落到最终文件名（`extFor` 只会给 `.mp3` / `.flac`），开着 `skipExistFile` 重试时这段密文被判成「已下载完成」直接报成功——用户拿到一个打不开的文件却显示下载成功；`overwriteExisting` 下 `renameSync` 还会先把用户原本那个好文件换成密文。两处设置默认都是 false，需显式开启。
- 新增 6 个守卫脚本（`test:safety` 16 段 → 22 段）：`scripts/audio-range-tests.mjs`（36 条）、`scripts/audio-upstream-tests.mjs`（9 条）、`scripts/sync-list-action-failure-tests.mjs`（8 条）、`scripts/sync-reconnect-backoff-tests.mjs`（10 条）、`scripts/matcher-fallback-parity-tests.mjs`（34 条）、`scripts/download-decrypt-failure-tests.mjs`（8 条）。后三个用 `node:module` 的 `registerHooks` + `stripTypeScriptTypes` 就地转译 TS 源码、驱动真实实现而不是对源码做正则匹配；`download-decrypt-failure-tests.mjs` 驱动 `addTask` → `executeDownload` 全链路并断言落盘结果。
- 负向对照 NC-64 … NC-87 共 24 条全部变红并逐字节还原，明细见报告 §5。其中 `matcher-fallback-parity-tests.mjs` 第 0 节专门断言「桩确实生效」，第一版没桩掉原生库、测的其实是 Rust，改坏兜底仍然全绿——自己抓到的假守卫。
- 本批同时给出 `bridge.ts` 的审计结论：139 个 export 对 `bridge-runtime.js` 的 86 个，82 个共同函数里只有 11 个带真实兜底逻辑（catch 之后 >= 3 行），已逐一与 Rust 核对；原生调用参数个数比对 76 个可比函数全部一致。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 音质择优降级路径与「死代码」结论订正批（事实记录）

本批起点是一个计划外的发现：原打算按上一批记录的「10 个零调用点的死兜底」做删除，全仓 `grep` 后发现其中有 4 个被既有测试调用，而那两个脚本都在 `npm run test` 链里（`scripts/m52-rust-advancement-tests.mjs:63` / `:71` / `:78`、`scripts/m57-rust-ui-migration-tests.mjs:73-74`）——它们不是死代码，不能删。于是本批改为修 `nativeSelectOptimalQuality` 的兜底口径。提交 `1915198`（修复）、`28875e0`（记档），明细见报告 §4.17。

- 缺陷：`src/main/native/bridge.ts:926-941` 与 `src/main/native/bridge-runtime.js:826-838` 的兜底只有三行「精确命中，否则取第一个」，而 Rust 的 `select_optimal_quality`（`crates/aurora-core/src/provider.rs:863-908`）做的是完整等级择优。于是 `['128k','320k','flac']` + `'hires'` 在原生可用时得 `'flac'`、走兜底时得 `'128k'`——两条路径给出不同的歌，而 `scripts/m57-rust-ui-migration-tests.mjs:74` 断言的正是 `'flac'`。后果：任何没构建 `.node` 的机器上 `npm run test` 必然失败（`test:m57` 在 `test` 链里）；本机有原生库所以一直没暴露。用 `registerHooks` 把 `node:fs` 桩成 `existsSync() { return false }`（只对 `src/main/native/` 下的模块生效）即可复现 `AssertionError: '128k' !== 'flac'`。
- 修复：两份文件各新增模块私有 `qualityRank(q)`，镜像 `provider.rs:871-880` 的等级表（master/atmos_plus/atmos/dolby = 50、hires = 40、flac = 30、320k = 20、128k = 10、其余 0），兜底改为「精确命中 → 取 `rank <= 目标等级` 里最高的 → 都没有则取全局最高」。
- 期望值来源：在 `crates/aurora-core/src/provider.rs` tests 模块临时插 `probe_quality_cases`，跑 `cargo test --lib probe_quality_cases -- --nocapture` 实测 10 组，再逐字节还原（备份 `_review/provider.rs.pre.bin`，sha256 `54fe607f3341da860b40da4322c0b6d29abd566b643f7aa5b9618fdc779dffa5`）。实测值与 TS 兜底逐条一致，含 `['128k'] + 'hires' → '128k'`、`[] + 'hires' → '128k'`、`['unknown1','unknown2'] + 'nope' → 'unknown1'`、`['128k','master','flac'] + '320k' → '128k'`。
- 新增 `scripts/quality-fallback-parity-tests.mjs`（25 条）：第 0 节三条判据确保测的是兜底而不是 Rust（钩子确实拦截过 native 目录的 `node:fs`、本机确实有可加载的 `.node`、兜底源码里已无 `return availableQualities[0]`）；第 1 节 10 条逐值；第 2 节 10 条「两份实现同值」；第 3 节 2 条「不再退化成取第一个」与「顺序不影响结果」。`test:safety` 22 段 → 23 段。踩坑：第 0 节最初照抄匹配打分脚本写 `existsSync(join(root,'crates','aurora-native')) === false`，但那个目录本来就存在，断言直接红（22 通过 / 1 失败）——自己抓到的假守卫，已改。
- 负向对照 NC-88（只把 `bridge-runtime.js` 那份退回 `return availableQualities[0]` → 18 通过 / 7 失败）、NC-89（只把 `bridge.ts` 那份退回 → 23 通过 / 2 失败，精确命中「两份同值」）。
- 记档同时订正上一批的两处错误结论：`nativeNetworkBuildHeaders` 等 10 个函数原写作「全仓零调用点的死兜底」，实际只 `grep` 了 `src/`；其中 4 个被 `scripts/` 里的既有测试调用且在 `test` 链里，不是死代码、不能删。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 请求头兜底与 Rust 同口径批（事实记录）

对象是 `src/main/native/bridge.ts` 的 `nativeNetworkBuildHeaders`：全仓零调用点，但它是 N-API `network_build_headers` 的 TypeScript 孪生，兜底与 Rust 差得很多。提交 `03d9eae`（修复）、`3e8f000` 与 `5b8807f`（记档），明细见报告 §4.18。

- 差异（Rust `crates/aurora-core/src/network.rs:49-141` 对修前 TS 兜底）：`Accept-Language` 缺、`Origin` 缺（qq/wy 各一）、`csrf` 缺（kw 为 `KUWO_DESKTOP_AURORA`）、专属 UA 六套（qq/wy/kg/kw/mg/bili）只有一套通用 Chrome/128、`Referer` 六源各一但只覆盖 qq 与 wy、音源名解析 Rust 走 `from_str_loose`（trim + ASCII 小写 + 别名，`network.rs:27-38`）而 TS 是严格全等。音源名这条最容易咬人：`'QQ'`、`' tencent '`、`'netease'` 在两套实现里会拿到不同的请求头。
- 期望值取自 Rust 实测：在 `crates/aurora-core/src/network.rs` tests 模块临时插 `probe_header_cases`，跑 `cargo test --lib probe_header_cases -- --nocapture`，共 17 组音源 + 3 组 Range，还原后 `network.rs` sha256 `8cdda4095e79db762e1273a6009056874e3bde9a13636b0bf62871233c66b653`。Range 只有三态：`(0,1023)` → `bytes=0-1023`、`(1024,None)` → `bytes=1024-`、`(None,10)` → 不加 Range 头。
- 新增 `scripts/network-headers-fallback-parity-tests.mjs`（26 条）：第 0 节三条判据（钩子确实拦截过 native 目录的 `node:fs`、本机确实有可加载的 `.node`、兜底里已不存在旧的 qq/wy 双 Referer 写法），第 1 节 17 组逐值比对完整 header map 与 `provider` 字段，第 2 节 3 组 Range，第 3 节 3 条结构性约束（`Origin` 只在 qq/wy、`csrf` 只在 kw、每种音源都有三个基础头）。`test:safety` 23 段 → 24 段。
- 负向对照 NC-90：把兜底退回旧的「三头 + 只认 qq/wy 两个 Referer」→ 5 通过 / 21 失败；还原后 sha256 `7dc49180afff96ad31bb6b98888a9cb4d448b7dc3fdabab6c7bcdd6917150045`。
- 修而不删的理由：`bridge.ts` 在本仓库承担「N-API 的 TypeScript 孪生」这一职责，孪生留着错的兜底比没有孪生更危险——下一个人想改请求头时最可能先看到这里。已在函数 JSDoc 里写明「实际生效的请求头在 `src/main/net/request.ts` 与 `src/main/providers/*`，本函数当前无调用点」。真正生效的两套头在别处：统一 UA 在 `src/main/net/request.ts:45-46`（Chrome/120），各音源专属头散在 `src/main/providers/kw/index.ts:287`（`okhttp/3.10.0`）、`src/main/providers/kg/index.ts:508-511`、`src/main/providers/qq/index.ts:69-72`——本批不动这三处，改 UA 需要联网实测。
- 同批顺带核过、结论是不改的：`nativeAudioReplayGainLinear` / `nativeAudioReplayGainDb` 与 `crates/aurora-audio/src/lib.rs:205-259` 的 `resolve_replay_gain_db` 逐分支一致（归一化 −60..20 / 峰值 0..16、album/track 回退顺序、preamp 非有限值归零、`upper` 先夹 0..12 再夹 −18..upper、`-0` 归 0）；`nativeScanLyrics` 是纯转发无兜底；`nativeNetworkValidateProxy` 的兜底只是拼 `http://host:port`，均无分叉。
- 同批订正一个统计错误：此前「10 个零调用点兜底」是用 `read` 工具取全文后统计的，而 `read` 单次返回会被截断（`limit: 2000` 实际只回了 1734 行），导致中间段落缺失、`export function native*` 数成 95 个。改用 node 直读文件后真实数字是 103 个 `export function native*`，其中 10 个零外部调用点。凡是要数行数或数函数个数的统计，必须用 node 直读文件，不能用 `read` 工具的返回行数。
- 批号说明：本批在报告里的编号是 T 而不是 S——§4.8 早已用掉 S（同步客户端与凭证），若也叫 S，按「批次 S」去对提交会对到两处，故顺延一位。提交信息里不带批号，不受影响。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-10-31 均衡器文本导出往返批（事实记录，M70）

对象是 `src/common/domain/equalizerText.ts`——**没有 Rust 孪生**（`crates/` 里 `serialize_equalizer_apo_text` / `GraphicEQ` / `graphic_eq` 全为 0 命中），全仓只有这一份 EQ 文本编解码器，不存在批次 R / T 那种「两份实现要同口径」的问题。代码提交 `781c505`，明细见报告 §4.19。

- 主缺陷（静默丢掉整条曲线）：`serializeEqualizerApoText`（`:183-193`）只遍历 `normalized.filters ?? []` 生成 `Filter N:` 行，**从不输出 `bands`**；而 `parseGraphicEqText`（`:101-144`）与 `parseTenBandGainList`（`:146-163`）产出的 profile **只有 bands、没有 filters**。链路是 `SettingPlay.vue:396` → `preload/index.ts:291` → `src/main/ipc/handlers/equalizer.ts:91`，而 `profilePatch`（`SettingPlay.vue:311`）对这类预设写 `equalizerFilters: profile.filters ?? []` = 空数组。于是「导入 GraphicEQ 曲线 → 应用 → 导出 .txt → 再导入」得到的文件只有 `# <name>` 与 `Preamp: 0.00 dB` 两行，再导入走 `parseEqualizerApoText` 读到十个频段全 0 dB，**全程没有任何报错**。`.kyeq`/`.json` 分支（`handlers/equalizer.ts:82-89`）走 `JSON.stringify` 是无损的，只有 `.txt` 受影响。
- 四处修法（同一文件）：① `serializeEqualizerApoText` 在 `filters` 为空时改发一条 `GraphicEQ: <freq> <gain>; ...` 曲线，回到导入侧由 `parseGraphicEqText` 原样读回；② `parseGraphicEqText` 补读 `Preamp:` 行（修前该行被完全忽略，往返丢预增益）；③ `gainAt` 先做精确频点直取再退回对数插值——`a + (b - a) * 1` 在 IEEE754 下**并不总等于 `b`**（20 万组 ±12 dB 随机值实测 65,282 组不等，例 `7 + (1.23 - 7) * 1 = 1.2300000000000004`），没有这一步「导出再导入」就不是逐位相同；④ `parseTenBandGainList` 丢掉纯单位 token，`"3 dB, -2 dB, ..."` 原本被 `split(/[\s,;]+/)` 拆成 20 个 token 而报「必须包含 10 个数值，当前为 20 个」，`3.5dB` 紧贴写法本来就靠 `replace(/dB$/i, '')` 处理、未回归。
- 新增 `scripts/equalizer-text-roundtrip-tests.mjs`（19 条）：第 0 节两条判据确保测的是本仓库实现（序列化源码里确有 GraphicEQ 分支、文本路由确把含 GraphicEQ 的文本交给图形解析器），第 1 节 6 条往返（含「导出文本不止两行」，旧实现恰好 2 行），第 2 节 3 条 Preamp，第 3 节 3 条「带滤镜的 APO 预设行为不变」，第 4 节 4 条单位词（含「真的多给一个数值仍然报错」，防止守卫被放宽到什么都收），第 5 节 2 条精确频点。`test:safety` 24 段 → 25 段。
- 负向对照 3 条（NC-91…NC-93）全部变红并还原到 sha256 `fce995abb22bc003fbffd3af01bfb37f6a68c62caf0ce3f4e0f3e0f5752557b5`：NC-91 序列化退回只遍历 filters → 15 通过 / 4 失败（`实际 2 行`）；NC-92 token 过滤退回 `.filter(Boolean)` → 18 / 1（`当前为 20 个`）；NC-93 撤掉精确频点直取 → 17 / 2（`62 Hz 处取到 1.2300000000000004`）。**NC-93 第一次是假绿**：初版测试数据邻点是 0，`0 + (7.25 - 0) * 1` 恰好精确等于 7.25，换掉数据后才红。
- 同模块核过、结论是不改的两处：`parseGraphicEqText` 的报错行号用点序号而非源文件行号——但它的正则只可能匹配合法数字，`parseNumber` 在那里**永远不会抛**，是死分支；`src/common/domain/autoeq.ts` 十六个预设的 `checksum` 字段全仓无人校验，实测 8 种规范化候选（去 checksum / 缩进 2 / 键排序 / 仅 bands / name+bands / name+bands+filters / checksum 置空 / 末尾换行）**0/16 命中**，值无法从内容复现，属装饰性字段，已在「下一步建议」的技术债里记着。
- 工具坑：这个脚本要 `--experimental-loader ./scripts/typescript-test-loader.mjs` 才能跑——它直接 import `.ts`，而 `.ts` 内部的相对 import 没写扩展名（`from './equalizer'`），Node ESM 默认解析不到。已写进报告 §9 的命令清单。
- 未做：干净机器验收、用耳朵确认出声。

## 2026-11-01 均衡器文本解析边界与小数往返批（事实记录，M71）

- 起点 `3ff8533`；实际仓库为 `C:\Users\Administrator\Documents\Codex\2026-09-06\xie\kunyin\kunyin-neo`（clean、无 remote），与 D:\kunyin-neo 的旧 M59 工作副本不同。代码提交 `a8cf8f6`，明细见报告 §4.20。
- GraphicEQ 旧正则捕获到文档尾并随处提取数字，导致合法注释 `# measurement: 1000 8` 把全零曲线的 1 kHz 改成 +8 dB；现按单行和 `#` 注释边界读曲线，每个分号点整段校验，损坏点或重复 GraphicEQ 显式报错，BOM / CRLF / 末尾分号 / 前后独立 Preamp 保持可用。
- 数值词法支持完整十进制和指数，兼容旧导出中的 `1e-7`，禁止部分匹配；导出展开普通十进制，bands 与动态滤镜 Fc/Gain/Q 不再被误读或拒收，Preamp `-6.125` 不再被舍入；`-6.5` 仍写为 `-6.50`。无 Rust 文本编解码孪生（`crates/` / `src-tauri/` 核过），本批不改 Rust。
- 新增 `scripts/equalizer-text-boundary-tests.mjs` 33 条，已接 `test:safety`（26 段）；旧 M70 19 条仍全绿。`npm run build`、`npm run verify`、`git diff --check` 均退出 0；verify 日志 0 条 FAIL、0 条 error TS，日志在 `_review/m71/`。另由独立只读复核做 2,009 组 Preamp/bands 随机与边界往返，0 失败。
- NC-94 / NC-95 / NC-96 分别撤回曲线解析、导出和指数词法，结果 17/16、28/5、30/3（通过/失败），均退出 1；每次还原 sha256 `2de56eb05f3e61ca30e466c4b3982e999a00209cb754e11d2718b7f3fb0a8366` 一致，新守卫恢复 33/0。
- 边界：只支持一行 GraphicEQ 曲线、分号分点；拒绝重复曲线及损坏输入。未验证外部 Equalizer APO 实际载入，未做全新 Windows 或耳听验收，未生成安装包。源码包按最新 HEAD 另存 2026-11-01 快照并逐条核对。

## 2026-11-01 LX 试听列表追加位置批（事实记录，M72）

- 起点 `7310309`，代码提交 `d6ff3b3`，修复 `src/main/modules/backup/index.ts` 的 `importLx` trial 分支。旧代码以 `existing.size` 作为下一位置；但 `removeFromPlaylist` 只删行、不压紧 position。真实删歌后留下 `(1,0)`、`(10,9)`，导入歌曲 11 后旧顺序成 `[1,11,10]`，新歌插进列表中间。
- 修复：trial 分支复用 `store.appendSongDirect`，每首新歌按当时 `MAX(position)+1` 分配位置；去重 Set、跳过计数、源+歌曲 ID 去重语义保持原样。没有 LX 导入 Rust 孪生；Rust add/batch 追加与 TS helper 都取 `MAX(position)+1`，删除不重排。
- 新增 `scripts/backup-lx-import-order-tests.mjs` 17 条并接入 `test:safety`（26 → 27 段）。守卫用真实 `backup/index.ts`、`store/library.ts`、`sync/codec.ts`，只用内存 SQLite 与内存备份；第 0 节检查 renderer → preload → IPC → `importLx` 接线，并断言不加载生产 DB/settings 模块、不执行文件写入。
- 覆盖：真实 add/remove 生成稀疏 position、稀疏/连续/空列表、多首输入顺序、重复导入、同批与跨段重复、不同 source 同 ID、`playListPart_v2`、LX IPC 回调、favorites 与用户自建列表相邻路径及结果计数。
- 验证：`npm run build` 与 `npm run verify` 均退出 0；verify 中 M72 守卫 17/0、M71 守卫 33/0、M70 守卫 19/0，lint/typecheck 与其余测试链通过。生产修改 SHA-256 `d666b14afb7fde31dc9b62b8de1fb959b8a344dddb5ba5361ce6b841158de3d9`。
- 负向对照 NC-97：把实现退回 `existing.size`，守卫退出 1，9 通过 / 8 失败；具体失败为稀疏单首、多首、真实 IPC、重复导入、同批重复、多段导入、`playListPart_v2` 与混合列表顺序。还原源码哈希逐字节一致，重跑恢复 17/0。
- 记录边界：列表顺序问题用数据库内存化真实函数复现；没有用户数据库读写，没有生成安装包。另发现的数据库拒写假成功已由 M73 修复（见下方事实记录）；原触发器探针只模拟数据库拒写，不是磁盘满。
- 远端列表元数据：完整备份不保存 `remoteSource` / `remoteId` / `autoRefresh`，恢复为普通本地列表；虽然可观察到字段变化，但目前备份“创建新本地副本”语义是否应该保留远端同步身份没有产品约定，故不按已确认缺陷处理。

## 2026-11-01 备份写入失败传播批（事实记录，M73）

- 起点 M72 记档提交 `842bdeb`，代码提交 `8db157a`。修复真实 SQLite 拒写时 `addToPlaylistDirect` 吞异常、恢复/LX 导入仍增加成功计数的问题；证据来自 `_review/m72/backup-write-failure-probe.mjs`，仅在内存 SQLite 通过触发器注入拒写，未模拟硬件磁盘满。
- `addToPlaylistDirect` 现在先把非法 JSON/结构作为无效条目返回 `false`，再用 better-sqlite3 事务包住歌曲 upsert 与歌单关联；数据库异常向上传播，返回值仅在歌单关联实际插入时为 `true`。`appendSongDirect` 返回是否实际新增。没有备份恢复 Rust 孪生。
- `restoreBackup` 与 `importLx` 只在写入实际成功时递增新增数，非法/重复条目计入跳过；批处理中途遇到数据库异常时拒绝 IPC，先前成功条目保留，并由 `finally` 刷新收藏缓存、发送列表变化通知。设置页捕获拒绝并提示可能已有部分内容恢复/导入。
- 新增 `scripts/backup-write-failure-tests.mjs`（12 项）并接入 `test:safety`；修正既有 `backup-lx-import-order-tests.mjs` 内存 SQLite fixture 的事务 shim。守卫走真实 preload/IPC/backup/library 链，只用内存数据库与备份输入，文件写入一旦触发即失败。
- 覆盖：成功/重复/坏 JSON 计数、恢复与 LX 拒写不假报成功、歌曲 upsert 在歌单链接失败时回滚，以及第二首拒写时保留首首并验证缓存/通知刷新。M73 守卫 12/12、M72 守卫 17/17、sync 失败守卫 21/21；`npm run lint:gate`、`npm run typecheck`、`npm run test:safety`、完整 `npm run verify` 与 `npm run build` 均退出 0。
- 负向对照 NC-98：在隔离副本恢复旧吞错/无条件计数实现，M73 守卫按预期失败 6 项（含错误未冒泡、恢复/LX 假成功与部分失败计数）；生产工作树没有回滚，代码哈希前后未变。M74 将测试链扩展到 29 段后再次完整验证通过。
- 边界：中途失败不是整批回滚；已成功的前序歌曲会保留，并在界面明确提示部分完成。没有真实磁盘满或用户数据库故障测试，没有生成发布安装包。

## 2026-11-01 心动模式过期请求失效批（事实记录，M74）

- 起点 M73 代码提交 `8db157a`，代码提交 `48aa27b`。修复心动模式启动或耗尽后重建等待推荐数据时，用户改选歌曲后迟到响应仍会绑定旧种子队列或覆盖当前歌曲的竞态。
- 复现证据：独立只读审计用受控 Promise 执行从生产源码提取的 `startHeartbeatMode`、`rebuildHeartbeatQueue` 与 `playItem`，两种交错均可触发；搜索试听入口 `playInTrial` 也会异步等待曲库，因此需要在其播放意图开始处使旧心动请求失效。
- 修法：共享 `invalidateHeartbeatRequests()` 推进 `heartbeatToken`；`playItem` 与 `playInTrial` 在新播放意图入口调用它。旧请求在 await 后通过既有 token 检查退出；当前有效心动启动与重建仍可正常播放。
- 新增 `scripts/renderer-heartbeat-intent-tests.mjs`（4 个可控 Promise 场景）并接入 `test:safety`。覆盖普通选歌作废启动、普通选歌作废重建、试听作废启动，以及有效心动启动和重建。
- 负向对照 NC-99 / NC-100：分别移除 `playItem` 与 `playInTrial` 的失效调用，守卫各自按预期变红；恢复后 `player.ts` SHA-256 与变异前记录一致。新守卫 4/4、既有 renderer 状态守卫通过，`npm run test:safety`、完整 `npm run verify` 与 `npm run build` 均退出 0。
- 边界：竞态由受控 Promise/生产函数提取守卫证明，不代表真机播放或音频验收；本批不改变推荐排序、持久化队列或 IPC。

## 2026-11-01 退出心动模式使在途队列重建失效批（事实记录，M75）

- 起点为 M74 的 heartbeat 请求失效机制。`rebuildHeartbeatQueue()` 等待 recommendation IPC 期间，用户可以调用 `cyclePlayMode()` 离开心动模式；若模式切换不推进 token，旧重建仍可迟到后写入播放队列并启动候选曲。
- 修法：`cyclePlayMode()` 保存切换前模式，只在从 `heartbeat` 切出时调用 `invalidateHeartbeatRequests()`；其他模式切换路径不改变 token 行为。
- 守卫：扩展 `scripts/renderer-heartbeat-intent-tests.mjs`，新增第 5 个受控 Promise 场景；验证旧重建返回 `stale`，播放模式、当前曲目、队列与队列来源保持，且不调用 `loadAndPlay`。
- 验证：代码提交 `a251124`；M75 守卫 5/5，既有 `renderer-player-state-tests.mjs`、完整 `npm run verify`、`npm run build` 与 `git diff --check` 均通过。日志含既有 Node 实验性/模块类型警告，构建含 Vite 混合导入分块提示，但命令退出码为 0。
- 负向对照 NC-101：移除从 heartbeat 切出时的失效条件后新场景报 `rebuilt !== stale` 并退出 1；恢复后 `player.ts` SHA-256 与变异前记录一致。
- 边界：受控 Promise 提取生产函数验证，不代表 UI 自动化、真机音频播放/听音、干净 Windows 或发布包验收；没有改变推荐排序或持久化队列语义。

## 2026-11-01 Rust app 本地曲库持久化批（事实记录，M76）

- 代码提交 `28d4361`：Rust app 正常窗口启动从内存 SQLite 改为 `%LOCALAPPDATA%\KunyinNeo\library.sqlite3`，自动创建目录并载入已存歌单；`--self-check` 继续使用内存库，不读写用户数据。
- 新增 `app_library_persists_across_reopen`，创建歌单、关闭 app、用相同路径重开后检查歌单仍然存在。
- 验证：`aurora-app` 测试 26/26、`cargo clippy` 加 `-D warnings`、`--self-check` 和 `git diff --check` 均通过。
- 负向对照 NC-102：把 `with_library_path` 改为内存库后，关闭/重开持久化测试失败；恢复后 `crates/aurora-app/src/lib.rs` SHA-256 为 `6b71a915c5cc9d10fc4935fef23376fa29e6c345`，与变异前一致。
- 边界：未迁移 Electron `%APPDATA%\kunyin-desktop` 用户数据库；未接通音乐文件选择或生产音频播放。这只是持久化启动纵切，不是可听 MVP 或完整 Rust 产品。

## 2026-11-01 Rust app 本地文件选择与播放控制批（事实记录，M77）

- 代码提交 `93da552`：Win32 本地文件选择器支持 mp3、flac、wav、ogg、m4a；所选曲目读取可用标签/时长、写入 M76 的 SQLite 持久曲库，并在重启后由曲库页加载展示。
- `NativePlaybackEngine`/CPAL 接入播放、暂停、seek、音量与静音控制；打开音频或输出设备失败会经错误对话框和播放栏错误态展示。
- 验证：`aurora-app` 测试 26/26、`aurora-library` 测试 5/5、`cargo clippy` 加 `-D warnings`、`--self-check`、Windows MSVC target check 与 `git diff --check` 均通过。M76 的关闭/重开测试扩展为同时确认曲目也持久化并在曲库页加载。
- 负向对照：本批未执行 NC 负向对照。
- 边界：已接通 CPAL/原生设备输出调用，但未通过真实设备确认可听输出；未迁移 Electron `%APPDATA%\kunyin-desktop` 曲库，未接通在线音源搜索/播放。

## 2026-11-01 Rust app 本地音乐目录扫描导入批（事实记录，M78）

- 代码提交 `cb0bb21`：复用 `aurora_core::scan::scan_dir`，使用 Win32 COM 初始化的文件夹选择器；扫描在后台线程执行并通过自定义窗口消息返回 UI 线程。
- 扫描结果通过 SQLite 批量事务 upsert；曲库展示导入统计与错误提示。wheel scroll 和曲目行点击共用 `library_offset`，筛选/排序及重新进入曲库会重置偏移。
- 验证：`aurora-app` 测试 28/28、`aurora-library` 测试 6/6、`cargo clippy` 加 `-D warnings`、`--self-check`、Windows MSVC target check 与 `git diff --check` 均通过。临时磁盘库测试覆盖坏标签回退、非音频跳过、重复扫描幂等、重启后曲目可见；library batch rollback test 验证事务中途失败整批回滚。
- 边界：未验证真实 Win32 文件夹选择器点击、大目录性能或真实设备出声；未接通在线音源，不代表完整 Rust 版。

## 2026-11-01 Rust app 播放队列与连续切歌批（事实记录，M79）

- 实现：`AppState::play_queue_at` 统一本地原生后端与模拟曲目队列启动；上一首/下一首保留当前列表上下文，当前曲目播放超过 3 秒时重播当前曲目。模拟会话和本地后端自然结束时都会尝试推进一次队列；末曲或切换失败会锁存本次自动推进，避免每个 UI tick 重复尝试。
- UI：底部 PlayerBar 与 MiniPlayer 的上一首/下一首接入状态转换；Discover 新歌、歌单、搜索、曲库、收藏、试听和默认列表点击均将队列与索引传入播放状态。
- 验证：`aurora-app` 测试 31/31、`aurora-library` 6/6、`aurora-core` 76/76；app clippy（`-D warnings`）、`--self-check`、Windows MSVC target check、`npm run verify`、M79 守卫 9/9 与 `git diff --check` 均通过。M79 负向对照 NC-103 在临时 fixture 中移除 `next_track` 后使守卫退出 1。
- 边界：尚未验证真实 Win32 点击流程、真实设备出声、在线 Provider 或同步；完整 Rust 替代版仍未完成。自动化通过不等于设备或完整产品验收。

## 2026-11-01 Rust app 文件关联启动批（事实记录，M80）

- `0ba482a`：启动入口改用 `env::args_os()` 保留 Windows 原生路径编码，将第一个非 flag 参数解析为音频 `PathBuf`；持久化 `KunyinApp` 启动后调用 `open_audio_file`，失败时保存播放错误并继续打开窗口。NSIS 已有的带引号 `"%1"` 文件关联因此进入本地打开/播放链。
- 验证：`aurora-app` 测试 35/35（库 32、入口 3）、app clippy（`-D warnings`）、Windows MSVC target check、`npm run verify`、M80 守卫 9/9 与 `git diff --check` 均通过。NC-104 在临时 fixture 将透传改成错误路径后守卫 8/9、退出码 1，路径透传断言准确失败；fixture 已清理。`cargo fmt --check` 仍报告 crate 内多处格式差异，本批未进行无关全仓格式化。
- 边界：只完成文件关联启动链；未验证真实 Explorer 双击、真实 Win32 点击或真实设备出声。未完成 Rust 在线 Provider、账号/同步、Electron 曲库迁移、完整功能替代或 Rust 发布链验收。

## 2026-11-01 Rust app 本地索引搜索批（事实记录，M81）

- `01f75fc`：工具栏与侧栏搜索入口可聚焦输入；输入字符、退格和回车接入本地 SQLite 索引查询，UTF-16 代理对可组合非 BMP 字符。来源 tabs 包含本地曲库与已索引 Provider 记录；列表绘制和点击播放共用过滤结果，Search 不再用样例曲目填充空结果。
- 验证：`aurora-app` 测试 38/38（库 35、入口 3）、app clippy（`-D warnings`）、Windows MSVC target check、`npm run verify`、M81 守卫 13/13 与 `git diff --check` 均通过。NC-105 在临时 fixture 将点击播放改回未过滤结果后守卫 12/13、退出码 1；fixture 已清理。
- 边界：只搜索 Rust 本地 SQLite 索引，不发起在线搜索；真实 Windows IME/桌面交互未验收。自绘输入目前只支持末尾追加与退格，不支持鼠标定位、选区或粘贴；完整 Rust 替代仍未完成。

## 2026-11-01 Rust app 本地歌词与 Windows 安装包批（事实记录，M82）

- 同名 `.lrc` 侧车文件解析非空时优先；缺失或解析为空时回退音频标签内嵌歌词。直接打开文件复用已读标签，本地队列播放和自动切歌按当前曲目路径/标签解析歌词；切到无歌词曲目会清空活动歌词与 MiniPlayer 两行文字。Lyrics 页不再显示演示歌词，无词时显示“未找到本地歌词”；桌面歌词无活动行时刷新空帧。
- 新增 M82 源码守卫并接入 `test:safety`。`aurora-app` 测试 42/42（库 39、入口 3），app clippy（`-D warnings`）、Windows MSVC target check、完整 `npm run verify` 均通过；M82 守卫 11/11。NC-106 对歌词状态清理路径的九种临时变异均使守卫失败；两个负向测试 fixture 仍留在系统 Temp，待清理。
- 新增 Windows Rust NSIS 打包入口：核对 `package.json` / Cargo 版本，执行 `cargo build --release --locked`、二进制 `--version` 与 `--self-check`，再调用 NSIS。实测生成 `dist/kunyin-rust-1.1.0-setup.exe`，2,722,049 字节，SHA-256 `52701101373ddb06717a5c08198515438adcbace26246d39a22fdb2e8c1578b9`。该产物仅完成构建检查，没有安装验收。
- 边界：未验证真实 Explorer 双击文件关联、真实设备出声或安装器安装/卸载；未接通在线 Provider、账号/同步，也未迁移 Electron 用户曲库。完整 Rust 替代仍未完成。

## 2026-11-01 Rust app 搜索框剪贴板粘贴批（事实记录，M83）

- 搜索框获得焦点时支持 Ctrl+V，从 Win32 `CF_UNICODETEXT` 读取剪贴板文本。剪贴板与全局内存锁通过 RAII 释放；按 `GlobalSize` 校验边界并将 UTF-16 输入限制为 16K 单元，过滤/规范控制字符后以 lossy UTF-16 解码方式追加到输入末尾，最后只触发一次搜索。缓冲按 NUL 终止符处理。
- `crates/aurora-app/Cargo.toml` 增加 Win32 DataExchange、Memory 与 OLE API feature flags。新增 `scripts/m83-rust-search-paste-tests.mjs` 10 项并接入 `test:safety`。`aurora-app` 测试 43/43（库 40、入口 3），app clippy（`-D warnings`）、Windows MSVC target check、完整 `npm run verify` 均通过。NC-107 在临时 fixture 将 Ctrl+V 键分派 `0x56` 改为 `0x57`，守卫 9/10、退出码 1；fixture 已移除。
- 重新生成 `dist/kunyin-rust-1.1.0-setup.exe`，2,724,168 字节，SHA-256 `e24503f1c1f0bdc331cb93cbe86251850e02fc0fcbf1a2d998a62ea525befbde`；release 二进制版本、自检及 NSIS 打包均通过。
- 边界：未执行真实桌面 Ctrl+V UI 测试；适用桌面操作技能要求的用户确认仍待完成。以上自动化与构建结果不代表真实 Windows 剪贴板交互已验收。

## 2026-11-01 Rust app 本地播放十段均衡器批（事实记录，M84）

- `a34aa82`：Rust 本地播放的解码 PCM 在重采样前经过 10 段 `EqualizerDsp`；开始播放时下发当前 DSP 配置，播放中切换预设更新活动引擎。stop/seek 重开解码器时清理 EQ IIR 历史状态。
- 新增 `scripts/m84-rust-local-equalizer-tests.mjs` 7 项并接入 `test:safety`。`aurora-audio` 50/50、`aurora-app` 43/43，两 crate clippy（`-D warnings`）、Windows MSVC target check 与完整 `npm run verify` 均通过。NC-108 移除 PCM EQ 调用后守卫 6/7、退出码 1，临时 fixture 已移除。
- Rust NSIS 包构建、版本检查、自检均通过：`dist/kunyin-rust-1.1.0-setup.exe`，2,727,743 字节，SHA-256 `3070ec4749bc68563ef689c968c932ef974745c62e8c9b5c2a8d65550d0cf5c9`。
- 边界：未做真实设备听音或安装器安装验收；在线 Provider、账号/同步、Electron 曲库迁移仍未完成，完整 Rust 替代版尚未完成。

## 2026-11-01 Rust app 酷狗在线搜索批（事实记录，M85）

- 代码提交 `84a1728` 新增酷狗 `song_search_v2` 客户端、Win32 后台搜索接线与独立结果表。请求有连接/读写超时，响应体限 2 MiB；关键词变化通过 generation 与 query 双重校验丢弃迟到结果。KG 结果不进入 `AppTrack` 队列，点击结果行不会触发模拟播放。
- `KgSearchResult` 保留 hash 和可用音质档 ID，供后续解析播放地址使用。在线搜索 endpoint 的独立探针返回 `total=480` 和一条结果；此探针不等于真实 Rust 窗口验收。
- M85 守卫 8/8，NC-109 在隔离 fixture 把 KG 结果向量变为 `Vec<AppTrack>` 后按预期失败。`aurora-app` 48 个库测试 + 3 个入口测试、Clippy（`-D warnings`）、Windows MSVC target check、完整 `npm run verify` 均通过；Rust NSIS 构建、版本检查和 `--self-check` 通过。安装包 2,936,050 字节，SHA-256 `fa776a2fc7999dbc6e310ff69043f415e4c49df530fa06954dfcc19a784280b4`。
- 边界：搜索结果可查看但不能在线播放；未做真实 Win32 点击/视觉验收，也未安装验收。下一步单曲在线播放还需 HTTPS TLS、解析服务、下载/缓存与远程 sink 接线；远端 Range 边播边下另需后续迭代。

## 2026-11-01 Rust app 酷狗单曲在线播放批（事实记录，M86）

- 代码提交 `1a005bc` 接通酷狗单曲播放：解析服务和音频下载均关闭自动重定向，逐跳验证 HTTPS 目标，拒绝 HTTPS 降级到 HTTP；响应体限制 256 MiB，整首写入可 seek `StreamCache` 后创建 `NativeAudioSink`。播放状态与本地模拟队列分离，generation/取消标记防止过期结果写回。
- M86 守卫 7/7，NC-110 在隔离 fixture 移除 `resolve_kugou_url` 调用后子进程按预期退出 1。`aurora-app` 62 个库测试 + 3 个入口测试、Clippy（`-D warnings`）、Windows MSVC target check、自检、完整 `npm run verify` 均通过；Rust NSIS 安装包 3,717,219 字节，SHA-256 `d2790675d6cd2321e5c54b461e4405ce9a092d4ac341fb87d6914504200ef79a`。
- 边界：取消标记不能中断已经阻塞的同步网络调用；采用整首下载后播放，不含 Range 边下边播。未安装验收、未做真实 Rust 窗口点击/视觉验收或设备出声确认，其他在线 Provider、账号/同步和 Electron 曲库迁移仍未完成。

## 2026-11-01 Rust app 酷狗首段缓冲渐进播放批（事实记录，M87）

- M87 将酷狗单曲播放改为首段缓冲后起播：`remote_audio.rs` 在收到 64 KiB 初始数据后发布共享缓存，窗口 worker 收到 Started 事件即创建并启动 `NativeAudioSink`，后台 feeder 随后继续填充；Finished 事件处理正常结束与失败清理。
- M87 守卫 9/9。NC-111 移除 `stream_audio` 接线后守卫按预期失败；NC-112 将失败清理的 `rposition` 退回 `position` 后守卫按预期失败；两条变异都已恢复。`aurora-app` 65 个库测试 + 3 个入口测试、Clippy（`-D warnings`）、`x86_64-pc-windows-msvc` target check、完整 `npm run verify`、Rust NSIS 构建与 `--self-check` 均通过。包 3,719,656 B，SHA-256 `c8604213fad2cebcf68d905c70b6e54b44289efc8932dc7e6d4f8b15bb0b8a86`。
- 边界：未安装验收、未做真实窗口点击或设备听音。取消不能打断同步 ureq 阻塞读；`timeout_read` 为 20 秒，持续滴流可能延长等待。当前只有酷狗在线；未知密钥加密流拒绝；不支持 Range 快速 seek；账号/同步与 Electron 曲库迁移未完成。

## 2026-11-01 Rust app 酷我在线搜索批（事实记录，M88）

- M88 将搜索页酷我 tab 接到 `search.kuwo.cn/r.s`，以 `parse_kw_track` 解析结果和音质，限制 2 MiB 响应，设置网络超时并展示风控/错误状态；请求在后台线程执行，generation/query/tab 检查丢弃过期结果。酷我搜索 DTO 独立于本地播放队列，结果点击不会误进模拟播放。当前展示第一页最多 30 条，没有翻页和在线播放。
- M88 守卫现为 9/9，NC-113 移除隔离 worker 的 `search_kw` 调用后按预期失败，并新增结果行远程播放分支负向对照；同时稳固 M85 酷狗播放隔离守卫。历史 M88 的 `aurora-app` 71 个库测试 + 3 个入口测试、Clippy、Windows MSVC target check、完整 `npm run verify` 与 `git diff --check` 均已通过。
- 边界：没有对真实酷我服务做联网探测，未启动窗口做点击/视觉验收，未安装 M88 包或确认设备出声。M88 本身只展示搜索结果；M89 已接自建 getUrl、authst DPAPI 存取和未知 ekey 拒播。

## 2026-11-01 Rust app 酷我单曲渐进播放批（事实记录，M89）

- M89 在 M88 酷我搜索结果之上接通单曲播放：酷我数字 ID 与质量档进入共享 getUrl 后端，resolver 校验数字 ID、复用 16 KiB authst 上限、固定 platform=kuwo，并关闭自动重定向；响应中的未知加密 ekey 直接拒播，不套用未经确认的 QMC2 解密器。
- 播放沿用 64 KiB 首段缓冲、StreamCache 与 NativeAudioSink，搜索结果保持 provider-owned DTO，后台 worker 通过 generation/cancel 和曲目 ID 校验丢弃迟到事件，点击酷我结果在本地模拟队列回退前返回。
- 新增 credential_store：Windows DPAPI 按用户加密保存 authst，设置页提供遮罩输入、在线验证、保存和清除；输入、请求体、响应体均有长度上限，错误不回显凭证。`scripts/m89-rust-kw-playback-tests.mjs` 接入 `test:safety`，8/8 通过，NC-114 在隔离 fixture 移除 KuWo resolver 调用后按预期失败。
- 代码提交 `fbeb5e7`。当前验证：`npm run verify` 退出 0；`cargo test --locked --manifest-path crates/aurora-app/Cargo.toml` 为 86 个库测试 + 3 个入口测试通过；Clippy（`--all-targets --locked -- -D warnings`）、`x86_64-pc-windows-msvc` target check、M88 9/9、M89 8/8、`git diff --check` 均通过。`cargo` 通过显式 `C:\Users\Administrator\.cargo\bin\cargo.exe` 调用，本机 PATH 未提供 `cargo` 命令。
- 边界：没有真实酷我服务、authst/getUrl 契约、Rust 窗口点击/视觉、Rust 安装器安装或设备听音验收；未知加密流拒播，顺序流不支持 HTTP Range 快速 seek。完整 Rust 替代版、账号/同步、Electron 曲库与设置迁移、QQ/网易云等其它在线 Provider 仍未完成。

## 2026-11-01 Rust app QQ 音乐与网易云搜索与播放接线（事实记录，M90）

- M90 把 Electron 侧已有的 QQ 音乐与网易云搜索能力落到 Rust：`provider_qq.rs` 用 TS 同源 zzc 签名（SHA1 → 索引表取位 → 异或扰码 → 去 `/+= ` 的 base64 → 整体小写）请求 `u6.y.qq.com/cgi-bin/musics.fcg`，载荷为 `DoSearchForQQMusicDesktop` 并带 37 字符 searchid；`provider_wy.rs` 走免加密端点 `music.163.com/api/search/get`（eapiPost 需要 AES-128-ECB + MD5 + 持久 deviceId，本轮未实现），查询串交给 `url` crate 编码。
- 两个 provider 都复用 `aurora_core` 的 provider 解析器，设 5s 连接 / 15s 读取 / 5s 写入超时、2 MiB 响应上限与 1..=100 页大小前置守卫；`has_next` 按各自响应形状判定（QQ 响应没有 total，用页满；网易云用 `songCount`）。`remote_audio.rs` 新增 `resolve_wy_url`，校验纯数字歌曲 ID、非空质量档与 authst 长度上限后固定 `platform=wyy`。
- `scripts/m90-rust-qq-sign-tests.mjs` 14/14 与 `scripts/m90-rust-wy-search-tests.mjs` 19/19 均接入 `test:safety`；负向对照 NC-115（去掉请求签名）、NC-116（把索引 40 改成 39）、NC-117（`platform` 写成 `wy`）、NC-118（改用 eapi 端点）、NC-119（回退成 QQ 页满分页）全部在隔离 fixture 中按预期变红并自动清理。
- 代码提交 `1090ad8`。当前验证：`npm run verify` 退出 0；`cargo test --locked --manifest-path crates/aurora-app/Cargo.toml` 为 105 个库测试 + 3 个入口测试通过；Clippy（`--all-targets --locked -- -D warnings`）、M88 9/9、M89 8/8、M90 14/14 + 19/19、`git diff --check` 均通过。`cargo` 通过显式 `C:\Users\Administrator\.cargo\bin\cargo.exe` 调用，本机 PATH 未提供 `cargo` 命令。
- 接线（M90 后半）：`state.rs` 增加 qq_/wy_ 各六个播放槽位、`invalidate_qq/wy_playback_request`（并接进 `invalidate_remote_playback_requests`）、四路 `has_remote_track()`、`clear_remote_playback_errors()`、`begin/apply/finish_qq|wy_playback`、独立哈希域的 `stable_qq|wy_track_id`（FNV-1a 分别预混 `"qq"`/`"wy"`，避免与酷我纯数字 ID 撞号）；`play_queue_index`、`next_track`、`previous_track`、`toggle_play_pause` 的 `remote_ended` 与 `stop_playback` 统一改走 `has_remote_track()`（前两者为借用检查把判定提到 `local_playback.as_mut()` 之前）；`search()` 补两家搜索失效，写法和酷我一致（仅 loading 时取消），保证已起播的流不被搜索打断。`window.rs` 增加 `QqPlaybackEvent`/`WyPlaybackEvent`、`PENDING_QQ/WY_PLAYBACKS`、`WM_APP_QQ/WY_PLAYBACK_COMPLETE = 0x8009/0x800A` 与 wnd_proc 分派、`WM_DESTROY` 补 `KillTimer` 两个搜索定时器并清空四个新增队列、`start_qq|wy_playback` 后台 worker（逐档 `load_authst` → resolver → `stream_audio`）、`enqueue_*`（`PostMessageW` 失败用 `rposition` 撤销）与 `finish_*`；`handle_click` 补搜索框聚焦与标签切换的 50ms 定时器（四家互 `KillTimer`）并插入 QQ/网易云结果行分支，修掉「点结果行毫无反应」（原先落进本地兜底 `play_queue_at(filtered_search_results())`，本地曲库 `source` 恒为 `local`，过滤后长度为 0）；两个 painter 的总数行改成与酷我一致的三态，`paint_player_bar` 的错误链与 loading 文案扩到四家。
- 接线验证：新增 `scripts/m90-rust-qq-wy-ui-playback-tests.mjs`（19 条断言 + 6 条内置隔离负向对照 = 25 项）与 `scripts/m90-rust-qq-url-tests.mjs`（9 项），分别接入 `test:m90:ui` / `test:m90:qq-url` 与 `test:safety` 链；`cargo test --locked` 133 个库测试 + 3 个入口测试、`cargo clippy --all-targets --locked -- -D warnings`（修掉 `state.rs` 两处 `assert_eq!(…, false)` 的 `clippy::bool-assert-comparison`）、`npm run verify` 退出 0 与 `git diff --check` 均通过；手动负向对照 NC-120…NC-126 全部先记录 `sha256`、注入退化、截取原始报错、逐字节还原后再核对哈希一致（NC-126 把单行 painter 调用拆回多行，复现了 M88 那两条 FAIL，证明根因就是字面 needle 被拆行）。收口提交 `e65bb37` 收窄 M84/M85/M88/M89/M90 五个守卫脚本的切片：M88/M89 的 `kwClickBranch` 终点由 `// Results rows` 改为 QQ 分支头（4542 → 1514 字符，此前是靠 QQ/WY 两段尾巴假绿）、M84 的 `between` 终点由 `pub fn play_queue_at(` 改为 `fn invalidate_kg_playback_request(`（30216 → 1445 字符）、M85/M88/M90 的 painter needle 由字面单行改为 `/paint_*_search_rows\(\s*mem_dc,/` 并让切片校验支持 RegExp；NC-127…NC-131 逐条实证（NC-127 删窄切片里唯一的 `return;` 使 M88 变红，宽切片同样变异不会红；NC-128/NC-130 改名仍红；NC-129 交换 `set_equalizer` 与 `backend.play()` 顺序使 M84 变红；NC-131 用同一份拆行源码做字面 needle / 正则 needle 双向对照，旧红新绿）。
- 打包：`npm run rust:package:win` 重建 release 与本机 NSIS 包（2026-11-08 00:07），`crates/aurora-app/target/release/aurora-app.exe` 8,517,632 B / SHA-256 `f8f2a34caa5b5a2b92feb5c99c993e0f515ce7af79a3ad8e066e37260caefaea`，`dist/kunyin-rust-1.1.0-setup.exe` 3,855,154 B / SHA-256 `461314d44960fce6a7c98847fe574db61fcf41935ed330a502fbc795116f226f`（`--version` 为 `v1.1.0`，`--self-check` 退出 0）。用 `C:\Program Files\7-Zip\7z.exe x` 解包（识别 `NSIS-3 Unicode`），解出的 `kunyin-desktop.exe` 8,517,632 B、SHA-256 前缀 `f8f2a34caa5b5a2b92fe`，与 release exe 逐字节一致，且含 `qq-remote-playback` / `wy-remote-playback` / `正在解析网易云音频` 三个 marker，确认安装包内含 M90 播放在线音源的接线。注意 electron-builder 缓存里的 `7za.exe` 解不了 NSIS（报 `Cannot open the file as archive`），必须用 `7z.exe`。
- 边界：未做真实窗口点击/视觉或设备出声验收；两家仍只展示第一页 30 条（`has_next` 只写不读、未接「加载更多」）；QQ 高音质多为 ekey 加密流被 `parse_remote_resolve_response` 一律拒播，可播档位受限；网易云仍走免加密端点，档位天花板为 hires/flac/320k/128k，无 master/atmos；eapi 加密与登录态接口仍未实现。

## 2026-11-08 守卫脚本假绿与切片失配加固（事实记录，M91）

- 起因：M90 收口时新建与改写的守卫脚本里有 12 处断言恒真或对代码格式过敏。最典型的是 `scripts/m90-rust-qq-wy-ui-playback-tests.mjs` 的 `!production.split('#[cfg(test)]')[0].includes('unwrap()')`：`production` 是 `state.rs`（134,266 字符）与 `window.rs`（193,824 字符）的拼接，而 `split` 只在 `state.rs` 的 `#[cfg(test)]`（偏移 86,204）切开，`window.rs` 一个字节都没进入检查；`scripts/native-core-safety-tests.mjs` 的 `doesNotMatch(切片, /checked_add\(1\)/)` 切片长 1,027 字符，`checked_add(1)` 在全文唯一一次出现在偏移 9,376 的另一个函数里；`scripts/provider-robustness-tests.mjs` 的 `indexOf('hasNext: false') > 0` 命中的是注释（偏移 225），真正的 `return` 在 712；`scripts/m90-rust-qq-url-tests.mjs` 的 `resolver` 切片同时含包装函数（205 字符纯转发）与 `resolve_qq_url_at_endpoint`（765 字符全部校验），四条签名 needle 各命中 2 次；`scripts/audio-engine-safety-tests.mjs` 的 `indexOf('buf.is_empty()') < indexOf('Ok(0)')` 在左侧缺失时得到 `-1 < n` 恒真。
- 加固：`m90-ui` 的 unwrap 检查拆成 `state` 与 `window` 两段、playerBar 切片终点由 75 字符整行改为短语 `to_wide(&artist_or_error).as_ptr()`（2,248 → 2,266 字符）；`m82` 改 `unwrap_or_default()` 锚 + `/refresh_desktop_lyric\s*\(/`；`m84` 的 `playbackImpl` 终点改 `impl LocalPlaybackBackend for NativeAudioSink`（1,944 → 971 字符，原切片同含两个 impl 使 `fn set_equalizer` 命中 2 次），并给 `worker` 与 `playbackStart` 两处顺序断言各补 `> -1`；`m85` 的 `kwClickBranch` 终点由 `// Results rows` 改为 `if app.state.search_source_tab == SearchSourceTab::Qq {`（4,542 → 1,514 字符，原切片吞进 QQ/WY 两段共 3 个 `return;`）；`m90-wy` 的 `wyResolverInner` 终点改 `pub fn resolve_qq_url(`（1,810 → 840 字符）；`m90-qq-url` 新增 `resolverImpl` 切片承接七条校验、四条 dispatch 与三条死代码断言，`resolver` 只留签名与文档注释并改用整句 needle；`audio-engine` 先取 `emptyCheck` 再断言 `> -1` 与先后顺序；`native-core` 先定位 `fn next_download_id` 再补 `!occupied.contains(&candidate)` 与 `Err(napi::Error::from_reason(`；`provider-robustness` 改为 `/return \{ source: 'wy', hasNext: false,/`。
- 验证：九条被改脚本用 node v22.23.2 实跑，`m82` 11/11、`m84` 7/7、`m85` 10/10、`m90-qq-url` 9/9、`m90-wy` 29/29、`m90-ui` 25/25、`audio-engine` 28/28、`native-core` 59/59、`provider-robustness` 全部通过；`npm run verify` 退出 0（CASES 52/52，15 段安全链全绿）。负向对照 NC-132…NC-145 共 14 条，全在隔离 fixture 内执行：先记 `sha256`、注入退化、截原始报错、还原后复核仓库源码零漂移（`drift: []`），其中 11 条拿到「同一份变异下旧谓词仍为 `true`、新谓词为 `false`」的谓词级证据，NC-133 与 NC-143 另含反向对照。
- 边界：只改 `scripts/*.mjs`，`crates/` 与 `src/` 零改动；`m88`/`m89` 的同型 `kwClickBranch` 终点已在 M90 收口提交 `e65bb37` 收窄，本批只补 `m85`；`scripts/provider-robustness-tests.mjs` 用 `import.meta.url`（而非 `process.cwd()`）定位仓库根，做 NC 时必须把脚本自身也复制进 fixture；仍有个别依赖文案顺序的 `indexOf` 断言（如 `lastError` 与 `seek` 的先后）未逐一做谓词级验证。

## 2026-11-08 Electron 包瘦身、冷启动优化与 GitHub Release 交付（事实记录，M92）

- 起因：Electron 安装包 98,782,611 B 里 `app.asar` 占 29,670,775 B，其中 139 个无任何 HTML 引用的陈旧 hash chunk（约 10.5 MB）是 `electron.vite.config.ts` 三个 build 都设 `emptyOutDir: false` 累积出来的；`gl-matrix`、`@material/material-color-utilities`、`music-lyric-model`、`lodash-es`、`qrcode` 五个包只在渲染层用且已被 vite 内联进 bundle，却挂在 `dependencies` 里整包进 asar；`src/main/providers/kg/lyric.ts:3` 的 `import OpenCC from 'opencc-js'` 拉进 1,182,355 B 的 `full.js`，实际只用到繁→简；`electron-updater` 在 `src/main/modules/updater/index.ts` 模块作用域同步 require，实测 188.7 ms，是冷启动最贵的一项。
- 瘦包：三处 `emptyOutDir` 改 `true`；五个渲染层专用包移到 `devDependencies`（`dependencies` 剩 9 个）；`lyric.ts:3` 改 `opencc-js/t2cn`（1,182,355 → 103,504 B，等价性实测 `Converter({from:'tw',to:'cn'})('周杰倫 愛在西元前')` 两侧逐字相同）；`extraResources` 由 2 条目录规则改为 7 条单文件规则（icon.png / icon.ico / 32x32 / thumb-prev / thumb-play / thumb-pause / thumb-next）；四个平台 `files` 表各排除 `!**/*.map`、opencc 的 `dist/esm`、`dist/esm-lib`、`dist/umd/cn2t.js`、`dist/umd/full.js`、`README*.md`、`CHANGELOG.md` 与 `!node_modules/node-addon-api/**`。
- 冷启动：`updater/index.ts` 改为按需 `import('electron-updater')`（只留 `import type { AppUpdater }`），`wireEvents(updater)` 改吃参数，启动静默检查延后 5 s 并 `timer.unref?.()`；`%APPDATA%\kunyin-desktop\window-diagnostics.log` 五轮中位数 `load-file` 504 → 414 ms、`dom-ready` 934 → 771 ms（−17.5%）、`did-finish-load` 1077 → 935 ms（−13.2%）；`EnumWindows` 每 15 ms 轮询实测主窗可见 1395 / 1235 / 1273 ms、桌面歌词 900 / 800 / 837 ms。
- 体积实测：安装包 98,782,611 → **94,004,088 B**（−4.84%），`app.asar` 29,670,775 → **8,922,983 B**、文件数 1960 → 554、目录 229 → 132，`out/renderer` 12,846,382 → 5,824,500 B（孤儿产物 0）。三轮独立目录构建 98,782,611 → 95,704,703 → 94,004,082；`--config.compression=maximum` 得 94,004,087 B（更大 5 B，不采用）。`7za l` 得 NSIS 载荷 57 files / 10 folders / 解压 300,548,817 B / 压缩 92,889,290 B（`LZMA2:20 LZMA:20 BCJ2`，Blocks=57，Offset=624817），`7za x` 解出后与 `dist/win-unpacked` **57 个文件 sha256 全同、差异 0、缺失 0**。安装包 70% 的体积是不可再裁的 Electron 39 单文件 `kunyin-desktop.exe`（211,232,768 B，压缩后 60,672,655 B）。
- 守卫：新增 `scripts/m92-packaging-and-cold-start-tests.mjs`（8 条正向 + 9 条内置隔离负向对照），接入 `test:m92` 与 `test:safety` 链；`scripts/ipc-store-safety-tests.mjs` 的依赖键断言由「两区各自与 HEAD 一致」改为「并集一致 + 两区无重叠」，允许在 `dependencies`/`devDependencies` 之间移动而不允许增删。负向对照 NC-146…NC-154 为脚本内置，NC-155 用 `git show HEAD:` 取出改动前文件做整体 fixture，得 **1 passed / 7 failed**，证明断言非恒真。
- 装-启-卸实测（补做）：`cmd.exe /c "<setup>.exe" /S /D=C:\kntest2` 静默安装 → `INSTALL_EXIT=0`、8.8 s、**59 个文件 / 301,393,157 B**（载荷 57 + `Uninstall kunyin-desktop.exe` + `uninstallerIcon.ico`），其中 57 个同名文件与 `dist/win-unpacked` **sha256 全同（`SAME=57` / `DIFF=0`）**，`resources/app.asar` sha256 `573e4d9084c11ec8ea26303aaebcf4a9e02e51c19130c782c08ded19724a73c8`；开始菜单 `…\Programs\坤音neo.lnk` 与桌面 `Desktop\坤音neo.lnk` 均生成，TargetPath = `C:\kntest2\kunyin-desktop.exe`。从安装目录启动：6 进程全部 `Responding=True`，`EnumWindows` 按 pid 过滤见两个可见窗口（`坤音neo` 1039×674 外框、`桌面歌词` 544×248），`window-diagnostics.log` 新增三条只有 `load-file`（`packaged:true`，指向 `C:\kntest2\resources\app.asar\out\renderer\index.html`）/ `dom-ready` / `did-finish-load`，无 `renderer-console`。卸载 `"<install>\Uninstall kunyin-desktop.exe" /S /currentuser` → `UNINST_EXIT=0` / 152 ms，等 12 s 后安装目录、注册表 `f91cd2b7-2c09-5e38-a631-9981445bd836`、开始菜单与桌面快捷方式**四项全清**。
- 提交：代码 `a367d36`（`perf(build)`，9 files +522/−51），记档为本批次第二个提交。
- 验证：`npm run verify` 退出 0（CASES 52/52，15 段守卫全绿，M92 17/17）；`node scripts/ipc-store-safety-tests.mjs` 30 项契约断言全过；构建 `electron-vite build` 4.90 s、`electron-builder 26.15.3` 打包 `win32/x64` 成功；新包冒烟 6 进程全部 Responding，两个可见窗口（`坤音neo` 1039x674 外框、`桌面歌词` 544x248），`window-diagnostics.log` 只有 load-file / dom-ready / did-finish-load 三行、无 renderer-console 错误。
- 交付：上游 `ikunshare/kunyin-desktop` 对现有令牌只有 `pull` 权限（`permissions.push=false`，`POST .../releases` 返回 404 而非 403），故 fork 出 `Combineqw/kunyin-desktop`（fork 自上游 `main` 6b28370）并在其下发布 **https://github.com/Combineqw/kunyin-desktop/releases/tag/v1.1.0**（Release id 438063078，发布 2026-11-08T05:56:29Z，非 draft、非 prerelease），三个资产状态均 `uploaded`：安装包 94,004,088 B、`.blockmap` 99,290 B、`latest.yml` 356 B。从 Release 回读下载实测 94,004,088 B、耗时 104.0 s、sha256 `4f887054615034f603e2dab34a784f21826425922dc0d1d7baba22ae9ee31a99`，与本地构建产物逐字节相同。
- 边界：安装包只降 4.84%，瓶颈是 Electron 39 单文件 exe；装-启-卸已在新包（94,004,088 B）上补测完成（见上条），但未在干净机器（空 `%APPDATA%`、空 electron 缓存）从零重跑，未用耳朵确认出声；`music-metadata`（实测同步 require 212.1 ms，但走 `import()`）与 `semver`（54.8 ms，`src/main/plugins/source.ts` 静态 import）未改；`src/renderer/src/assets/theme/` 三张主题大图（china_ink 1,323,888 / myzcbg 1,126,087 / xnkl 1,021,050 B）按原样保留，转 WebP 属画质决策；发布在 fork 而非官方仓库，官方仓库仍需有写权限的令牌或维护者合并；构建未签名（NotSigned）。

## 下一步建议

2026-11-14 的主线优先级见上方「下一轮的推进顺序与退出条件」；本节保留已有具体债务，不将低优先级孪生分叉自动提升为下一任务。

以下是截至M92的历史后续评估；当前优先级已由上方Electron主线与根方案替代，不表示继续扩建Rust UI。基线提交 `c856e56` 之后，彼时按主题批次推进的巡检已记录41个主题批次（A…T 加 M70、M71、M72、M73、M74、M75、M76、M77、M78、M79、M80、M81、M82、M83、M84、M85、M86、M87、M88、M89、M90、M91、M92；S 已在报告 §4.8 用掉，故请求头那批顺延为 T）。下面按「结论已定、只差动手」到「需要人来拍板」排列，供下一轮直接接手。

M73 已修复备份恢复与 LX 导入在 SQLite 拒写时误报歌曲成功的问题；M74/M75 补齐普通选歌、试听和退出心动模式时的旧请求失效；M76-M84 已接通 Rust app 本地曲库、播放、歌词、EQ 和安装包；M85 完成酷狗搜索展示；M86 接通酷狗单曲播放；M87 完成酷狗首段缓冲后渐进播放；M88 接通酷我搜索结果展示；M89 接通酷我单曲渐进播放和 authst 安全存取；M90 先接通 QQ 音乐 zzc 签名搜索与网易云免加密搜索两个 provider，随后完成这两个来源的搜索页接线与单曲播放接线（点击结果行即解析并渐进播放，失败落账可见）。M90 的收口提交 `e65bb37` 又把 M84/M85/M88/M89/M90 五个守卫脚本的切片收窄并让 painter needle 容忍换行，同时重建了 Rust 安装包（`dist/kunyin-rust-1.1.0-setup.exe`，3,855,154 B）。M91 加固了守卫脚本里 12 处恒真或对代码格式过敏的断言（NC-132…NC-145）。M92 把 Electron 安装包从 98,782,611 B 瘦到 94,004,088 B（`app.asar` 33,076,386 → 8,922,983 B）、冷启动 `dom-ready` 中位数 934 → 771 ms，并在 fork `Combineqw/kunyin-desktop` 的 `v1.1.0` Release 交付了未签名安装包（上游 `ikunshare/kunyin-desktop` 对现有令牌只读，需有写权限的令牌才能发到官方仓库）。下一步应优先做真实酷我/QQ/网易云服务与 Rust 窗口/安装器验收，再决定翻页（`has_next` 已有数据但没有入口）、账号同步、Electron 曲库与设置迁移和完整 Rust 替代版的切片顺序。真实 Explorer 文件关联、Ctrl+V 桌面交互、设备出声与 Rust 安装器安装验收、Electron 曲库/设置迁移、账号/同步仍未完成或验收。当前远程顺序流不支持 Range 快速 seek，未知密钥加密流拒绝播放；完整 Rust 替代版尚未完成。取消不能打断同步 ureq 阻塞读，20 秒 `timeout_read` 在持续滴流时可能延长等待；完整证据与验证见报告 §4.22-§4.41。

### 1. 批次 U：`nativeLyricsFindActiveLine` 的兜底与 Rust 不同口径（已定性，未改）

`src/main/native/bridge.ts:1718-1749` 是 N-API `lyrics_find_active_line` 的 TypeScript 孪生，Rust 权威实现在 `crates/aurora-core/src/lyrics.rs:496-557`。两者在两种输入上给出不同答案：

- **时间早于首行**：Rust 返回首行（`index: 0`、`progress: 0.0`、`prev_text: None`、`next_text: lines.get(1)`，见 `lyrics.rs:505-516`）；TS 兜底因 `time >= line.start` 不成立直接 `return null`。
- **行间空隙**（例如 `[0,500]` 与 `[3000,4000]` 两行、`t = 1000`）：Rust 二分取「`start <= time` 的最大下标」，落到第 0 行并把 `progress` 夹到 1.0（`lyrics.rs:518-542`）；TS 要求 `time < line.end` 或命中末行，于是 `return null`。

其余分支一致：`progress = end > start ? clamp((time - start) / (end - start), 0, 1) : 1.0`、`prev_text = index > 0 ? lines[index - 1] : null`、`next_text = lines[index + 1]`。改法照批次 R / T 的既有口径：按 Rust 重写兜底 + 新增守卫脚本（`registerHooks` 桩掉 `node:fs` 强制走兜底，第 0 节先断言「钩子确实拦截过 native 目录」与「本机确实有可加载的 `.node`」，否则测的是 Rust 不是兜底）+ 一条负向对照。

**为什么尚未动手**：本函数在 `src/` 内零调用点（渲染层歌词走外部 LRC kit，见下条），改它不会改变任何用户可见行为，只有「孪生与 Rust 同口径」这一条价值。属于可做可不做，优先级低于真实缺陷。

### 2. 历史 TS 桥兜底巡检清单（9 项，保留当时结论）

当时只清点 `src/main/native/bridge.ts` 的 103 个 `export function native*`，记录了以下 9 项。2026-11-14 双桥并集统计为 107 个名、38 个在 `src/` 桥外未见引用，范围与本表不同；下面作为历史技术分析保留，实施前重新检查实际调用方。**不要再把它们当死代码删**——批次 R 已订正过一次同类误判（`nativeLyricsParseSyllables` / `nativeLyricsComputeSyllableProgress` / `nativeLyricsRenderDesktopFrame` 被 `scripts/m52-rust-advancement-tests.mjs` 调用，`nativeSelectOptimalQuality` 被 `scripts/m57-rust-ui-migration-tests.mjs` 调用，两个脚本都在 `npm run test` 链里）。现有 9 个的处置：

| 函数 | 位置 | 结论 |
| --- | --- | --- |
| `nativeScanLyrics` | `bridge.ts` | 纯转发、无兜底逻辑，无分叉 |
| `nativeAudioReplayGainLinear` | `bridge.ts` | 与 `crates/aurora-audio/src/lib.rs:205-259` 的 `resolve_replay_gain_db` 逐分支一致（归一化 −60..20 / 峰值 0..16、album/track 回退顺序、preamp 非有限值归零、`upper` 先夹 0..12 再夹 −18..upper、`-0` 归 0） |
| `nativeAudioReplayGainDb` | `bridge.ts` | 同上，无分叉 |
| `nativeLyricsParse` | `bridge.ts:1707-1715` | 兜底直接 `return []`，**判定不补**：渲染层歌词走外部 LRC kit（`src/renderer/src/composables/useLyricPlayer.ts:350-417` 的 `loadLyric()` 用 `ParserPipeline` + 六个 `pipeline.*` 变换 + `reconstructWordDurations` + `attachWordRomans`），在 bridge 里再写一份解析器等于制造第二个真相源 |
| `nativeLyricsFindActiveLine` | `bridge.ts:1718-1749` | 两处分叉，见上条 |
| `nativeDesktopLyricComputeAppearance` | `bridge.ts:1752-1787` | 已按 `crates/aurora-core/src/lyrics.rs:590-591` 的 clamp 对齐，无分叉 |
| `nativeMiniPlayerComputeAppearance` | `bridge.ts:1790-1806` | 与 `lyrics.rs:616-628` 一致：`op = (percent / 100).clamp(0.10, 1.0)`、`hover = (op + 0.18).clamp(0.0, 1.0)`（下夹在 `op >= 0.10` 之后不可达）、背景 `rgba(31, 33, 31, {:.2})`、描边 `rgba(255, 255, 255, 0.20)` 全同 |
| `nativeNetworkPlanStreamRange` | `bridge.ts` | 兜底正确且带「必须与 `network.rs::plan_stream_range` 算术一致」的注释，处理了 `totalBytes > 0 && startByte >= totalBytes` 的空切片 |
| `nativeNetworkValidateProxy` | `bridge.ts` | 兜底只拼 `http://host:port`，无分叉 |

数量统计应基于完整文件，不能把工具的截断片段当作全文。遵守当前环境的读取规则；需要内容时分页续读，用明确的范围和口径报告统计值。

### 3. 已知未做（验收类，需要真机/耳朵）

- **干净机器验收**：本机已有开发工具和构建缓存，不能代表新机器。发布验收应在无开发工具的 Windows 上安装发布包，检查启动、播放、退出、卸载与重装；源码可重建验收则在独立干净环境安装所需工具，按上方 `npm ci → native:setup → native:build → build → verify` 执行。两类验收分开记录，不能在缺前置产物时直接跑全量测试并归因为产品失败。
- **用耳朵确认出声**：Electron 历史实测已有 206 响应、时钟前进和非静音 PCM 证据（见 2026-10-25 记录）；尚未由人听音确认。不能再写成「没有任何真实播放验证」。Rust app 的窗口/服务/设备验收仍需按 M90 边界补齐，本轮未重跑。

### 4. 技术债

- **`tools/node/node.exe` 被 git 跟踪**，86,997,320 字节（82.97 MB），是源码包 39 MB 体积的主因。它随 `git archive` 一起进包，也随每次 `git clone` 一起拉。要摘掉需要先确认打包脚本与 CI 是否依赖这个路径。
- **m4a / MP4 的 `ftyp` 盒不在任何一份魔数表里**：Rust `crates/aurora-core/src/download.rs:214-226` 的 `looks_like_audio_head`、TS `src/main/crypto/mflac.ts:273-280` 的 `looksLikeAudio`、`src/main/modules/download/manager.ts:134-155` 的 `sniffAudioExtension` 三处口径一致，只认 `fLaC` / `OggS` / `RIFF` / `ID3` / MPEG 帧同步字。上游若给 m4a，解密校验会判成失败并隔离密文、扩展名嗅探会返回 `null`（于是 `skipExistFile` 判为「未下载」而重下）。未实测过上游是否真的会给 m4a，故本轮未改。
- **`src/common/domain/autoeq.ts` 的 `checksum` 是装饰性字段**：十六个预设各带一个 `checksum`，全仓无人校验（`src/common/types/equalizer.ts:146-147` 只是截断到 256 字符、`SettingPlay.vue:321` 原样透传），实测 8 种规范化候选（去 checksum / 缩进 2 / 键排序 / 仅 bands / name+bands / name+bands+filters / checksum 置空 / 末尾换行）**0/16 命中**，值无法从内容复现。用户改过滑块后这个值必然与实际内容不符。要么删掉，要么定义规范化算法并加校验——属产品决策，本轮未改。
- **无 remote**：`git remote -v` 为空，本仓库所有提交只在本机，无法推送也无法从别处拉。交接时靠源码包（见下段）传递。

### 5. 需要产品决策

- **「最近播放」视图**：数据侧已有播放历史落库，但没有对应的界面入口。做与不做、做成侧栏列表还是主页区块，属于产品决策，本轮未动。
- **替代桌面宿主**：`aurora-app` 已有 M90 release exe 与 NSIS 包，不再是「无产物」；尚缺完整功能对齐与真实使用验收。是否继续原生壳、采用 Tauri 或仅保留 Electron，按本文件 2026-11-14 路线建议用有限切片比较，不因历史标题的「100%」直接切换。

## 源码包（交付物）

本机无 remote，交付以源码包形式进行。先提交最终文档，再由 `git archive --format=zip --output=<path> HEAD` 生成（只含被跟踪文件，不含 `.git`、`node_modules`、`target`、`dist`）。历史路径是当时存放位置，不保证在新机器存在。

2026-11-14 本次最终交付文件为工作区根的 `kunyin-neo-src-2026-11-14-handoff.zip`，内含更新后的本文件、CODEX 接手手册、README、项目记忆和 changelog；完整 commit / 大小 / SHA-256 / Git blob 与导出换行规则的校验结果见同名 `.receipt.txt`。无 handoff 后缀的同日包是 `ed74b84` 基线（720 文件，41,757,323 B，SHA-256 `D36F0C516A9C87FAE4299A77F693498F9F4B8F29F06C7BC2655B5BD09D8CC04B`），尚无本轮交接更新，不作为最终包。

| 文件 | 冻结于 | 条目数 | 说明 |
| --- | --- | --- | --- |
| `C:\Users\Administrator\Documents\Codex\2026-09-06\xie\kunyin-neo-src-2026-10-25.zip` | 提交 `f4ad21e` | 682 | 冻结不动的历史快照，41,359,099 B（39.44 MB），可用于对账 |
| `C:\Users\Administrator\Documents\Codex\2026-09-06\xie\kunyin-neo-src-2026-10-31.zip` | 2026-10-31 既有快照 | 692（历史记档值） | 旧包保留，本次不覆盖；该行不表示 M71 的当前源码 |
| `C:\Users\Administrator\Documents\Codex\2026-11-01\new-chat\outputs\kunyin-neo-src-2026-11-01-M71.zip` | M71 代码与记档的最终 HEAD | 695 | 交付前执行 git archive 并逐文件核对，最终提交、大小和 SHA-256 见随包回执 |

**每个交付包只代表其归档时点**：只要 HEAD 前进（哪怕只改本文件），包内容就变。正确做法是交付前重打一次，让包内包含最新的本文件。

核对流程（2026-10-31 那个包按此跑过一遍，结论写在下面）：① 条目名与 `git ls-tree -r --name-only HEAD` 求集合差，两侧都必须为 0；② 默认将条目与归档提交的 Git blob 逐字节及 SHA-256 比对；对 `.gitattributes` 明确指定 CRLF 的 `.cmd` / `.bat` / `.ps1`，按 LF→CRLF 计算预期导出内容，再做同样比对并验证逆转换还原 blob（历史验证曾对比工作树；不能假设 `git archive` 永远输出原始 blob 字节）；③ 抽查包内报告含最新一批的小节标题与负向对照行号。当时的结果是：仅在 zip 0 个、仅在 HEAD 0 个，**checked=692 bad=0**，包内报告含 `### 4.18 批次 T` 与 `| NC-90 |`（用内容探针而不是字节数做判据：文件一旦再改，字节数立刻过期）。历史快照保留用于对账，各包归档时点以上表与随包回执为准。

体积的绝大部分是 `tools/node/node.exe`（82.97 MB，zip 内压缩后约 30 MB）。重新打包后应重新跑一遍上面的核对流程，不要只看条目数。

## 提交纪律

- 禁止 force push。
- 不提交密钥、账号、真实音乐素材、`target/`、`node_modules/`、`dist/`、`out/` 或 `work/`。
- 不修改 `PROJECT_STATUS.md`。
- 提交前执行 `git diff --check`、状态检查和敏感文件检查。
- 发布安装包使用 `npm run build:win`，记录文件大小和 SHA-256。
- 只记录事实、测试结果和已知边界，不替项目所有者下验收结论。

（2026-12-26 后续补充：已应用户要求用当前工作区重建安装包 `dist/kunyin-desktop-1.2.0-alpha.13-setup.exe`，120,814,328 B，sha256 `9a048109e6dc5dccbe17341c3f4b59819176e14c52e300990ff10d31279bf1e8`，含 MR-01～MR-05 与 R-01/R-02；随包 `resources/assets/aurora-native.win32-x64-msvc.node` sha256 `bfe2331f373840aea71fad042476e6feb407f7f874a239955566eb5fbd437e00` 与源码构建产物完全一致，MR-03/04/05 全部原生导出在位。因此上方各节「未重建安装包」仅描述各批次完成当刻状态。）

## 2026-12-27 Miuix 开关定稿铺开 + 与 Codex 并行批次合流（工作区未提交）

- Miuix 主题色 bug 已修：`theme/miuix.ts` 原正则只认 `#rrggbb` 读不到极光的 `rgb(r,g,b)`，导致开关退回默认 `#00b8a9`；现已支持 rgb/rgba，且开关轨道色直接使用主题种子色（Rust `miuix.rs` 与 TS `miuixTokens.ts` 同步、对拍 9/9）。
- 开关尺寸经用户确认定稿为 **40×22**（圆点 18/行程 18、标签 12px），MxSlider 圆点 16。布尔型 `BaseCheckbox` 已在 9 个设置页换成 `MxSwitch`（外观与界面/迷你播放器/播放/歌词/网络/其他/同步/桌面歌词/下载），单选 `need` 保留方框；原生 `type="range"` 不动 DOM 只套细圆角样式。真实 Electron 截图已给用户确认（`work/mx-preview/mx-small-*.png`、`spread-*.png`）。
- Codex 并行完成并已合流：
  - R-06 本地列表自动刷新：`src/main/modules/library/song-refresh.ts`（启动 4s 延迟、AbortSignal 取消、按源并行详情刷新、mergeRefreshedSong 有差异才写回），wy/kw/qq/kg 实现 `refreshSongs`，`library.ts` 新增 `queryAllPlaylistSongsRaw` / `updateSongsInfoBatch`（Rust `live_commands.rs` 同名原生命令 + TS 回退）；`netease.ts` 增加可选 signal。守卫：`scripts/song-refresh-{tests,wy-kw-tests,qq-kg-tests}.mjs`。
  - R-05 整专卡片归组：`DownloadView.vue` 可展开整专卡片与整专批量暂停/继续/重试/删除（复用原 IPC），`SettingDownload.vue` 整专命名方式/模板/自动分碟设置（默认配置与上游一致），`AlbumView` / `ArtistView` 等入口传 `albumKey`/`disc`/`albumInfo`（新增 `src/main/providers/albumDiscs.ts`、`src/renderer/src/utils/albumDownload.ts`、`downloadGrouping.ts`），守卫 `scripts/download-album-grouping-tests.mjs`（`npm run test:download-grouping`）。UI 细节后续可再美化。
  - R-08：`src/renderer/src/stores/search.ts` 记忆上次搜索平台（localStorage 容错回退 `wy`），`search-error-state-tests.mjs` 扩至 14 项。
- 门禁：原生 `.node` 已重编（含 `updateSongsInfoBatch` 与 MR-06 的 `streamProtocol*`）；4 个 Rust crate clippy `-D warnings` 与 fmt 通过，测试 aurora-core 124 / aurora-library 21 / aurora-audio 101 全过；全量 `npm run verify` **退出 0**（`work/verify-merge-final.log`，已含全部新增守卫）。
- 待决定：本批合流改动**尚未 commit / push**；GitHub Release `desktop-v1.2.0-alpha.13` 上的安装包仍是早前 MR-05 时点构建（不含 MR-06、Miuix 新开关与 Codex 的 R-05/R-06/R-08）。任务 C 的「统一 UA / 网易云匿名 Cookie / 桌面歌词锁定悬停 Apple 卡顿」按任务书要求未改实现（清单/现状分析见 Codex 汇报）。

## 2026-12-27 R-07 匿名 Cookie + MR-07（F3/F2 部分）与全量合流（1.2.0-alpha.14）


◆ R-07 匿名 Cookie + MR-07（F3/F2 部分）+ 版本 1.2.0-alpha.14（2026-12-27）
- 严格 Rust 覆盖率：22/36≈61% → 23/36≈64%（F3 ✔，F2 因 kunyinAccount/credentials 仍 TS 保持 ◐，不虚报）。
- R-07：crypto/netease.ts 支持匿名 Cookie（wy_anon.json、30 天 TTL、提前 24h 刷新、code!=200 作废重取一次、MUSIC_A/MUSIC_U 双键支持），未登录 eapiPost 自动回退；真实联网实测 code 200 返回 250 条「晴天」搜索结果；守卫 npm run test:wy-anon 4/4 挂入 test:safety。
- MR-07：aurora-core::updater（版本挑选/状态机/URL 白名单/公告解析弹窗策略）与 aurora-core::auth（checkAuth 分类脱敏文案/validateAndSave 规划/parseCdkQuery），mr07_bridge.rs 12 个 N-API，双桥 nativeUpdater*/nativeAppStatus*/nativeAuth* 包装，开关 KUNYIN_LEGACY_MR07_JS / KUNYIN_MR07_STRICT_NATIVE 互斥在 src/main/modules/mr07-dispatch.js。守卫 npm run test:mr07 8/8 + NC-187（work/nc-187，改坏 → 6/2 退出 1 → 还原 8/0，sha256 34852598…）挂入 test:safety。aurora-core test 128 passed。

- 版本升级为 `1.2.0-alpha.14`（包含此前未发布的 MR-06、Miuix 40×22 主题色开关铺开与 Codex 合流的 R-05/R-06/R-08），经全量 `npm run verify`（`work/verify-alpha14.log`）与 Rust 门禁后构建安装包、提交并推送到 `Combineqw/kunyin-neo`（推送由用户在终端执行或批准后执行；发布 Release `desktop-v1.2.0-alpha.14` 为预发布）。
