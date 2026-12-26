# Changelog

本文件记录工程变化与交接维护；未提交的改动明确标为工作区，不代替真机验收结论。

> 注：下方 M0–M7 各里程碑条目携带的短哈希属于**更早/被压平的历史**。本仓库可复现的根提交为 `c856e56`（`git rev-list --count --all` 的数值随后续提交增长，需要时现算），这些哈希在本仓库 `git cat-file -t` 一律 `fatal: Not a valid object name`，属历史记账而非可复现指针。

## 2026-12-27 · 工作区 · R-07 网易云匿名 Cookie + MR-07（F3/F2 部分）进 Rust（版本 1.2.0-alpha.14）

- **R-07 网易云匿名 Cookie**：`src/main/crypto/netease.ts` 新增设备指纹编码、匿名注册（`/api/register/anonimous`）、磁盘缓存 `wy_anon.json`（默认 TTL 30 天，提前 24h 刷新）、未登录 `eapiPost` 匿名回退与 `code!=200` 缓存失效重试、并发去重；已登录 `musicU` 不受影响。真实联网实测不登录搜索返回 `code:200`、250 条结果；离线守卫 `npm run test:wy-anon` 4/4。
- **MR-07（F3 ✔，F2 部分）**：`aurora-core::updater`（版本选择、SHA-256 资产 fail-closed、状态机迁移、URL 白名单、公告/免费模式解析与弹窗策略）与 `aurora-core::auth`（卡密 `checkAuth` 分类与文案脱敏、激活状态规划、`parseCdkQuery`）；`crates/aurora-native/src/mr07_bridge.rs` 导出 12 个 N-API，双桥包装，`release.ts`、`updater/index.ts`、`app-status/parse.ts`、`cdkQuery.ts`、`auth/manager.ts` 优先走 Rust（原逻辑回退，开关 `KUNYIN_LEGACY_MR07_JS` / `KUNYIN_MR07_STRICT_NATIVE` 互斥）。守卫 `npm run test:mr07` 8/8 + NC-187（`work/nc-187/run.mjs`）闭环。
- 覆盖率：F3 ✔，F2 仍 ◐（账号登录与凭据存储留 TS），严格 Rust 覆盖率 **23/36 ≈ 64%**。版本升至 `1.2.0-alpha.14`（包含 MR-06、Miuix 开关铺开及 Codex 的 R-05/R-06/R-08）。


## 2026-12-27 · 工作区 · Miuix 开关主题色融合与铺开 + Codex 并行任务合流（R-05 卡片 UI / R-06 自动刷新 / R-08 平台记忆）

- **Miuix 主题色根因修复与控件统一（用户实机视觉确认 40×22 比例「合适」）**：
  - 修复 `src/renderer/src/theme/miuix.ts` 只认 `#rrggbb` 导致一直读不到主题主色（实际变量为 `rgb(r,g,b)`）而退回默认青蓝 `#00b8a9` 的问题；现在同时解析 `rgb()`/`rgba()`，且 `switch_track_on` 直接使用主题种子色（不再被 4.5 对比度压暗）。
  - `MxSwitch` 尺寸定稿为 **40×22**（圆点 18、行程 18），文字 12px；`MxSlider` 圆点收小到 16px。Rust `miuix.rs`、TS `miuixTokens.ts` 与 `miuix-design-tests` 同步更新，重编 `.node` 后 parity 9/9 通过。
  - 替换范围：外观与界面（布尔开关 5 项）、迷你播放器（13 项开关+圆角滑块+不透明度细轨样式）、播放（10 项开关 + 原生滑杆统一细轨样式）、歌词（2）、网络（1）、账户与其他（1）、同步（2）、桌面歌词（布尔 18 项）、下载（布尔 19 项）中的布尔 `BaseCheckbox` 全部换为 `MxSwitch`；单选 `need` 项保留方框单选，原生 `type="range"` 保留 DOM 与 `@input/@change` 契约并套统一细轨道样式（不影响静态守卫）。
- **Codex 并行任务合流**（详见 Codex 执行记录与 `work/codex-task-brief.md`）：
  - R-06：新增 `src/main/modules/library/song-refresh.ts`（启动延迟刷新、按源分组取消、有差异才写回），provider 新增 `refreshSongs`（wy/kw/qq/kg 精确详情查询），`library.ts` 新增 `queryAllPlaylistSongsRaw`/`updateSongsInfoBatch`（走 `live_commands.rs` 新增的 `updateSongsInfoBatch` 原生事务命令并保留 TS 回退）；`netease.ts` 透传可选 `AbortSignal`。
  - R-05：整专卡片归组 UI（`DownloadView.vue`、`downloadGrouping.ts`）、`SettingDownload.vue` 命名模板与分碟开关、默认设置字段、`AlbumView`/`ArtistView` 等整专入口传递 `albumKey`/`disc`/`albumInfo`（含 `albumDiscs.ts` / `albumDownload.ts`）。
  - R-08：`stores/search.ts` 记忆上次搜索平台。
- **门禁**：原生 `.node` 已重编（含 `updateSongsInfoBatch` 与 `streamProtocol*`）；Rust 四 crate clippy 与 aurora-core/library/audio 测试（124/21/101）全过；全量 `npm run verify` 结果见 `work/verify-merge-final.log`。本次合流改动未提交，GitHub Release `desktop-v1.2.0-alpha.13` 仍为早前构建包。

## 2026-12-26 · 工作区 · MR-06 流式协议状态机进 Rust（A3）

- Rust：`crates/aurora-audio/src/stream_plan.rs`（注册表 LRU 64 条、Range/本地文件计划、上游请求与重试/响应归一、预取窗口资格、AV3A 门控、汽水 CENC MP4 box 与分块区间/补丁计划）；`crates/aurora-native/src/stream_plan_bridge.rs` 新增 18 个 `streamProtocol*` N-API，双桥包装（缺导出返回 null）。`.node` 14,706,688 B（sha256 `27e43d27…`）。
- 主进程：`src/main/audio/protocol.ts` 的本地 Range/文件响应、注册表 LRU、`requiresAv3aProbe`、上游请求头与重试决策、响应归一、CENC box 与分块区间补丁计算优先走 Rust 计划，原 TS 逻辑保留回退；开关 `KUNYIN_LEGACY_STREAM_JS=1` / `KUNYIN_STREAM_STRICT_NATIVE=1`（互斥）在 `stream-dispatch.js`。
- 守卫与门禁：`npm run test:stream-native` 8/8（挂入 `test:safety`），`audio-range` 36/36、`audio-upstream` 27/27、`native-remote` 14/14 通过；NC-186（`work/nc-186/run.mjs`）改坏 → 7/1 退出 1 → 还原 8/0 且 sha256 一致。`aurora-audio` cargo test 101 passed；`npm run verify` 退出 0（`work/verify-mr06.log`）。严格 Rust 覆盖率 **22/36 ≈ 61%**（A3 ✔，达成计划原定 ≥61% 目标线）。GitHub Release `desktop-v1.2.0-alpha.13` 的线上安装包未含本批（未重打上传）。版本仍 `1.2.0-alpha.13`，未提交。

## 2026-12-26 · 工作区 · 本地安装包重建（`1.2.0-alpha.13`，含 MR-01～MR-05）
（2026-12-26 19:2x 更新：按用户反馈修正 MxSwitch 视觉（52×32→46×26、滑块 22、轨道开启色不再被 4.5 对比度压成深墨绿而是鲜亮的主题种子色、关闭轨道改浅灰 #dfe3e8、细白点轻投影、去掉外框缩小，并修掉 SettingMiniPlayer 旧 25px 说明缩进），重新打包覆盖同名安装包。最新 `dist/kunyin-desktop-1.2.0-alpha.13-setup.exe` 120,812,599 B，sha256 `d5a1f946eafe84df722a70a42a7b38f2d652ff3b1d206fb06f288dc47eb99f97`；`npm run test:miuix` 9/9、typecheck/lint 均通过。）

- 执行 `npm run build:win -- --publish never` 退出 0（日志 `work/build-win-mr05.log`）：产出 `dist/kunyin-desktop-1.2.0-alpha.13-setup.exe`（120,814,328 B，sha256 `9a048109e6dc5dccbe17341c3f4b59819176e14c52e300990ff10d31279bf1e8`）。`afterPack` 已复制原生模块到 `win-unpacked/resources/assets/aurora-native.win32-x64-msvc.node`（14,498,304 B，sha256 `bfe2331f373840aea71fad042476e6feb407f7f874a239955566eb5fbd437e00`，与仓库构建产物一致），实测 MR-03/04/05 的 `executeLiveLibraryWrite` / `syncSongFromJson` / `downloadBuildAlbumSubDir` 等导出均为 function。未上传/发布（`--publish never`），未做安装器静默安装验证，未提交。

## 2026-12-26 · 工作区 · MR-05 下载命名/整专归组规则与队列/分段计划进 Rust（D3）

- Rust：`aurora-core::download` 新增 `naming.rs`（非法字符净化、`paths.sanitize` 同规则、上游 v1.1.4 整专命名模板 `build_album_sub_dir`、音频摘要 `resolve_album_audio_summary`（含「部分非无损」）、多碟目录、母带/杜比扩展名 `ext_for_quality` 修复蝰蛇母带与 QQ 超分母带 `.flac`）与 `queue.rs`（队列调度、pause/resume/retry 状态补丁、重启任务归一、分段区间规划与阈值判定）；`aurora-native/src/download_bridge.rs` 新增 12 个 N-API，`bridge.ts` / `bridge-runtime.js` 双写包装（缺导出返回 null）。`.node` 14,498,304 B（sha256 `bfe2331f…`）。
- 主进程：`paths.ts` `sanitize` 走原生（原实现保留为 `sanitizeLegacy`）；`manager.ts` 文件名、扩展名、`scheduleNext` 队列挑选、暂停/继续/重试补丁、`loadTasks` 归一与分段判定改走原生计划（原逻辑保留回退，既有静态安全锚点不动），导出 `buildAlbumFolderName` 读取可选 `albumFolderNamingStyle`；`segmented.ts` 区间由 Rust 计划给出。开关 `KUNYIN_LEGACY_DOWNLOAD_JS=1` / `KUNYIN_DOWNLOAD_STRICT_NATIVE=1`（互斥）集中在 `dispatch.js`。
- 守卫：`npm run test:download-native` 8/8（对上游 1.1.4 bundle 原版函数 8,400 组对拍零差异 + 本机 Range 服务器真实下载 legacy vs Rust 全表/文件 sha256 零差异 + 开关 + NC-185），挂入 `test:safety`；`download-decrypt-failure` 31/31 与静态守卫全过。NC-185（`work/nc-185/run.mjs`）改坏 → 5/3 退出 1 → 还原 8/0 且 sha256 一致。
- 门禁：`npm run verify` 退出 0（`work/verify-mr05.log`）；严格 Rust 覆盖率 **21/36 ≈ 58%**（D3 ✔）。R-05 下载页整专卡片 UI 与 R-06（依赖缺失的 `provider.refreshSongs`）本轮未做，已在计划与报告中说明。版本仍 `1.2.0-alpha.13`，未提交。

## 2026-12-26 · 工作区 · MR-04 同步列表桥与编解码全量 Rust 化（D1/D2）

- Rust：`aurora-core::sync` 扩展子模块 `js / codec / crypto / rpc / list`（歌曲编解码、MD5、AES-128-ECB、gzip `cg_` 与 32 MiB 解压上限、RPC 帧编解码、列表 buildListData / applyListData 合并计划 / 11 类远端动作计划）；`aurora-native/src/sync_bridge.rs` 新增 17 个 N-API 导出，`bridge.ts` 与 `bridge-runtime.js` 双写（缺导出回退 null、错误透传）。新增离线已有依赖 `aes / base64 / flate2(miniz_oxide) / md5`，相关 `Cargo.lock` 离线刷新。`.node` 重建为 14,338,048 B（sha256 `5c7602e5…`）。
- 主进程：`codec.ts` 497→36 行薄转发（回退基线 `codec-legacy.ts`）；`crypto.ts` 纯计算走 Rust；`rpc.ts` 帧编解码走 Rust；`listBridge.ts` 688→516 行（合并与动作计算走 Rust 计划 + 原语执行，握手/定时器保留 TS；回退逻辑在 `list-ops-legacy.js`）；开关 `KUNYIN_LEGACY_SYNC_JS=1` / `KUNYIN_SYNC_STRICT_NATIVE=1`（互斥）在 `native-dispatch.js`。m101 / backup-lx / backup-write-failure 白名单末尾追加 `codec-legacy.ts`。
- 守卫：`scripts/sync-rust-native-tests.mjs`（`npm run test:sync-native`，挂入 `test:safety`）10/10（对拍、生产桥全链路 trace + 全表 diff 零差异、开关矩阵、无模块降级、自动化 NC）；`scripts/sync-e2e-smoke-tests.mjs`（`test:sync-e2e`）本地 LX v4 协议服务端真实握手/加密 RPC/双向歌单同步冒烟通过。NC-184（`work/nc-184/run.mjs`）：改坏 → 7 通过 3 失败退出 1 → 还原 10/0 → sha256 一致。
- 门禁：Rust fmt / clippy `-D warnings` / `aurora-core` test（118 passed）通过；`npm run verify` 退出 0（`work/verify-mr04.log`）；严格 Rust 覆盖率 **20/36 ≈ 56%**；版本仍 `1.2.0-alpha.13`，未重建安装包、未提交。

## 2026-12-26 · 工作区 · MR-03 曲库写入全量 Rust 化 + 搜索索引原生快照 + 播放记录写入（C3/C4/C5）

- Rust：`crates/aurora-library/src/live_commands.rs`（新）——`execute_live_command` 同步命令分发（32 op，JSON 信封，错误文案与 JS 逐字一致）+ `begin_live_session/finish_live_session` 事务会话 + 写连接按库池化（WAL 下 `synchronous=NORMAL` 对齐 better-sqlite3）+ `close_live_connections`；`lib.rs` 增 `snapshot_live_library_index`（只读源库 → rusqlite backup 复制 → 副本内建 v11 FTS，源库保持 v9）；`Cargo.toml` rusqlite 增 `backup` 特性；`live_write.rs` 仅提可见性。cargo test 20 passed（live_commands 6）。
- N-API：`crates/aurora-native/src/library_write.rs`（新）`executeLiveLibraryWrite / beginLiveLibraryWrite / commitLiveLibraryWrite / rollbackLiveLibraryWrite / closeLiveLibraryConnections` + `library_index.rs` `snapshotLiveLibraryIndex`；`npm run native:build` 重建 `.node`（13,923,328 B，sha256 `3fa8fa18c9ab707e3de74db8110eab1da9899aebee1d3e871b20499444dab12e`）。
- 主进程：`bridge.ts` / `bridge-runtime.js` 透传 6 个新导出（缺导出回退）；`store/library-live.ts` `runLiveLibraryWrite/runLiveLibraryBatch`（`KUNYIN_LEGACY_SQLITE=1` 回退，`KUNYIN_LIBRARY_STRICT_NATIVE=1` 禁止回退）；`store/library.ts` 所有同步写在原生可用时走 Rust（原 better-sqlite3 体保留为回退），导出 `runLibraryBatch`；`store/library-index.ts` 原生快照优先；`store/playlog.ts` 原生写入（记录/清空）；`modules/backup/index.ts` 两处导入改用 `runLibraryBatch`；`store/db.ts` `closeDb()` 释放池化句柄。
- 守卫：`scripts/library-write-tests.mjs`（`npm run test:library-write`，挂入 `test:safety`）14/14：真实 `.node` 导出面、遗留 JS vs Rust 同库副本 145 步 + 全表 diff 零差异、严格/回退开关 7 探针、bridge-runtime 回退、真实会话/快照/关闭句柄（含同进程对照探针：持有连接时不能删库目录，调用关闭钩子后可删，不调用仍被占用）、C4 原生快照、自动化 NC-183。`scripts/library-write-bench.mjs`（`npm run test:library-write-bench`，手动）：10 万首样本 8 项写操作 p95 对比（6 项持平或更快、2 项小幅劣势）+ C4 快照中位 1,047 ms。
- 门禁：cargo fmt/clippy/test（aurora-library、aurora-native）通过；`npm run verify` 退出 0（`work/bugfix-probe/verify-mr03.log`）；版本仍 1.2.0-alpha.13；未重建安装包、未提交。

## 2026-12-26 · 工作区 · MR-02 / R-03 歌词净化规则进 Rust（/app/lyricRules）

- Rust：`crates/aurora-core/src/lyric_rules.rs`（规则文档解析与归一化、正则编译与跳过语义、strip_meta_lines / strip_placeholder_lines / clean_annotation_track / is_noise_content / is_credit_content）与 `lyric_rules_defaults.rs`（1.1.4 默认规则数据表：6 / 17 / 22+240+229 / 1 / 1 / 1 / 1）；`aurora-core/Cargo.toml` 新增 `regex = "1"`；`aurora-native` 新增 `lyricRulesStripMeta / lyricRulesCleanAnnotation / lyricRulesStripPlaceholders / lyricRulesDefaultJson / lyricRulesInspect`，`npm run native:build` 重建 `.node`（13,564,928 B，sha256 `70e210c6…`）并同步 `index.js/index.d.ts`；`crates/aurora-app/Cargo.lock` 离线刷新（补 `regex` 等 4 个包，M93 的 `cargo test --locked` 恢复通过）。aurora-core `cargo test --offline` 108/108（`lyric_rules` 8/8，含线上蛇形字段用例）、`cargo clippy --offline --all-targets -- -D warnings` 通过、`cargo fmt --check` 通过；aurora-native clippy 通过，`cargo fmt --check` 仅剩 1 处既有债务（`audio_sink_cancel_transition`，非本轮改动）。
- 线上格式兼容（CDP 实机冒烟发现并修复）：① `/app/lyricRules` 的 `data` 实际是蛇形字段（`fuzzy_keywords`、`exact_check`、`noise_patterns`…），Rust `field_any` 与渲染层 `parseRuleSet` 的 `pick` 同时接受蛇形（优先）与驼峰归一化写法，原先只读驼峰会把远端规则读空；② `nativeLyricRulesInspect` 返回原始 JSON 字符串，主进程新增纯函数 `src/main/modules/lyric-rules/inspect.ts`（`inspectReportAcceptable` 先 `JSON.parse` 再判 `skipped ≤ 64`），修复原先把字符串当对象导致所有合法远端规则被拒的问题。真实远端 v6 文档 Rust inspect：cleanFuzzy 12 / cleanExact 24 / creatorFuzzy 22 / creatorExact 491 / noise·credit·creditPrefix·placeholder 各 1 / skipped 0。
- 主进程 / IPC：`src/main/modules/lyric-rules/index.ts`（`/app/lyricRules?hash=` 增量拉取、`not_modified`、明文回退、8 s 超时、`data/lyric_rules.json` 原子缓存、`inspectReportAcceptable` 校验、仅 hash 变化时广播 `LYRIC_RULES_UPDATED`、`LYRIC_RULES_GET/REFRESH/COMPUTE`、主窗口 `did-finish-load` 后 600 ms 静默拉取，失败保持现有规则）并在 `modules/index.ts` 注册；`src/common/types/ipc.ts` 新增 `LYRIC_RULES_*` 通道与类型；`src/preload/index.ts` 暴露 `lyricRules.{get,refresh,compute,onUpdated}`；`bridge-runtime.js` / `bridge.ts` 新增 5 个 `nativeLyricRules*` 包装。
- 渲染层：`src/renderer/src/lyric/lyricRulesDefaults.ts` + `src/renderer/src/composables/lyricRules.ts`（TS 参考实现 + `lyricRulesVersion` / `applyLyricRulesSnapshot` / `initLyricRulesSync` / `cleanLyricTracks`：优先 IPC `lyricRules.compute` → Rust，返回 null/失败回退 TS）；`useLyricPlayer.loadLyric` 改为 async 并删除旧 JS `META_*` 清洗块；`PlayerView.vue`、`DesktopLyrics.vue` 挂载时 `initLyricRulesSync()`、卸载退订、`watch(lyricRulesVersion)` 重新解析当前歌词。
- 守卫与负向对照：`scripts/lyric-rules-tests.mjs`（`npm run test:lyric-rules`，挂入 `test:safety`）20/20：默认规则计数与 TS 零跳过、`lyricRulesDefaultJson()` 与 TS 默认表逐字段一致、默认/远端驼峰/远端蛇形（线上格式）/含非法正则四套规则 × 4 条样例轨 × 3 种清洗 × `dropCredits` 共 96 组对拍逐字节一致、非法正则两侧同跳过 7 条、蛇形↔驼峰等价与线上格式回归、语义断言（噪声只清主歌词、音轨连制作信息一起清（中文空白折叠、PGM/OP/和声 前缀）、占位行、增强标签、CRLF、远端覆盖默认值、损坏规则被拒）、`inspectReportAcceptable` 回归、快照/原生优先/回退/订阅运行时、接线静态契约。NC-181：隔离副本删掉 TS 参考实现 `creditPrefixPatterns` 匹配 → parity 与 TS 回退 2 条 FAIL（18 通过 2 失败）、退出 1；还原 20/0。NC-182：隔离副本让 TS `pick` 只读驼峰 → parity 与蛇形用例 2 条 FAIL、退出 1；还原 20/0；两例 live `lyricRules.ts` sha256 `e1fee56f…` 未变。CDP 实机冒烟（隔离 profile）：真实 Electron IPC 全链路通过；修复后实拉线上 v6 缓存落盘，后端 502 时保持现有规则；合成蛇形 wire 缓存重启可加载并经 IPC 正确清洗。`npm run verify` 退出 0（`verify-mr02c.log`）。
- 未做：安装包未重建（版本仍 1.2.0-alpha.13）；上游 `renderCredits` / credits 展示 UI 未移植（本地内置歌词播放器无 credits 接口，规则只用于清洗）；改动未提交。

## 2026-12-25 · 1.2.0-alpha.13（工作区）· 上游同步 R-02（更新器迁移 / 应用公告·停用·节日免费模式）+ MR-01 Rust-Miuix 设计令牌

- 上游核查：`ikunshare/kunyin-desktop` 已私有；发布仓 `ikunshare/kunyin-release` 最新正式版 **desktop-v1.1.4**（12-22），预发布 desktop-v1.1.5-beta.1（12-24）。1.1.4 安装包 sha256 与上游公布一致；检查了 1.1.2→1.1.4 bundle 差异（新增 APP_STATUS_/LYRIC_RULES_/HSR_OPENVINO_/PLAYER_ENGINE_/DESKTOP_LYRIC_HOVER/DOWNLOAD_*_ALBUM 通道与 /app/getAppStatus、/app/lyricRules、/app/info、/app/mv 端点；播放改为自研原生 PLAYER_ENGINE，不移植）。
- **R-02 更新器迁移（v1.1.3）**：`src/main/modules/updater/release.ts` 纯函数（`desktop-vX.Y.Z` 正式版过滤、数值版本比较、资产 `size`+`sha256 digest` fail-closed、changelog 节选、平台→安装包名）；`updater/index.ts` 重写为自研 GitHub Releases 更新器（version.json 索引→API 回退、流式下载到 `%TEMP%/kunyin-desktop-updates`、边下边算 SHA-256、核对一致才 rename、可取消、`openUrl` 白名单、主窗口 did-finish-load 后 2s 静默检查、win32 exe 安装后退出）；`electron-builder.yml` / `dev-app-update.yml` 改 `ikunshare/kunyin-release` + `tagNamePrefix: desktop-v`；`SettingAbout.vue` 重写（检查/下载/取消/立即安装/打开发布页 + 进度条 + 更新说明）。`scripts/updater-github-releases-tests.mjs` 8/8（夹具为真实上游 version.json 快照）；`m92` 冷启动契约改写并通过（17/17）。
- **R-02 公告/停用/节日免费模式（v1.1.3 + v1.1.4）**：`src/main/modules/app-status/{parse,index}.ts`（`/app/getAppStatus`、noticeId=SHA-256、已读持久化 `app_status.json`、10 分钟刷新、广播）、IPC/preload `appStatus`、`stores/appStatus.ts`、`AppStatusDialog.vue`（停用不可关、安全 Markdown `utils/noticeMarkdown.ts`）、`App.vue` 接入；`SettingOther.vue` 卡密区「限时免费」卡片与「限时免费生效中」状态。`scripts/app-status-tests.mjs` 6/6。
- **MR-01 Rust-Miuix 设计令牌**：新增 `crates/aurora-core/src/miuix.rs`（调色 WCAG 对比度保证、舒适/紧凑度量、弹簧动效 overshoot→cubic-bezier）+ N-API `uiMiuixTokens`（`aurora-native`）+ 双桥 + IPC `theme:miuixTokens`；TS 回退 `theme/miuixTokens.ts` + 运行时 `theme/miuix.ts`（`--mx-*` 注入、主题/减少动效变化重算）；组件 `components/miuix/MxSwitch.vue`、`MxSlider.vue`；`SettingMiniPlayer.vue` 13 开关 + 圆角滑杆接入。`scripts/miuix-design-tests.mjs` 9/9（真实 `.node` 与 TS 逐字段 parity、对比度、静态契约），NC-180；`npm run native:build` 重建 `.node`（sha256 `ed8bf408…`）。CDP 实机截图（浅/深色）通过。计划见 `docs/RUST_MIUIX_SYNC_PLAN.md`。
- 版本 `1.2.0-alpha.13`；`npm run verify` 退出 0（`work/bugfix-probe/verify-r02-miuix2.log`）；未重建安装包、未提交。

## 2026-12-20 · 1.2.0-alpha.12（紧急修复 R-01）· Temari 密钥模板支持紧凑 AES-128-CBC

- 现象：已装 1.2.0-alpha.11 播放 Apple Music《Intro》报「Temari 密钥模板无效」；同时《在梅边》（汽水版）报「无法载入音频（直链失效或代理不可用）」。
- 根因（报错②）：服务端 `/app/key` 模板已升级为紧凑 AES-128-CBC（`{"arch":"aes128cbc","key","iv"}` / `aesKey+aesIv` / 仅 `key+iv`，与上游 Go SDK `fairplay/template.go` `ParseTemplate` 口径一致）；内置旧 Temari WASM 的 `tmpl_from_json` 只认旧扁平白盒模板，对紧凑 JSON 返回 0，抛出「Temari 密钥模板无效」。1.1.1/1.1.2 参考产物同样无 `aes128cbc` 分支。
- 修复：`src/main/audio/temari.ts` 新增 `parseCompactAesTemplate`，在进 WASM 前识别紧凑模板并走 `node:crypto` AES-128-CBC（无填充、只解 `len &^ 15` 对齐前缀、尾部原样保留、每次调用重置 IV、`close()` 幂等）；白盒模板仍走原 WASM。
- 测试：新增 `scripts/temari-template-tests.mjs`（`test:temari`，挂入 `test:safety`，7/7，含合成往返、变体、非法输入、白盒回退、旧 WASM 负向基线、NIST SP 800-38A F.2.1 已知向量）；NC-179（`work/nc-179/run.mjs`，改坏紧凑识别→最终用例集 3 通过 4 失败退出 1，还原→7/0 退出 0，live `temari.ts` sha256 `a865bea0…` 未变）。
- 报错①《在梅边》（汽水 qs，仅 128k/hires/atmos 档，128k 与 hires 走后端 CENC 加密 MP4 + `kunyin://` `serveCencStream` + Rust 经典 CENC 解密）未找到可离线复现的仓库内缺口：已装 alpha.11 产物已含推广音频拦截，该文案只来自 `<audio>` 的 `MEDIA_ERR_SRC_NOT_SUPPORTED`；仓库没有真实服务端 `/app/getUrl` (qishui) 的在线契约样本，未用真实卡密复现。结论与风险记入报告 §4.56 与交接手册，不谎称已修。
- 验证与产物：版本 `1.2.0-alpha.12`；`npm run verify` 退出 0；`npm run test:safety` 退出 0；`eslint`/`tsc -p tsconfig.node.json` 退出 0；`npm run build:win -- --publish never` 退出 0 → `dist/kunyin-desktop-1.2.0-alpha.12-setup.exe`（120,147,617 B，sha256 `fcd32f02276e83eb96606ca72bc683beefdbd574e1278a5f51f96f1d2b3740fa`，`latest.yml` 1.2.0-alpha.12）；打包产物隔离 profile 实机冒烟通过。未提交（未 commit）。

## 2026-12-20 · 工作区 · 迷你播放器控件扩充与「设置 → 播放 · 无缝接曲」入口

- 用户反馈迷你播放器（含桌面歌词的「歌词与迷你播放器」合并条）可调功能太少，并询问无缝接曲在哪开；此前 M108 的 mixMode 等仅存在于设置字段，无任何界面入口。
- 设置模型新增 13 项迷你播放器字段（圆角/置顶/任务栏/锁定穿透/全屏隐藏/悬停淡出/暂停淡化/进度条/歌词行/音量/播放模式/收藏/回到主窗口开关）；主进程 `modules/mini-player/protocol.ts` 白名单命令分发（含 volume/seek 负载校验）、`window.ts` 置顶刷新/任务栏/穿透/全屏隐藏/位置夹取、新通道 `miniPlayer:getState`。
- `MiniPlayer.vue` 重写：两行控件、底部可拖动进度条（松手才 seek）、音量按钮悬停展开窗口内音量浮条 + 静音、播放模式循环、当前歌词行（`utils/lrcLine.ts` + `useMiniPlayerBridge` 按曲拉取）、封面/按钮回到主窗口、圆角与悬停/暂停淡化；`useMediaSession`/player store 新增 `setPlayMode`/`cyclePlayModeFromUi`；桌面歌词合并条新增播放模式与音量控件。
- **顺带修复**：迷你窗与桌面歌词合并条「收藏」按钮因把 Vue 响应式 Proxy 直接经 contextBridge 传递抛 `An object could not be cloned` 而完全无效——JSON 纯化后实机验证生效。
- **「设置 → 播放」新增「无缝接曲」区**：实时显示当前是否为 Rust 原生输出（可用/不生效提示）、过渡模式（关闭/仅无缝衔接/智能过渡 AutoMix）、最大过渡时长、允许温和变速 ±6%、ReplayGain/响度平衡；跨 Off 边界切换时原位重载当前曲目，仅 autoMix⇄gaplessOnly 走引擎热更新。
- `SettingMiniPlayer.vue` 重写：窗口行为 6 项、外观（极光/不透明度/圆角）、小窗控件 6 开关、重置位置与全部默认值。
- 测试：新增 `scripts/mini-player-controls-tests.mjs`（`test:mini-player`，7/7）；NC-178；m35/m51/m4/renderer-player-state/renderer-heartbeat-intent 均通过；CDP 实机点测（隔离 profile，dev out）验证无缝切歌、模式循环、进度拖动、收藏、音量/静音、回到主窗口与设置页 AutoMix 下拉选择写回。
- 安装包：`dist/kunyin-desktop-1.2.0-alpha.11-setup.exe`（120,146,298 B，sha256 `55c05403b594b6f43a8e046e42b088e8d93cab7c958b57515494b202332c0483`，`latest.yml` 1.2.0-alpha.11）；打包产物隔离 profile 冒烟通过；`npm run verify` exit 0。
- 边界：无缝接曲仍只在 Rust 原生输出链路生效（本地曲目始终原生；在线曲目需开启「试用 Rust 在线音频输出」并关闭淡入淡出/均衡器/SRS/IRS/ReplayGain，默认在线 Chromium 兼容输出不参与过渡）；未重建安装包、未提交。

## 2026-12-20 · 1.2.0-alpha.10（修复版）· M109-0 恢复在线卡密校验与内建取链（/app/* 加密信封）

- 现象：播放「刀剑如梦」提示「获取播放地址失败」；卡密面板「未激活」并提示「卡密服务器返回的格式异常」。根因：服务端已强制 /app/* 走私有协议加密信封，明文 POST 被网关回 HTTP 403 空响应；主仓缺私有协议客户端，旧代码把 403 空体当成 JSON 解析异常/取链 null。
- 回迁 1.1.2 的原生协议模块 `resources/native/kunyin_proto-win32-x64.node`（sha256 `d7657b2fed63357b63778e84c70104a0f51342034d7de27cc770f588673106f9`），新增 `src/main/net/appApiEngine.ts`（单飞握手、时钟校准、needHandshake 重握手、封包/解包、明文降级）与 `src/main/net/appApi.ts`（原生加载、init、Electron 传输）；`request.ts` 增 `requestBufferWithMeta`/`timeoutBody`/Uint8Array body。
- 卡密校验（`auth/manager.ts`）、内建取链（`providers/getUrl.ts`）、Apple Music（`providers/am/api.ts`）、QQ 音乐云搜索（`providers/qqc/index.ts`）改走加密信封；取链先拦截后端在未激活时返回的推广音频（cdn-img.gitcode.com）并给出明确原因；`main/index.ts` 启动时 `initAppApiClient()`；`electron-builder.yml` 四处 files + asarUnpack 纳入 `resources/native`；卡密面板补充「已保存未校验」说明。版本 1.2.0-alpha.10。
- 验证：新增 `scripts/m109-app-api-envelope-tests.mjs`（`test:m109`，13/13）；NC-177；cdk-activation/cdk-query 8/8、apple-music-provider 13/13、m97 22/22；真实 Electron 主进程探针：`[appApi] 私有协议客户端：已启用原生加密信封`，`auth.validate('0000-invalid-probe')` → `卡密不存在`，qqc 搜索「刀剑如梦」返回真实条目。
- 修复版安装包：`dist/kunyin-desktop-1.2.0-alpha.10-setup.exe`（120,138,237 B，sha256 `11f2f89daec3a96b8c9e79fe3f6da9d8c57434c9a3ef4a58af1db95af8a14b65`）；打包产物隔离 profile 实机点测：日志「[appApi] 私有协议客户端：已启用原生加密信封」，`auth.validate('0000-invalid-probe')` → `卡密不存在`，qqc 搜索「刀剑如梦」3 条，kg 占位 hash 取链返回推广音频拦截原因；`npm run verify` exit 0。
- 边界：卡密是否有效/是否已激活仍由服务端判定；未使用也不会使用用户真实卡密做探测；未重建即未生效——需以本版本重新打包安装。

## 2026-12-19 · 工作区 · M108 AutoMix：双轨真 Gapless 与离线智能过渡（未提交）

- 新 crate `aurora-mix`（纯 Rust，`rustfft 6.4.1` 本地缓存已有）：25 s 尾/头窗口离线分析（RMS 包络、onset、BPM+置信度、beat grid、人声活跃度启发式、K 加权 LUFS 估计）与四档路由——Gapless（同专辑连续曲目或能量连续）、SilenceTrim（-50 dBFS 静音裁切 + 5–15 ms 微淡出）、Crossfade（等功率 sin/cos、能量包络选点）、BeatAlign（拍点/乐句/低人声窗口对齐，±6% 内温和变速并恢复 1.0x，Bass-Swap 400 Hz）；ReplayGain 标签优先、缺失用 LUFS 估计做响度平衡。
- `aurora-audio/src/mixer/`：流式多相 Kaiser-sinc 重采样器（任意采样率/声道）、`iTunSMPB`/`elst`/Opus pre-skip 裁切解析、-0.3 dBFS 前瞻软限幅器、`MixEngine` 双轨（单常驻输出队列，Deck A/B 各自解码到有界 ring，剩余 ≤16 s 触发后台规划，取消/seek/重武装安全）。`NativeAudioSink` 接入：`set_mix_options`（Off/GaplessOnly/AutoMix 懒激活）、`arm_next_track`、`cancel_mix_transition`、`transition_logs_json`，快照新增 `transition/limitedPeakDb/transitionsCompleted/transitionsCancelled/mixActive`；Off 保持 M107 旧规则。
- N-API 新导出 `audioSinkSetMixOptions`/`audioSinkQueueNextWithMeta`/`audioSinkCancelTransition`/`audioSinkTransitionLog`，重建 `.node`；Electron 侧桥接/IPC/preload/设置（`player.mixMode` 等四项，默认 autoMix/4000/true/true）/orchestrator/渲染层接线，`tsc` 双侧退出 0。
- 测试：`crates/aurora-audio` 95 passed（含 192 kHz 输出坐标回归 t1b）（T1 真 Gapless 零断层、T2 跨采样率不断流、T3 满幅交叉淡化 ≤-0.3 dBFS、T4 BeatAlign 拍点误差 ≤15 ms 且恢复 1.0x、T5 Crossfade 中 cancel/预取前重武装/中段 seek 无残留）；`aurora-mix` 11；`scripts/m108-automix-tests.mjs` 7/7（真实 `.node`）接入 `test:safety`；NC-176 隔离副本去掉懒激活后 T1 退出 101、还原 0。
- CUA 实机点测（隔离 profile + 新构建 Electron）：`audioSinkSetMixOptions(autoMix)` → `mixActive=true`，6 s 夹具播完 `transitionsCompleted=1`、DOM 标题由「M107-A 星轨」切到「M107-B 虹桥」；并发现 192 kHz 硬件端点下 `positionMs/durationMs` 误用源采样率（6 s 报 26122 ms）→ 已改为按输出采样率换算并新增回归 t1b（192 kHz 虚拟端点），硬件探针确认 duration≈6000 ms、进度正常。
- 边界：AutoMix 分析需本地文件路径；Opus 无解码器（仅 pre-skip 解析）；真机听感与设备切换未验；渲染层 `Ended→next()` 仍按旧逻辑重建 sink；未重建 Electron 安装包。

## 2026-12-19 · 工作区 · M107 Electron 无缝接曲（未提交）

- 新增 `NativeAudioSink` 无缝接曲：`queueNext` 预解码下一首无损 FLAC，当前曲解码到 EOF 时在同一个输出队列里接续（`try_gapless_handoff`），再由 `audibleTrackId` 报告可听曲目切换；仅当后继为已探测 FLAC 且输出格式与当前一致时接受，否则保持原单曲 `Ended`。`seek`/`stop` 清除已武装后继。
- 新增 N-API `audioSinkQueueNext`/`audioSinkClearQueueNext`/`audioSinkDrainVirtual` 与桥接层导出；新 IPC `nativePlayer:queueNext` 供渲染层在原生播放本地 FLAC 时武装列表下一首（随机/单曲循环/心动模式、远程原生会话不武装）。轮询检测到 `audibleTrackId` 前进时只更新当前曲与会话，不重新加载。
- 守卫：`cargo test --lib gapless` 4/4（新增 2 条真实 FLAC 虚拟端点用例），`scripts/m107-electron-gapless-tests.mjs` 7/7（真实 `.node`，接入 `test:safety`），NC-175 去掉 EOF 接续后测试退出 101、还原后 0，`npm run verify` 退出 0。
- 边界：Electron 默认在线输出仍是 Chromium `HTMLAudioElement`；真机听感、设备切换、60 分钟长测未验；未重建 Electron 安装包。迁移计划（M107–M110）见本地 `docs/RUST_MIGRATION_GAPLESS_PLAN.md`。

## 2026-12-06 · 1.2.0-alpha.9

- 酷狗零 ID 曲目按哈希区分。升级时迁移仍可辨认的旧记录，保留试听、收藏、排序和播放记录。备份恢复和 LX 导入按批写入 SQLite，写入失败时回滚整批曲库改动。
- 旧版覆盖掉的酷狗曲目可从原始备份重新导入。Alpha 8 可读取迁移后的曲目，按旧 ID 定位、移动或删除这些曲目时会失效。
- 恢复备份时校验自定义主题。已有设置混入损坏主题时，启动会跳过这些条目并加载其余主题。
- 修复原生单曲循环、过期在线直链续播、切卡后的内建源地址缓存和搜索分页失败后跳页。专辑和歌手搜索加入简繁及港、台写法回退。
- 同步上游 `fedb737` 的流取消修复。切歌、定位和取消下载时，先停止底层 I/O，再等待已排队的读操作让出事件循环后取消 Web 流。Range 校验仍使用最终响应地址。
- FLAC 标签在创建临时文件前校验封面块大小。FLAC 和 Ogg 标签写入失败时保留原文件，并让错误返回给调用方。
- 桌面歌词滑杆拖动只预览，松手保存。背景不透明度为 0% 时隐藏渐变条。浮窗隐藏时停止进度推送，重新显示时补发最新状态。
- 网易云、QQ、酷狗、酷我的搜索结果批量交给 Rust 工作线程转换。Rust 按解码进度控制在线取流的预读上限，并为远端歌单刷新执行整单替换事务。歌单加入分组跨源匹配预览和定位正在播放。
- Windows x64 安装包完整性和打包版冒烟通过。主窗最小化、浮窗隐藏，播放受控 HTTP FLAC 60 秒时，进程树 CPU 时间由 12.22 秒下降到 8.93 秒，私有内存由 498.2 MiB 升到 522.6 MiB。主窗可见的一次对照测得 CPU 时间回升。长播内存、稳定降幅和无缝换轨仍待验收。

## 2026-12-04 — 1.2.0-alpha.7

- 侧栏选中指示器缩短到 145ms。导航与设置分类按下立即显示反馈，正常松手立即开始收回。只有在首帧前结束的短按会保留一帧。
- 设置复选框改用 100ms 淡入淡出。季节极光主题的内容区与设置卡片改用半透明底色，减少动态背景上的重复模糊。

## 2026-12-04 — 1.2.0-alpha.6

- 搜索新增四平台聚合歌单，支持网易云、QQ 音乐、酷狗和酷我独立翻页与重试。Apple Music 搜索里打开外部歌单时预选 Apple Music，失败时尝试该曲原音源，仍失败则继续队列。
- 调整侧栏选中动画和设置页按压反馈。悬浮迷你播放器在合并窗内支持即时预览与重启后恢复背景不透明度。
- Windows x64 提供 Rust 在线音频试用开关，默认使用兼容输出。曲库侧车索引在切换查询前核对快照行数和歌曲身份，异常时回到 SQLite 查询。
- Alpha 验收包含隐藏 Windows 窗口绘制、四平台聚合 UI、酷狗及酷我的真实多页目录，以及 10 万首合成曲库和静音 WASAPI 冒烟。Apple Music 真实整曲播放、M105 打包版同机对照、前台帧时间及硬件长测仍待完成。

## 2026-09-27

- `56ac2a8` M6：抽出宿主无关 `aurora-core`，保留 Electron N-API 契约，并新增独立 Tauri v2 双绑定验证壳。
- `77eb2aa` M5 F4'：完成 WASAPI 独占输出的技术评估；生产实现范围等待所有者决定。
- `06b9d4c` M5 F2：完成六源在线聚合搜索、先回先显、来源标记和过期请求作废。
- `68b0413` M5 F3'：完成曲库文件名清理、查重与健康检查工具。
- `47fe073` M5 F1.5：完成 ReplayGain 标签读取与平滑应用。
- `83f09ce` M5 F1：完成本地音乐信息补全、缓存、批量任务与取消。
- `efee07d` M4：完成春夏秋冬极光主题、手动/日期自动切换和过渡 tokens。
- `aa710b3` M3：完成失焦暂停接线、封面取色、玻璃 tokens 与视觉基础。
- `633ed45` M2：完成可取消扫描、进度岛、节流进度与批量写入。
- `4f4fd00` M1：将扫描与设置读路径接入 Rust，保留歌词生产链和 Node 回退。
- `be8cc38` M0：完成收尾闭环、构建核验和路线解锁记档。

## 2026-10-01

- 工作区 M9：将 Tauri 验证壳扩展为 Rust 原生纵向切片，加入设置读写、曲库目录扫描、歌词解析和能力探针 commands，并提供可操作的迁移状态界面。Electron 仍是默认产品壳，后续按库、搜索、播放、下载和窗口边界继续迁移。
- 工作区 M10：新增 `aurora-library` Rust SQLite 仓储，保持 schema v9、系统歌单、歌单排序、歌曲 JSON 和重定向语义；Tauri 提供歌单读写命令。`aurora-core`/N-API 新增 Lofty 音频标签读取，Electron 本地歌曲解析优先走 Rust 标签并保留兼容回退。完整 Rust 原生化仍未完成。
- 工作区 M11：本地音乐自动补全、标签读取和曲库健康检查优先走 Rust/Lofty 元数据桥，旧 TypeScript 写入器与 `music-metadata` 回退继续保留；Node/Rust 影子比对、全量测试和 Electron 构建通过。

## 2026-10-25

- 工作区：新增 13 套安全回归测试并接入 `npm run verify` 链——下载管理不变量、网络与歌词缓存、Provider 健壮性、渲染器播放态、同步客户端竞态、标签与加密安全、窗口边界、原生核心安全、音频引擎安全、IPC 与存储安全、渲染层生命周期、主进程审计修复、渲染层搜索错误态；聚合为 `npm run test:safety`（13 段）并追加在 `test` 链末尾，`verify` 经 `npm run test` 自动覆盖。
- 工作区：单音源检索失败不再谎报成「没有结果」——`src/renderer/src/stores/search.ts` 的 `search()` 补上 catch 与 `searchError` 状态（带请求世代守卫），`src/renderer/src/views/SearchView.vue` 加错误横幅与重试按钮，并把四个结果区的空态守卫改为 `keyword && !searchError`。原实现只有 `try/finally`，主进程 `requireProvider` 抛出的「未注册的音源 provider」会逃逸成 unhandledrejection。
- 工作区：新增 `.github/workflows/verify.yml`（windows-latest + Node 22），把 `npm run verify` 放进 CI；`npm ci --ignore-scripts` 跳过打包专用的 electron-builder 原生重建。
- 工作区：`.gitignore` 忽略 `*.tsbuildinfo`——`tsconfig.node.json` 与 `tsconfig.web.json` 都是 `composite: true`，typecheck 会在仓库根留增量编译缓存。
- 工作区：清零七个 crate 的既有 `cargo clippy --all-targets` 诊断共 87 处——`crates/aurora-audio/src/dsp.rs` 的 `approx_constant` 是 deny 级，此前该 crate 的 clippy 直接以 `error: approximate value of `f{32, 64}::consts::SQRT_2` found` 结束编译（实测复现），现改用 `std::f64::consts::SQRT_2`；三处 `too_many_arguments` 保留为 `#[allow]` 并就地写明外部契约理由（渲染层实参表 / N-API 参数表 / Tauri 命令绑定键），不做结构体打包。
- 工作区：清掉 56 个文本文件在工作树里的 CRLF（`.gitattributes` 只改属性声明、不会重写既有工作树文件；对内容未变的文件 `git checkout -- <file>` 同样不改写）。转换后 `git status` 归零、`git add -A` 无差异，说明索引本来就是 LF，故不产生提交。此项使 `npx eslint .` 的 `prettier/prettier` warning 从 15561 条降到 1553 条（CRLF 类 14095 条归零）。

- 打包链路实测（不产生仓库改动，`dist/`、`out/` 均在 `.gitignore` 内）：`npm run build`（electron-vite，4.44s）、`npx electron-builder --dir`、`npx electron-builder --win nsis` 三步均退出码 0，产出 `dist/kunyin-desktop-1.1.0-setup.exe`（98,706,655 B，sha256 `3fa3829fe69ca57ef6b8aac1a382ab199aae722fcb42bcb6d7456d7e3fd03db6`）与 `.blockmap`；全程离线复用 `%LOCALAPPDATA%\electron` 与 `electron-builder` 既有缓存。安装与真机使用已实测：`/S /D=<临时目录>` 静默装退出码 0 / 14.5 s / 85 文件（83 个与 `dist/win-unpacked` 同名文件 sha256 全同），从安装目录启动两个可见窗口，`Uninstall kunyin-desktop.exe /S /currentuser` 退出码 0 清干净目录、两个注册表键与两个快捷方式而保留 `%APPDATA%\kunyin-desktop` 888 文件，卸载后可重装；仍未做干净机器验收与用耳朵确认出声。打包产物已实际启动验收：`dist/win-unpacked/kunyin-desktop.exe` 起得来，可见窗口 `坤音neo` 1020×660 与 `桌面歌词` 544×248，启动日志 `renderer-console` 0 条；NSIS 安装包本轮已实测装-启-卸-重装全通（`INSTALLER_EXIT=0`、85 文件、`UNINSTALL_EXIT=0`、可重装）；真机播放亦已实测（`kunyin://stream/<hash>` 回 `206 audio/mpeg`，`src/renderer/src/stores/player.ts:95` 的 `new Audio()` 从不入 DOM 故 `querySelectorAll('audio')` 恒为 0，CDP `Runtime.queryObjects` 取实例 `captureStream()` + `AnalyserNode` 8 次采样 RMS `0.0998…0.5477`、峰值 `0.2571…1.011`，非全零非恒定；本机音频端点状态 OK，仅「用耳朵听」未验）；另用 `7za l` 列载荷 + `7za x` 解到临时目录与 `dist/win-unpacked` 全量比对核对（83 文件一一对应、83 个 sha256 全部相同、解压 317,894,257 B，含 211,232,768 B 的 `kunyin-desktop.exe`、23,621,689 B 的 `app.asar`（sha256 `7f46a1cc…39a8b`，内为 `kunyin-desktop@1.1.0`）、`aurora-native.win32-x64-msvc.node` 与 `autoeq`/`better-sqlite3` prebuilds），即「安装器里装的就是这次构建产物」已由逐字节证据确认；另查明本机 2026-10-10 旧安装 `%LOCALAPPDATA%\Programs\kunyin-desktop`（`app.asar` 62,659,722 B / sha256 `6d0060c1…cf36`）**在本轮首次安装时被 NSIS `uninstallOldVersion` 宏静默删除**（`installUtil.nsh:142` 读旧键 `UninstallString` → `:224` `ExecWait` → `:227` TryInPlace → `:241` DoesNotExist，目录被删而键未清），`HKCU\...\Uninstall\KunyinNeo` 现指向已不存在的目录，属比安装前更坏的残留；本轮未修也未删（键已导出到 `installer-verify\uninstall-key.reg`），旧开始菜单 `昆音\`、`鏄嗛煶\` 下 4 个死链同样保留未动。

- 工作区：主窗口尺寸从 7 档预设改为无级切换——`src/common/types/settings.ts:79` 的 `windowSizeId: number` 换成 `windowSize: { width: number; height: number }`（默认 `{ width: 1114, height: 718 }`，:364），区间常量落在 `src/common/constants.ts:203-205`（`WINDOW_WIDTH_RANGE { min: 828, max: 1920 }` / `WINDOW_HEIGHT_RANGE { min: 540, max: 1200 }`）；设置页 `src/renderer/src/views/settings/SettingBasic.vue:149-176` 换成两条 `type="range"` 滑杆，`@input` 只调 `window.api.window.setSize` 实时跟手、`@change` 才写设置（拖动过程中不落盘）；主进程三处入口（`src/main/windows/main.ts:69-73` 建窗、`src/main/ipc/handlers/window.ts:29-30` 收 IPC、`src/main/store/settings.ts:41` 的 `clampWindowSize` 在 `load()` 与 `updateSettings()` 内各夹一次）统一夹到区间；旧 `windowSizeId` 由 `src/main/store/settings.ts:124-129` 按 `WINDOW_SIZE_LIST` 一次性迁移后 `delete`（`rg windowSizeId src/` 只剩该迁移块 3 处）。渲染层 `src/renderer/src/stores/settings.ts:18-28` 的 `applyWindowSize` 只在宽高确实变化时才 `setSize`，避免每次设置回读都把用户手拉的窗口弹回去。

- 工作区：窗口尺寸滑杆的上限跟随屏幕工作区——`src/renderer/src/views/settings/SettingBasic.vue:33-43` 用 `window.screen.availWidth/availHeight` 与常量区间取交集作为 `:max`（:158/:172），初值、`watch` 回填、拖动三条路径统一过 `clampDraftSize`。起因是实测 `WINDOW_HEIGHT_RANGE.max = 1200` 在本机（工作区 1104）不可达：向 IPC 请求 `{1920, 1200}` 实得 `1920x1104`（被 OS 截断），而滑杆照样显示并落盘 1200 px，界面在说谎。修复后同一探针读到高度滑杆 `{min: 540, max: 1104}`、文案「高度 1104 px」，宽度仍 1920（本机 `availWidth` 2048 内未被误砍）。

- 工作区：新增 `scripts/window-size-slider-tests.mjs`（`npm run test:window-size`，`test` 链由 17 段变 18 段）——源码级断言覆盖区间常量、设置字段与默认值、`clampDraftSize` 的每条赋值路径、滑杆交互契约（`@input` 不写设置 / `@change` 写设置 / 渲染层未引 `electron`）、三处主进程夹紧与旧档位迁移。反向对照：把 :158 改回裸 `WINDOW_WIDTH_RANGE.max` 后该脚本以 `宽度滑杆的 :max 不能直接绑 WINDOW_WIDTH_RANGE.max（会给出 OS 截断得到的不可达值）` 退出 1，还原后退出 0。

- 工作区：上/下条与内容区配色对齐——`src/renderer/src/layouts/MainLayout.vue:39`/`:52` 撤掉 `<AppToolbar>`、`<PlayerBar>` 上的 `glass-thin`/`glass-surface` 叠加（两层玻璃叠出比内容区更白的第三条带），改由 `src/renderer/src/components/AppToolbar.vue:139` 的 `border-bottom: 1px solid var(--glass-border)` 与 `src/renderer/src/components/PlayerBar.vue:224` 的 `border-top` 各出一条发丝线分隔。运行态像素统计（1394x899 截图，逐带众数）浅色三段同为 `rgb(248,248,245)`、深色（`themeId=black`）三段同为 `rgb(37,37,39)`，无第二层发白。

- 工作区：圆角上调一档——`src/renderer/src/layouts/MainLayout.vue:102` 侧栏 20px→24px、:112 主面板 22px→**26px**（主面板更大，刻意不同级）；`src/renderer/src/components/PlaylistCard.vue:32` 封面 14px→18px、`src/renderer/src/components/DetailHeader.vue:87` 160px 详情封面 18px→20px、`src/renderer/src/components/PlayerBar.vue:271` 与 `src/renderer/src/components/SongRow.vue:304` 封面 10px→12px；`src/renderer/src/components/BaseBtn.vue:21` 改回 `var(--form-radius)`（`src/renderer/src/assets/base.css:50` = 10px）以与表单控件同级。`scripts/m38-apple-design-tests.mjs` 与 `scripts/m48-apple-design-ui-refinements-tests.mjs` 的对应断言同步改到新字面量。

- 本轮实测：`npm run lint:gate`、`npm run typecheck`、`npm run build`、`npm run test`（18 段）、`git diff --check` 均退出码 0；浅色与深色两套主题、以及滑杆上限修复的前后对照，都在真实 Electron 进程里用 CDP 读过 computed style 与像素统计复核（探针脚本不入库）。不构成所有者验收通过结论。

## 2026-10-25 原生音频 Sink 时长与 FLAC 解析批

- 工作区：原生 Sink 首次上报真实时长——`crates/aurora-audio/src/sink.rs` 的 `SinkInternalState.duration_frames` 此前只有三处（:223 声明、:298 构造为 `None`、:513 读取派生 `durationMs`），**永无写入点**，于是 `NativeSinkSnapshot.duration_ms` 恒为 `null`；渲染层 `src/renderer/src/stores/player.ts:160` 的 `if (snapshot.durationMs != null)` 从不成立，无标签/下载曲目（`item.duration` 为 0）在原生解码路径下总时长永远 `--:--`、进度条永远 `scaleX(0)`。现在 worker 解码首块时在同一把 decoder 锁内取 `dec.info().and_then(|info| info.duration_frames)`（:604-608），并在既有 state 锁块里 `if guard.duration_frames.is_none()` 只写一次（:629-630）——锁序仍是 decoder→state，不引入锁套锁。
- 工作区：`scripts/m43-native-audio-pump-tests.mjs` 补原生时长回归——:86 断言未解码时 `snap0.durationMs` 仍为 `null`，:107-110 断言解码后等于 `Math.floor(wavFrames * 1000 / 44100)`；:89 的帧数按 `(wavBuf.length - 44) / 4` 算，因为合成 WAV 声明为 16-bit stereo、一帧 4 字节（按 `/2` 算会把 1200 样本读成 600ms 的两倍）。这条断言在修前恒失败、修后 `npm run test:m43` 退出 0。
- 工作区：修掉 `src/main/modules/download/manager.ts:176` 的 FLAC 兜底——FLAC 块头是 1 字节标志/类型加 **3 字节**大端长度，原实现按 4 字节读会把 `buf[8]`（STREAMINFO 体首字节 = min block size，真实文件恒非 0）一起读进来：实测 `D:/text/Haunt Muskie - C418.flac` 头 42 字节为 `66 4c 61 43 00 00 00 22 04 00 04 00 00…`，按 4 字节读得 8708 而非 34，即原生模块缺席时这条兜底对**每一个真实 FLAC** 都返回 `null`、音质标签直接消失。改为按 3 字节读，与 `crates/aurora-core/src/download.rs:311-331` 的 `parse_flac_streaminfo_tag_bytes` 同一套契约；修后同文件原生与 TS 兜底输出对齐（真实文件 `[24Bit-44.1kHz]`、人造 16-bit 夹具 `[16Bit-44.1kHz]`、无块头夹具两边都 `null`）。
- 工作区：`scripts/m59-rust-heavy-backend-tests.mjs:149-152` 的 FLAC 夹具补上 STREAMINFO 块头那三个长度字节——原夹具只写 `fLaC` magic 与偏移 18..21 的采样率位，块头 4..8 全 0 被解析器按契约判成长度 0 ≠ 34 而直接拒收，该断言恒 `null` 属夹具自伤而非产品缺陷。相应地在 `scripts/native-core-safety-tests.mjs:252-257` 增正负双向守卫（既有 `assert.match(/readUIntBE\(5, 3\) !== 34/)` 也有 `assert.doesNotMatch(/readUInt32BE\(5\)/)`）——注意负向字面量断言扫的是整个 `manager.ts` 源码，注释里写出被禁字面量同样会命中，故注释只描述「按 4 字节读」而不复写代码形态。
- 本轮实测：`npm run test:m43`、`npm run test:m59`、`npm run test:safety`、`npm run verify`（18 段）、`git diff --check` 均退出码 0；真机 Electron + CDP 复核（探针手工构造 `duration: 0` 的条目模拟无标签曲目）读到播放条 `0:02 / 6:01`、`scaleX(0.00556021)`，主进程 `nativeAudio.snapshot()` 同步报 `durationMs: 361677`。未做：干净机器验收、用耳朵确认出声——本轮不构成所有者验收通过结论。

## 2026-10-25 试听列表语义与死代码收敛批

- 工作区：收掉 `addToTrial` 的 `atHead` 死参数——`src/common/types/ipc.ts:620` 的 `addToTrial(item: MusicItem, atHead: boolean)` 收成 `addToTrial(item: MusicItem): Promise<void>`，`src/preload/index.ts:130`、`src/main/ipc/handlers/library.ts:108`、`src/main/store/library.ts:146` 同步去掉该形参，并删除只有它一个调用点的私有函数 `addToPlaylistAtHead`（`src/main/store/library.ts` 原 :304-323：DELETE → 全表 position+1 → INSERT position=0 → notifyChange）。依据：全仓 `library.addToTrial` 只有两个调用点 `src/renderer/src/stores/player.ts:927`（`playItem` 的 `opts.trackTrial` 分支）与 `:951`（`playInTrial`），改前都硬编码 `false`，头插分支不可达。
- 工作区：修掉与实现不符的文件头注释——`src/main/store/library.ts:8-9` 原写「atHead 由设置 trialListAddToHead 控制」，而 `trialListAddToHead` 在整个仓库（`src/`、`scripts/`、`docs/`、`MEMORY.md`、`CHANGELOG.md`、`DEVELOPMENT_HANDOFF.md`）除该行注释本身外零命中，是凭空引用的设置。现改为只描述真实行为：追加到末尾、不头插、不打乱既有顺序，重复曲目由 `addToPlaylist` 去重。
- 工作区：删除纯死导出 `LIST_IDS` 与 `FixedListId`（原 `src/common/constants.ts:168-181`）——全仓 `.ts/.vue/.kt/.rs/.mjs/.md` 只有定义处两行命中，无任何消费方；文件末尾现直接接 `/** 自建播放地址后端 */ export const GET_URL_ENDPOINT`。
- 工作区：删除不可达视图 `src/renderer/src/views/LocalPlaylistView.vue`（81 行）与 `src/renderer/src/router/index.ts:53-57` 的 `{ path: 'local/:type', name: 'localPlaylist', ... }` 路由。依据：全仓无任何 `router.push` / `<RouterLink>` 指向它，左栏「试听列表」入口 `src/renderer/src/views/PlaylistsView.vue:653` 走的是 `selectLocal()` 选中态而非路由跳转，该视图与左栏试听列表功能重复；删除后旧 hash 由 :54 的 `{ path: ':pathMatch(.*)*', redirect: '/search' }` 兜底回搜索页，不会留下空白窗口。
- 工作区：清掉「最近播放」幽灵文案——`README.md:32`、`src/common/types/ipc.ts:601`、`src/main/store/db.ts:8`、`src/renderer/src/stores/library.ts:11` 四处把试听列表写成「最近播放」或「兼『最近播放』语义」。事实是两套记录并存：`src/main/store/playlog.ts` 的 `play_events` 每次播放都写（含从歌单/本地列表点播），而 `trial` 系统歌单只由 `trackTrial` / `playInTrial` 显式累积；产品侧从未实现按播放时间倒序的「最近播放」视图，对外宣称已具备该功能属虚假。
- 本轮实测：`npm run lint:gate`、`npm run typecheck`（node + web）、`npm run build`、`node scripts/preflight.mjs`、`npm run test:safety`、`npm run test:m46`、`npm run test:window-size`、`npm test`（18 段）与 `git diff --check` 均退出码 0。负向对照两条：把 `addToTrial(plain)` 改回 `addToTrial(plain, false)` 后 `npm run typecheck` 报 `src/renderer/src/stores/player.ts(927,49): error TS2554: Expected 1 arguments, but got 2.`（`(951,48)` 同款）；向 `src/common/types/ipc.ts` 追加 `import { LIST_IDS } from '@common'` 后 `npm run typecheck:node` 报 `error TS2305: Module '"@common"' has no exported member 'LIST_IDS'.`——两处还原后 sha256 与改前逐字节一致。未做：干净机器验收、用耳朵确认出声。

## 2026-10-25 播放队列、歌词缓存、同步覆盖与音频设备批

- 工作区（渲染层）：播放队列的落点不再被按身份重推——`src/renderer/src/stores/player.ts` 的 `playItem` 新增 `opts.indexHint`（:907 声明在 opts 类型里，:920-921 优先用它并做 `Math.max(0, Math.min(hint, list.length - 1))` 夹取，:922-928 保留原来的 `findIndex(getMusicItemKey)` 兜底），`step()` 在 :1162-1165 把本轮的 `i` 传下去。起因：`playItem` 原本只用 `list.findIndex((m) => getMusicItemKey(m) === getMusicItemKey(item))` 重定位索引，而 `playNext`（:1012-1032）为保证「这首放完再放一遍」会保留当前曲两份（:1026-1030 只在前一份不在当前位时才摘除，然后紧跟 index 插入），于是队列 [A,A,B] 播完第一个 A 后 `step(1)` 取到第二个 A、playItem 又把它打回 0 —— 同一首无限重播，后面的歌永远播不到，切歌按钮同样原地打转。`singleLoop` 走 `next()` 的 `seek(0)` 分支（:1185-1191）不受影响；`src/renderer/src/views/PlayerView.vue:200` 那个按身份重定位的调用点不带 hint，行为保持原样。
- 工作区（渲染层）：删除死代码 `removeFromQueue`（原 `src/renderer/src/stores/player.ts:1031-1046` 的函数体与 :1336 的返回值导出）。改后全 `src/` 只剩 `src/renderer/src/stores/library.ts:97-101` 的三行历史注释在提它，无任何调用点；该能力已由库层就地拦截（同处注释写明「原实现无条件 removeFromQueue，会把用户正在听的这首从队列摘掉」）。
- 工作区（渲染层）：扫码登录弹窗加卸载守卫——`src/renderer/src/components/AccountLoginDialog.vue` :23-25 新增 `let disposed = false`，`startWyQR` 在 `wyQrCreate()` 之后（:47）与 `QRCode.toDataURL` 之后（:54，两处都在 `setInterval` 之前）各 `if (disposed) return`，`startQqQR` 在 :75 与 :95-101 各设守卫（后者先 `qqActive = !!info` 再 `await clearQq()`，否则主进程扫码会话永远停不下来），`onBeforeUnmount`（:145-149）首行置位。起因：父组件 `src/renderer/src/views/settings/SettingOther.vue:159` 用 `v-if="loginProvider"` 控制本组件，「点开立刻关」必在二维码流程的 `await` 期间卸载，此时 `wyTimer` 还是 `null`、`clearWy()` 清不到，`await` 恢复后照样建起 2.5s 轮询且无人清理，反复开关会叠加。
- 工作区（渲染层）：曲库变更广播改成防抖——`src/renderer/src/stores/library.ts` :113-118 新增 `refreshTimer` 与 `scheduleRefresh()`（150ms，先 `clearTimeout` 再 `setTimeout`），:124 的 `onChange` 回调改调它，:128-130 退订时连带 `clearTimeout`；`refresh()`（:47-50 = `loadPlaylists` + `refreshFavorites`）语义未动。起因：主进程 `src/main/store/library.ts:44-46` 的 `notifyChange` 逐条同步通知、无合并，而 `src/renderer/src/components/ListAddDialog.vue:34` 与 `src/renderer/src/views/RecommendationsView.vue:63` 都是逐条 `await library.addToPlaylist` 的循环，30 首歌就是 30 次广播 × 2 次全量 IPC。
- 工作区（渲染层）：左栏歌单拖拽落位修正 off-by-one——`src/renderer/src/views/PlaylistsView.vue` :581 取 `fromIndex`，:587-588 用 `insertIndex = fromIndex >= 0 && fromIndex < targetIndex ? targetIndex - 1 : targetIndex` 再调 `library.movePlaylist`。主进程 `src/main/store/library.ts:187-203` 的 `movePlaylist` 是「先 `splice(from, 1)` 摘除、再按 targetIndex 插入」，[A,B,C,D] 里 A 拖到 C 时 targetIndex=2、摘除后插到 2 得到 [B,C,A,D]（落到 C 之后），反方向 C 拖 A 却正好占位——两个方向语义不一致。
- 工作区（主进程）：LX 整表覆盖不再静默删除本地/joox 曲目——`src/main/modules/sync/listBridge.ts` :288-323 的 `existing` 从 `Map<string, { id; source }>` 改为 `Map<string, MusicItem>`（:289/:293），删除循环（:314-322）改为先 `songToJson(item)`、只有能同时产出 `id` 与 `source` 的才 `removeFromPlaylistDirect`。起因：`src/main/modules/sync/codec.ts:279-292` 的 `songToJson` 只认 qq/kg/wy/kw，`default: return {}`，而 local 与 joox（`src/common/types/music.ts:106`/:112/:120）永远进不了远端列表，于是每次都留在 `existing` 里被当作「远端已删」，在 `overwrite_remote_local` 模式下整批清掉。
- 工作区（主进程）：歌词请求失败不再固化成永久负缓存——`src/main/ipc/handlers/player.ts` :16 引入 `setCachedLyricMiss`，:179/:186 新增 `providerFailed` 标记，:191-195 只有「provider 失败且回退后仍无主歌词」才 `setCachedLyricMiss(target)`，其余路径（:197）维持 `setCachedLyric`；缓存命中分支 :170-177 与 local sidecar :165-168 未动。起因：原代码把 `getLyric` 的失败 `.catch(() => EMPTY_LYRIC)` 吞成空词后无条件 `setCachedLyric`，而 `src/main/cache/lyricCache.ts:38-39` 的 `setCachedLyric` 无条件写 `fallbackVersion: FALLBACK_DONE`（:13 = 2），下次 :170-177 的「有主歌词 or `fallbackChecked`」判据直接返回空词，缓存还会落盘、重启不恢复。对照 `src/main/modules/local-music/enrich.ts:165-167` 的正确写法（`if (!lyricCached) setCachedLyricMiss(item)`）。
- 工作区（主进程）：设置变更的连带动作收成唯一出口——`src/main/ipc/handlers/settings.ts` :23 新增 `export function applySettingsChanged(next, patch?)`（`sendToAllRenderers(SETTINGS_CHANGED)` → `appEvent.emit('settings-updated')` → `if (patch?.network?.proxy) void applyProxy()`），:35 的 `commitSettings` 收成两行；`src/main/modules/backup/index.ts` :14 引入、:175 恢复路径改调它。起因：恢复设置原本直接 `updateSettings(root.settings)`，广播、`settings-updated` 与代理重设三件全跳过，于是恢复完桌面歌词（`src/main/modules/desktop-lyrics/window.ts:296`）、迷你播放器（`src/main/modules/mini-player/window.ts:192`）与渲染层拿到的还是旧设置。`src/main/ipc` 下 `grep modules/backup` 零命中，无循环导入。
- 工作区（主进程）：设置归一化抽成 `normalizeSettings` 并让两条写入路径共用——`src/main/store/settings.ts` :93 新增 `export function normalizeSettings(settings, rawPlayer?)`，把 `load()` 原有的全部不变量原样搬入（srs* 0..100、`srsLimiter` 与 `irsEnabled` 的布尔收敛、miniPlayerOpacity 10..100、volume 0..1、`irsWetPercent` 缺省时按 `100 - legacyDry` 反推并反向镜像 `irsDryPercent`、replayGain* 夹取、`irsProfiles` 过滤 `builtin-srs-normal-headphone`、`irsProfileId` 悬空则清空并关 `irsEnabled`、`themeFps` 夹到 0..144），:211 的 `load()` 传 `parsed.player`（必须传磁盘上的原始对象，否则旧备份的反推分支永久失效），:265 的 `updateSettings` 改为 `normalizeSettings(deepMerge(getSettings(), patch) as AppSettings)`。起因：`updateSettings` 原先只夹 volume/miniPlayerOpacity/windowSize 三项，备份里的越界值会原样落盘、等下次启动才被修正。
- 工作区（主进程）：删除下载任务时连带清理临时文件——`src/main/modules/download/manager.ts` :1000-1021 的 `removeTask` 条件去掉 `existsSync(t.filePath)` 前置（:1004），两个 `try/catch` 分别 best-effort 删除 `t.filePath`（:1006）与 `t.filePath + '.tmp'`（:1012），命名与 :527/:711 的 `${finalPath}.tmp` 一致。起因：只有 abort 路径会连带删 `.tmp`（:786 注释），而 `removeTask` 只有任务仍持 `activeController` 才走 abort；paused/failed/waiting 的任务只剩临时文件时（:980/:992 明确不清零、靠残留 `.tmp` 续传），任务记录被删后 `.tmp` 永久残留且无法定位。
- 工作区（Rust）：切设备整体搬运 controller 并跨搬运音量——`crates/aurora-audio/src/lib.rs` :403-408 新增 `SharedPcmQueue::volume_state() -> (f32, bool)`（读 `gain_bits` 与 `muted` 两个原子），`NativeOutputController::switch_device` 改为 `let (volume, muted) = self.queue.volume_state();`（:752）→ `open_device`（:754）→ `new_controller.queue.set_volume(volume, muted);`（:755）→ `*self = new_controller;`（:764）整体替换。起因有两层：原实现只搬 stream 留着旧 queue，而 cpal 回调闭包抓到的是新 controller 的 queue，生产者会往一个无消费者的队列里推（静音、进度冻结、Sink worker 卡在满队列）；音量与静音存在 queue 的原子而非 stream 上（`set_volume` 只写这两个原子、回调按它们缩放采样），所以只搬 stream 会让切一次设备后音量回到 100%、静音失效。消费侧 `src/main/audio/orchestrator.ts:180-186` 只在建 sink 时下发一次音量，切设备路径（:256-263）不再下发。
- 工作区（Rust）：seek 结束时把 `Ended` 复位为 `Paused`——`crates/aurora-audio/src/sink.rs` :445-453（state 锁内、`state.last_error = None` 之后、`wake.notify_all()` 之前）。起因：`Ended` 是单向门，只有 `stop()` 能清除，于是 play 门承诺的「seek 重播」路径永远走不通；落 `Paused` 而非 `Playing`，`play()` 的门仍保留，播放中 seek 也不会被暂停（其他状态一律不动）。
- 工作区（Rust）：在线流切片在 EOF 后不再拼出反向 Range 头——`crates/aurora-core/src/network.rs` :154-194 的 `plan_stream_range` 新增 `if start_byte >= total { return NetworkStreamRange { start: start_byte, end: start_byte, length: 0, range_header: String::new(), is_final: true } }`（:162-170），末片 `end` 改为 `start_byte.saturating_add(step - 1).min(total.saturating_sub(1)).max(start_byte)`（:171-174）。起因：起点已在或超过文件末尾时 `end` 被钳到 `total - 1` 而低于 `start`，拼出 `bytes=1000-999`，服务端回 416。同时追加 `#[cfg(test)] mod tests`（:227-305，5 条）钉住等号边界、越界不反向、常规首片（与 `scripts/m51-transparency-settings-tests.mjs:167` 的既有断言一致）、末片 `end == total-1`、未知总长回一步且非末片。
- 工作区（Rust/TS 镜像）：`src/main/native/bridge.ts` :1798 同步同一语义（EOF 后返回空区间与空 `range_header`），:1809 的 `end` 用 `Math.max(startByte, Math.min(startByte + step - 1, totalBytes - 1))`，保持两侧一致。该导出在本仓零调用点（`nativeNetworkPlanStreamRange` 全仓只有 :1784 的定义处），空 `range_header` 无消费方。
- 测试：`scripts/renderer-player-state-tests.mjs` 新增第 7 节（6 → 7 小节）、`scripts/renderer-lifecycle-tests.mjs` 28 → 31 项、`scripts/net-and-lyric-cache-tests.mjs` 32 → 35 项、`scripts/main-process-audit-fixes-tests.mjs` 24 → 27 项（I-13a/b/c）、`scripts/audio-engine-safety-tests.mjs` 26 → 28 项（L-1）。既有断言 0 删除、0 削弱；两处删除都不是断言（一句注释措辞、一处 rel map 补逗号）。
- 本轮实测：`npm run verify`（18 段，含 `test:safety` 的 13 套）、`npm run lint:gate`、`npm run typecheck`、`git diff --check` 均退出码 0；`cargo test` 在 `crates/aurora-audio` 48 passed、`crates/aurora-core` 70 → 75 passed（新增 5 条），均 0 failed。负向对照 10 条逐条变红并逐字节还原（详见 `kunyin-neo-remediation-report-2026-10-25.md` §5 的 NC-39…NC-48），其中一条**第一次是假绿**：`indexHint\s*:\s*i` 无词边界，`index.value` 的首字母就蹭过去了，收紧成 `i\b` 后才变红——已如实记录。未做：干净机器验收、用耳朵确认出声——本轮不构成所有者验收通过结论。
- 排查后确认不是缺陷、本轮未改的三处：`setRemoteIdDirect` 只 UPDATE 不调 `notifyChange`，不构成读路径自激；`codec.ts:312` 的 `lxId` 恒为模板字符串，`typeof lxId === 'string'` 过滤不会让远端删除失效；`src/main/modules/backup/index.ts` 与 `src/main/ipc/handlers/settings.ts` 之间无循环导入。

## 2026-10-25 同步编解码往返与备份解压安全批

- 工作区：修 LX 同步线格式的七处缺陷（`src/main/modules/sync/codec.ts`、`src/main/modules/sync/crypto.ts`）——远端缺 `size` 字段的音质档整档丢失、`asLong` 把空串 / `false` / `[]` 退化成 `id=0` 导致多首撞键、酷狗 `_qualitys[k].hash` 往返丢失使 `allHash` 退化、`gunzipSync` 无输出上限（实测 4 MiB → 5471 字节，约 767× 放大）、三份音质 switch 拷贝的 `hires` / `flac24bit` 键名漂移、`songToJson` 的 `default: return {}` 废掉穷尽性检查、零引用的 `generateAESKey`。
- 工作区：`src/main/modules/backup/index.ts` 的 LX 备份解压同样补上 64 MiB 输出上限，并把解压包进 try/catch，超限与「不是有效的 LX 备份」走同一条 `null` 返回，不让 `ERR_BUFFER_TOO_LARGE` 冒到渲染层。
- 工作区：`src/main/providers/kg/item.ts` 的 `addQ` 增加 `hash` 参数并在 8 个调用点补齐，`src/common/types/music.ts` 的 `Quality` 增加 `hash?: string`，同时删掉重复声明了两遍的 `LocalMusicItem`。
- 工作区：新增 `scripts/sync-codec-roundtrip-tests.mjs`（23 条断言、7 小节）并挂进 `test:safety`（13 套 → 14 套，`test` 链仍 18 段），`npm run verify` 退出码 0；负向对照 5 条全部变红并逐字节还原。
## 2026-10-25 歌词解析与音频标签边界批

- 工作区：修歌词解密解析的五处缺陷（`src/main/crypto/lyric.ts`）——`parseKrc` 的逐字正则只吃标签之后的散字，首个标签前的文本与整行无标签的行正文全丢（而 `providers/kg/lyric.ts:139` 拿 `lrc` 当「歌词存在与否」的唯一判据，丢字等于整行消失）；`parseKuwo` 把「有逐字标签 + 时长全 0 + 拉丁正文」一律判成音译行，`<0,0>` 占位的整首英文歌被吞；`parseKuwo` 的重复时间戳配对不认 `line.hasTags`，`[主唱词][译文]` 布局丢主行、`[译文][主唱词]` 布局整体前移一行且首行译文必丢；`parseKrcLanguage` 把所有 `type !== 0` 的项串进同一个 transList 导致多语言译文错行；`decryptKrc` 裸 catch 返回空串、异常无任何日志。
- 工作区：`src/main/providers/kg/lyric.ts:92` 的「逐行」徽标永不出现——`charOut` 对每行都 push `timeTag + chaseContent`，空正文时 `"[00:02.000]"` 仍为真值使 `r.char` 恒真。
- 工作区：修音频标签读写十一处缺陷（`src/main/tag/`）——FLAC 写侧只替换第一个 PICTURE 不看 pictureType 而读侧最后一个生效（换封面失败且顶掉艺人照）、MP3 先 unlink 再 rename 无备份（中途失败音乐文件彻底消失）、MP3 忽略 `header[5]` 的 unsync/扩展头标志且解析失败返回 `{}` 绕过 null 保护（静默抹掉原 TIT2/TPE1/APIC）、无 ID3v2.2 支持、`skipSize` 不与文件大小比较（210 字节文件写出 41 字节）、FLAC 24 位块长静默截断、多 VC 只换第一个、OGG `headerType` 只按 `segOffset > 0` 判续包、`flacBlock` 越界静默截断、OGG 评论包无累积上限、`seqAdjust` 不分 serial（`RangeError Received -1`）。
- 工作区：`src/main/tag/flac.ts` 无新封面时会把旧封面删掉（`picture` 为 undefined 时 `pictureIndex` 停在 -1，所有 type=3 块被丢弃），`fillAudioTags` 只补 artist 就顺手删封面；`src/main/tag/mp3.ts:30` 把「没有 ID3 头」当成「读不到标签」返回 null，裸 mp3 经 `index.ts:78` 的 null 保护被永久拒绝写入、标签永远补不上。
- 工作区：复活死文件 `scripts/tag-roundtrip.test.ts`（322 行、全仓唯一引用是它自己 :6 的注释、从未被执行）——修掉它自己 `picturePayload` 少分配 8 字节导致 PNG 被 `data.copy` 静默截断的问题，去掉 esbuild 依赖改为文件内自注册 resolve 钩子 + `--experimental-transform-types`，新增 `test:tag-roundtrip`；同时新增 `scripts/lyric-parse-tests.mjs`（14 条断言）。两者都挂进 `test:safety`（15 套 → 16 段，`test` 链仍 18 段），`npm run verify` 退出码 0（1027 行，0 条 error TS），既有断言 0 删除、0 削弱。

- 负向对照 10 条（NC-54…NC-63）全部变红并逐字节还原；其中两条第一次是假绿并已如实记录：NC-57 因 `parseKrc` 的 `if (idx < lang.transList.length)` 让多余尾部走不到消费点，改成「2 句歌词 + 第一语种只有 1 行」才暴露；NC-62 因 `writeAudioTags` 在无封面时优先走 `nativeWriteAudioTags`，`tag-roundtrip` 进不到 `writeFlac`，改为在 section 8b 直接调 `writeFlac` 断言旧封面仍在。
## 2026-10-31 音频上游边界、同步可靠性与原生降级路径（M67）

- 工作区：本地 Range 请求倒置区间与空文件不再返回整段（`469beef`）；上游返回 200 却忽略 Range 时按 `effectiveStart` 切片而不是 `upstreamStart`，否则播放器按错误偏移解码（`3bd8873`，`src/main/audio/protocol.ts`）。
- 工作区：同步客户端在远端动作失败时不再推进基线、推送失败自动重试、重连按 3/5/10/20/30s 退避且服务端帧到达才清零；握手补上响应体空闲超时与结束看门狗；CDK 激活提示带 HTTP 状态码（`1f302ed`/`ccd84bf`/`c5e151d`/`21c13b2`/`4cc1b35`/`f1e5226`）。
- 工作区：原生桥的两份降级实现与 Rust 对齐——匹配打分权重与 `bridge.ts` / `bridge-runtime.js` 同口径（`7f69e86`），归一化不再走 `normalize('NFKC')` 而改用 ASCII 折叠（`b2c5e86`，cargo 实测 12 组分叉）；解密失败的密文移入隔离名而不是留在最终名上（`197ac93`）。
- 工作区：新增 6 个守卫脚本（`download-decrypt-failure`、`sync-list-action-failure`、`sync-reconnect-backoff`、`audio-range`、`audio-upstream`、`matcher-fallback-parity`）并挂进 `test:safety`；负向对照 12 条（NC-76…NC-87）全部变红并逐字节还原。

## 2026-10-31 音质择优与请求头兜底对齐 Rust（M68 / M69）

- 工作区：`nativeSelectOptimalQuality` 的 TypeScript 兜底原本退化成「取第一个可用音质」，首选不可得时会静默给出低得多的音质；按 Rust 的等级表重写（`1915198`），新增 `scripts/quality-fallback-parity-tests.mjs`（25 条）。负向对照 NC-88/NC-89 分别退回两份实现。
- 工作区：`nativeNetworkBuildHeaders` 的兜底按 Rust `build_network_headers` 重写（`03d9eae`）——补齐 `Accept-Language`、六源 `Origin`/`Referer`、kw 的 `csrf` 与六套专属 UA，音源名解析改用 `from_str_loose` 口径（trim + ASCII 小写 + 别名），Range 只在 `rangeStart` 存在时才加。期望值取自 `cargo test --lib probe_header_cases` 实测（17 组音源 + 3 组 Range）。新增 `scripts/network-headers-fallback-parity-tests.mjs`（26 条）；负向对照 NC-90。

## 2026-10-31 均衡器文本导出往返（M70）

- 工作区：修 `src/common/domain/equalizerText.ts` 的导出丢数据——`serializeEqualizerApoText` 只遍历 `filters`，而 GraphicEQ 与十段列表导入的 profile 只有 `bands`，于是「导入曲线 → 应用 → 导出 .txt → 再导入」的结果是文件只有标题与 `Preamp: 0.00 dB` 两行，再导入读到十个频段全 0 dB，全程无报错。现在 `filters` 为空时改发一条 `GraphicEQ:` 曲线。
- 工作区：`parseGraphicEqText` 补读 `Preamp:` 行（修前该行被完全忽略，往返丢预增益），并让 `gainAt` 先做精确频点直取——`a + (b - a) * 1` 在 IEEE754 下并不总等于 `b`，没有这一步「导出再导入」就不是逐位相同。
- 工作区：`parseTenBandGainList` 丢掉纯单位 token，`"3 dB, -2 dB, ..."` 不再被拆成 20 个 token 而报错；`3.5dB` 紧贴写法未回归。
- 工作区：新增 `scripts/equalizer-text-roundtrip-tests.mjs`（19 条）并挂进 `test:safety`（24 → 25 段）；负向对照 NC-91…NC-93 全部变红并还原到 sha256 `fce995abb22bc003fbffd3af01bfb37f6a68c62caf0ce3f4e0f3e0f5752557b5`。

## 2026-11-01 均衡器文本解析边界与小数往返（M71）

- `a8cf8f6`：GraphicEQ 按独立配置行和 `#` 注释边界解析，后续或行内注释中的数字不再改变频响；分号点需完整合法，重复曲线和损坏点显式报错。
- 完整十进制/指数词法兼容旧版小数导出；新导出采用普通十进制并保持 bands、滤镜 Fc/Gain/Q 与 Preamp 精度，`-6.125` 不再舍入为 `-6.13`，常见 `-6.50` 格式保持。
- 新增 `scripts/equalizer-text-boundary-tests.mjs` 33 条并接入 `test:safety`（26 段），旧 M70 19 条全绿；`npm run build`、`npm run verify` 均退出 0。NC-94…NC-96 全部变红且逐次按 SHA-256 还原。未生成安装包，未验证外部 Equalizer APO 载入或干净机器。

## 2026-11-01 LX 试听列表稀疏位置追加（M72）

- `d6ff3b3`：LX 试听列表导入从现存歌曲数量取 position 改为复用 `appendSongDirect`。真实删除留下 position 0/9 的空洞时，新曲不再插入旧曲中间；去重和文件内顺序不变。
- 新增真实生产链守卫 `scripts/backup-lx-import-order-tests.mjs`（17 条）并接入 `test:safety`（26 → 27 段）；只用内存 SQLite。NC-97 退回旧算法后 9 通过 / 8 失败，还原 hash 一致。`npm run build` 和 `npm run verify` 均退出 0。
- 发现数据库拒写时备份恢复/LX 导入仍报告歌曲添加成功，登记为 M73 候选；本批未修改该行为。未生成安装包。

## 2026-11-01 备份写入失败传播（M73）

- `8db157a`：歌单歌曲写入现在以事务原子化歌曲 upsert 与关联插入；数据库拒写向调用方传播，恢复/LX 导入只按实际插入数计数，并在中途失败后刷新缓存/列表通知。界面明确提示可能已有部分内容写入。
- 新增 12 项真实模块/IPC 内存 SQLite 守卫；覆盖首条成功、第二条拒写、前序部分写入保留、缓存刷新和 UI 失败状态。NC-98 在隔离副本恢复旧吞错实现后 6 项变红。`npm run verify` 和 `npm run build` 均退出 0。测试触发器模拟数据库拒写，不是硬件磁盘满。

## 2026-11-01 心动模式过期请求失效（M74）

- `48aa27b`：普通选歌或试听切歌开始时推进心动请求代次；在途的旧启动/重建响应不再覆盖新歌曲或新队列。
- 新增 4 个受控 Promise 竞态守卫并接入 `test:safety`（28 个 Node 脚本 + tag 往返，共 29 段）。NC-99/NC-100 分别撤销 `playItem` / `playInTrial` 入口的失效调用后变红；完整 `verify` 和 `build` 均退出 0。没有进行实际播放/听音或打包验收。

## 2026-11-01 退出心动模式使在途队列重建失效（M75）

- `a251124`：`cyclePlayMode()` 从心动模式切换到其他模式时推进 `heartbeatToken`，在途的旧队列重建返回 `stale`，不再覆盖播放模式、当前曲目或队列。
- 将 `scripts/renderer-heartbeat-intent-tests.mjs` 扩展至 5 个受控 Promise 场景；NC-101 移除切换失效条件后，新场景按预期失败。完整 `npm run verify`、`npm run build`、定向守卫和 `git diff --check` 均通过。
- 本批仅验证请求意图竞态，不代表真机播放/听音、UI 自动化或发布包验收。

## 2026-11-01 Rust app 本地曲库持久化（M76）

- `28d4361`：Rust app 正常启动使用 `%LOCALAPPDATA%\KunyinNeo\library.sqlite3` 并载入已有歌单；`--self-check` 仍使用内存库。
- 新增关闭并重开后的歌单持久化测试。`aurora-app` 测试 26/26、`cargo clippy -D warnings` 和 `--self-check` 通过；NC-102 将文件库降级为内存库后，持久化测试失败。
- 仅完成持久化启动纵切；未迁移 Electron 用户数据，未接通文件选择或生产音频播放。

## 2026-11-01 Rust app 本地文件选择与播放控制（M77）

- `93da552`：接通 Win32 本地音频文件选择、SQLite 曲库入库及重启后加载，并使用 `NativePlaybackEngine`/CPAL 提供播放、暂停、seek、音量和静音控制。
- 播放或默认输出设备初始化失败会通过错误对话框和播放栏错误态显示。`aurora-app` 26/26、`aurora-library` 5/5、`cargo clippy -D warnings`、自检、Windows MSVC check 和 `git diff --check` 均通过。
- 本批未执行 NC；未验证真实设备出声，未迁移 Electron 曲库，未接通在线音源。

## 2026-11-01 Rust app 本地音乐目录扫描导入（M78）
- 复用 `aurora_core::scan::scan_dir`，通过 Win32 COM 文件夹选择器选择目录；后台扫描以自定义窗口消息回传结果，SQLite 批量事务 upsert 曲目并报告导入统计和错误。
- 曲库 wheel scroll 与行点击共用偏移。临时磁盘库测试覆盖坏标签回退、非音频跳过、重复扫描幂等和重启后可见；library 批量事务回滚测试通过。
- `aurora-app` 28/28、`aurora-library` 6/6、`cargo clippy -D warnings`、自检、Windows MSVC check 和 `git diff --check` 均通过。未验证实际 Win32 点击、大目录性能或真实设备出声；没有在线音源功能，不代表完整 Rust 版。

## 2026-11-01 Rust app 播放队列与连续切歌（M79）
- Rust app 使用统一队列入口启动本地/模拟曲目，接通 PlayerBar 与 MiniPlayer 的上一首/下一首、列表选曲上下文和自然结束自动切歌；当前曲目播放超过 3 秒时按上一首重播当前曲目。
- `aurora-app` 31/31、`aurora-library` 6/6、`aurora-core` 76/76，app clippy、自检、Windows MSVC target check、`npm run verify`、M79 队列守卫 9/9 与 `git diff --check` 均通过；NC-103 移除 `next_track` 后守卫按预期失败。
- 未做真实 Win32 点击、设备出声、在线 Provider 或同步验收；完整 Rust 版仍未完成。

## 2026-11-01 Rust app 文件关联启动（M80）
- `0ba482a`：Rust 入口用 `args_os()` 保留 Windows 音频路径并将文件关联参数交给本地播放；启动错误写入播放状态后仍显示窗口。
- `aurora-app` 35/35、app clippy、Windows MSVC target check、`npm run verify`、M80 守卫 9/9 与 `git diff --check` 通过。NC-104 错误路径负向对照使守卫 8/9、退出码 1。
- M80 只完成文件关联启动链；未验证真实 Explorer 双击、真实设备出声，也未完成在线 Provider、账号/同步、Electron 曲库迁移或完整 Rust 替代。

## 2026-11-01 Rust app 本地索引搜索（M81）
- `01f75fc`：工具栏与侧栏搜索入口接入 Rust SQLite 本地索引，支持输入、退格、来源筛选和真实空态；搜索结果绘制与队列播放共用过滤后的集合，不再在空结果时显示或播放样例曲目。
- `aurora-app` 38/38、app clippy、Windows MSVC target check、`npm run verify`、M81 守卫 13/13 与 `git diff --check` 通过。NC-105 断开点击侧的来源过滤后守卫 12/13、退出码 1。
- 仅为本地索引搜索；未做在线搜索或真实 Windows IME/桌面验收。自绘输入尚不支持鼠标定位、选区和粘贴。

## 2026-11-01 Rust app 本地歌词与 Windows 安装包（M82）
- `9ac7c56`：本地播放优先读取同名 `.lrc`，无有效侧车歌词时回退音频标签；歌词页移除演示歌词，切换到无歌词曲目时清空 MiniPlayer 与桌面歌词旧状态。
- 新增 M82 歌词回归守卫并接入安全测试链。`aurora-app` 39 个库测试 + 3 个入口测试、clippy、Windows MSVC 检查和 `npm run verify` 均通过；M82 守卫 11/11。NC-106 对歌词清理路径的九种临时变异均使守卫失败；两个 fixture 临时目录仍存在于系统 Temp，未清理。
- 增加 Windows Rust NSIS 打包命令并实际生成 `dist/kunyin-rust-1.1.0-setup.exe`（2,722,049 字节，SHA-256 `52701101373ddb06717a5c08198515438adcbace26246d39a22fdb2e8c1578b9`）。安装器尚未安装验证；真实 Explorer 双击和设备出声也未验收。

## 2026-11-01 Rust app 搜索框 Unicode 剪贴板粘贴（M83）
- `208ae0f`：搜索框焦点下支持 Ctrl+V，从 Windows `CF_UNICODETEXT` 安全读取并将最多 16K UTF-16 单元追加到末尾；过滤控制字符，处理 malformed UTF-16，并在粘贴后只执行一次搜索。
- 新增 `scripts/m83-rust-search-paste-tests.mjs` 10 项并接入 `test:safety`。`aurora-app` 40 个库测试 + 3 个入口测试、clippy、Windows MSVC check、完整 `npm run verify` 均通过。NC-107 把按键分派 `0x56` 变为 `0x57` 后守卫 9/10、退出码 1，fixture 已移除。
- Rust NSIS 包重建成功：`dist/kunyin-rust-1.1.0-setup.exe`，2,724,168 字节，SHA-256 `e24503f1c1f0bdc331cb93cbe86251850e02fc0fcbf1a2d998a62ea525befbde`；release 版本检查、自检与 NSIS 构建通过。真实桌面 Ctrl+V UI 测试未执行，所需用户确认尚待完成。

## 2026-11-01 Rust app 本地播放十段均衡器（M84）
- `a34aa82`：本地解码 PCM 在重采样前接入 10 段 `EqualizerDsp`；播放启动下发当前 DSP 配置，播放中切换预设更新活动引擎，stop/seek 重置 EQ 历史状态。
- M84 守卫 7/7，NC-108 移除 PCM EQ 调用后 6/7、退出码 1。`aurora-audio` 50/50、`aurora-app` 43/43、两 crate clippy、Windows MSVC check 与完整 `npm run verify` 均通过。
- Rust NSIS 包构建、版本检查和自检通过：2,727,743 字节，SHA-256 `3070ec4749bc68563ef689c968c932ef974745c62e8c9b5c2a8d65550d0cf5c9`。未验收真实设备听音或安装。

## 2026-11-01 Rust app 酷狗在线搜索（M85）
- `84a1728`：Rust app 接入酷狗在线搜索，结果在独立列表显示，并保留 hash 与可用音质档 ID 供后续播放解析使用；在线结果不会进入本地模拟播放队列。
- M85 守卫 8/8，NC-109 类型隔离负向对照通过；`aurora-app` 48 个库测试 + 3 个入口测试、Clippy、Windows MSVC 检查和完整 `npm run verify` 均通过。Rust NSIS 包 2,936,050 字节，SHA-256 `fa776a2fc7999dbc6e310ff69043f415e4c49df530fa06954dfcc19a784280b4`。
- 本批完成搜索和结果展示，不含在线播放；未做真实 GUI 点击、视觉、安装或设备验收。

## 2026-11-01 Rust app 酷狗单曲在线播放（M86）
- `1a005bc`：Rust app 点击酷狗结果后按 getUrl 协议解析播放地址，使用 HTTPS TLS、逐跳手动重定向校验、256 MiB 响应上限和完整 `StreamCache`，下载完成后接入 `NativeAudioSink` 播放；远程酷狗状态与本地模拟队列分离。
- M86 守卫 7/7，NC-110 隔离 fixture 移除播放 worker 的 URL 解析调用后按预期 `EXIT=1`；`aurora-app` 62 个库测试 + 3 个入口测试、Clippy、Windows MSVC check、自检和完整 `npm run verify` 均通过。Rust NSIS 包 3,717,219 字节，SHA-256 `d2790675d6cd2321e5c54b461e4405ce9a092d4ac341fb87d6914504200ef79a`。
- 取消标记不能中断已阻塞的同步网络调用；未安装验收、未做真实 Rust 窗口点击/视觉验收或设备出声确认；采用整首下载后播放，不含 Range 边下边播。

## 2026-11-01 Rust app 酷我单曲渐进播放与卡密存取（M89）
- 在 M88 酷我搜索结果上接通 KuWo 单曲播放：数字 music_id 与质量档进入共享 getUrl 后端，关闭自动重定向，复用统一 authst 长度上限，并对未知加密 ekey fail-closed。
- 沿用 64 KiB 首段缓冲、StreamCache 与 NativeAudioSink；新增 Windows DPAPI 按用户加密的 authst 存取、设置页验证/保存/清除、generation/cancel 过期事件保护与错误脱敏。
- M89 守卫 8/8，NC-114 移除 KuWo resolver 调用后按预期失败；M88 守卫 9/9。`npm run verify`、Rust 86 个库测试 + 3 个入口测试、Clippy、Windows MSVC target check 与 `git diff --check` 均通过。代码提交 `fbeb5e7`。
- 限制：未做真实酷我服务、Rust 窗口/安装器/设备出声验收；完整 Rust 替代版、账号/同步、Electron 曲库与设置迁移仍未完成。

## 2026-11-01 Rust app 酷狗首段缓冲渐进播放（M87）
- M87 在收到 64 KiB 初始缓冲后即启动 `NativeAudioSink`，后台 feeder 继续填充 `StreamCache`，并通过 Started / Finished 事件处理完成与失败清理。
- M87 守卫 9/9；NC-111 移除 `stream_audio` 接线、NC-112 将失败清理从 `rposition` 退回 `position`，均按预期失败并恢复。`aurora-app` 65 个库测试 + 3 个入口测试、Clippy（`-D warnings`）、`x86_64-pc-windows-msvc` target check、完整 `npm run verify`、Rust NSIS 构建与 `--self-check` 均通过。包 3,719,656 B，SHA-256 `c8604213fad2cebcf68d905c70b6e54b44289efc8932dc7e6d4f8b15bb0b8a86`。
- 未安装验收、未真实窗口点击或设备听音。取消不能打断同步 ureq 阻塞读，`timeout_read` 为 20 秒但持续滴流可能延长等待；仅酷狗在线，未知密钥加密流拒绝，不支持 Range 快速 seek，账号/同步与 Electron 曲库迁移未完成。

## 2026-11-01 Rust app 酷我在线搜索（M88）
- Rust 搜索页酷我 tab 接入 `search.kuwo.cn/r.s`，复用 `parse_kw_track`，展示独立结果与音质；请求有超时和 2 MiB 响应上限，后台执行，风控与错误可见，过期响应不会覆盖新查询。结果行不进入本地模拟播放队列；当前只展示第一页最多 30 首，不含在线播放。
- M88 守卫 9/9，NC-113 移除 worker 搜索调用后按预期失败，并补充了酷我结果行远程播放分支的隔离断言；M85 点击隔离守卫也已稳固。`aurora-app` 71 个库测试 + 3 个入口测试、Clippy、Windows MSVC check、完整 `npm run verify` 与 `git diff --check` 通过。Rust NSIS 包 3,745,204 B，SHA-256 `00cb90efd9a693e81e680fb3ea50ddab3c61ca45b9f5e92db18d5e14ef356a59`，`--self-check` 通过。
- 未做真实酷我联网/窗口/安装/设备验收；M89 已在后续批次接通播放与 authst 安全存取。

## 2026-11-01 Rust app QQ 音乐与网易云搜索与播放接线（M90）
- 新增 `crates/aurora-app/src/provider_qq.rs`：按 TS 同源的 zzc 签名（SHA1 → 索引表取位 → 异或扰码 → 去 `/+= ` 的 base64 → 整体小写）构造 `https://u6.y.qq.com/cgi-bin/musics.fcg?sign=…` 请求，`DoSearchForQQMusicDesktop` 载荷带 37 字符 searchid，连接/读/写超时 5s/15s/5s，响应体上限 2 MiB，复用 `aurora_core::provider::parse_qq_track` 归一化并按 id 去重，`has_next` 按页满判定（响应没有 total）。
- 新增 `crates/aurora-app/src/provider_wy.rs`：走网易云免加密端点 `https://music.163.com/api/search/get`（生产 TS 的 eapiPost 需要 AES-128-ECB + MD5 + 持久 deviceId，本轮不实现），查询串用 `url` crate 编码，Mozilla UA + `music.163.com` referer，同样 5s/15s/5s 超时与 2 MiB 上限，复用 `aurora_core` 的网易云解析器，`has_next` 用 `songCount` 判定（有 total）。
- `crates/aurora-app/src/remote_audio.rs` 增加 `resolve_wy_url`，校验纯数字歌曲 ID、非空质量档与 authst 长度上限后固定 `platform=wyy` 交给共享 getUrl 后端；`Cargo.toml` 新增 `ring` 与 `base64`，`lib.rs` 注册两个新模块。
- 守卫 `scripts/m90-rust-qq-sign-tests.mjs` 14/14（含「不签名」「把索引 40 改成 39」两条负向对照）、`scripts/m90-rust-wy-search-tests.mjs` 19/19（含 `platform` 写成 `wy`、改用 eapi 端点、回退 QQ 页满分页三条负向对照），均接入 `test:safety`。`cargo test --locked` 105 个库测试 + 3 个入口测试、Clippy `-D warnings`、`npm run verify` 与 `git diff --check` 通过。
- 接线：`state.rs` 增加 qq_/wy_ 各六个播放槽位、`invalidate_qq/wy_playback_request`、四路 `has_remote_track()`、`clear_remote_playback_errors()`、`begin/apply/finish_qq|wy_playback` 与独立哈希域的 `stable_qq|wy_track_id`；`play_queue_index`、`next_track`、`previous_track`、`toggle_play_pause` 的 `remote_ended`、`stop_playback` 统一改走 `has_remote_track()`，`search()` 补两家搜索失效（条件式，已起播的流不被搜索打断）。`window.rs` 增加 `QqPlaybackEvent`/`WyPlaybackEvent`、`PENDING_QQ/WY_PLAYBACKS`、`WM_APP_QQ/WY_PLAYBACK_COMPLETE = 0x8009/0x800A`、两个后台播放 worker、`enqueue_*`（`PostMessageW` 失败用 `rposition` 撤销）、`finish_*`；`handle_click` 补搜索框聚焦与标签切换的 50ms 定时器（四家互 `KillTimer`），并新增 QQ/网易云两个结果行分支，修掉「点结果行毫无反应」（原先落到 `play_queue_at(filtered_search_results())`，本地曲库 `source` 恒为 `local` 使结果数为 0）。
- 接线守卫 `scripts/m90-rust-qq-wy-ui-playback-tests.mjs` 25/25（19 条断言 + 6 条内置隔离负向对照）与 `scripts/m90-rust-qq-url-tests.mjs` 9/9，接入 `test:m90:ui` / `test:m90:qq-url` 与 `test:safety` 链；`cargo test --locked` 133 个库测试 + 3 个入口测试、`cargo clippy --all-targets --locked -- -D warnings`、`npm run verify` 与 `git diff --check` 通过；手动负向对照 NC-120…NC-131 全部记哈希、注入退化、截原始报错、逐字节还原后复核一致（NC-126 复现了 M88 两条 FAIL）。收口提交 `e65bb37` 收窄五个守卫脚本的切片：M88/M89 的 `kwClickBranch` 终点由 `// Results rows` 改为 QQ 分支头（4542 → 1514 字符）、M84 的 `between` 终点由 `pub fn play_queue_at(` 改为 `fn invalidate_kg_playback_request(`（30216 → 1445 字符）、M85/M88/M90 的 painter needle 由字面单行改为 `/paint_*_search_rows\(\s*mem_dc,/` 并让切片校验支持 RegExp；NC-127…NC-131 逐条实证（NC-131 为字面 needle 与正则 needle 的双向对照）。
- 打包：`npm run rust:package:win` 重建 release 与本机 NSIS 包，`target/release/aurora-app.exe` 8,517,632 B / SHA-256 `f8f2a34caa5b5a2b92feb5c99c993e0f515ce7af79a3ad8e066e37260caefaea`，`dist/kunyin-rust-1.1.0-setup.exe` 3,855,154 B / SHA-256 `461314d44960fce6a7c98847fe574db61fcf41935ed330a502fbc795116f226f`；`7z x` 解出的 `kunyin-desktop.exe` 与 release exe 逐字节一致且含 `qq-remote-playback` / `wy-remote-playback` marker，确认安装包含本批次接线。
- 限制：未在真实窗口点击与设备出声验收；两家仍只展示第一页 30 条（`has_next` 只写不读、未接「加载更多」）；QQ 高音质多为 ekey 加密流被一律拒播，可播档位受限；网易云仍走免加密端点，档位天花板为 hires/flac/320k/128k，无 master/atmos。

## 2026-11-08 守卫脚本假绿与切片失配加固（M91）
- 加固：修掉 12 处恒真（假绿）或格式过敏（假红）的断言 —— `m90-rust-qq-wy-ui-playback-tests.mjs` 的 `!production.split('#[cfg(test)]')[0].includes('unwrap()')` 拆成 `state` 与 `window` 两段（`production` 是两者拼接，`split` 只在 `state.rs` 的测试区切开，`window.rs` 的 193,824 字符从未被检查）；同文件的 playerBar 切片终点由 75 字符整行改为短语 `to_wide(&artist_or_error).as_ptr()`；`m82` 的 `refresh_desktop_lyric(frame)` 改为 `unwrap_or_default()` 锚 + 正则；`m84` 的 `playbackImpl` 终点改 `impl LocalPlaybackBackend for NativeAudioSink`（1,944 → 971 字符）并给两处顺序断言补 `> -1` 存在性判断；`m85` 的 `kwClickBranch` 终点改 QQ 分支头（4,542 → 1,514 字符）；`m90-wy` 的 `wyResolverInner` 终点改 `pub fn resolve_qq_url(`（1,810 → 840 字符）；`m90-qq-url` 新增 `resolverImpl` 切片承接全部校验/dispatch/死代码断言；`audio-engine` 先取 `emptyCheck` 再断言顺序；`native-core` 补 `!occupied.contains(&candidate)` 与 `Err(napi::Error::from_reason(` 两条正向断言；`provider-robustness` 改为匹配真正的 `return` 行。
- 验证：九条被改脚本全部通过（`m82` 11、`m84` 7、`m85` 10、`m90-qq-url` 9、`m90-wy` 29、`m90-ui` 25、`audio-engine` 28、`native-core` 59、`provider-robustness` 全过），`npm run verify` 退出 0（CASES 52/52）；负向对照 NC-132…NC-145 共 14 条在隔离 fixture 内逐条变红并还原，其中 11 条给出「旧谓词仍真 / 新谓词变假」的谓词级证据。
- 限制：本批只改守卫脚本，`crates/` 与 `src/` 零改动；`m88`/`m89` 的同型终结符已在 M90 收口提交 `e65bb37` 收窄；个别依赖文案顺序的 `indexOf` 断言仍未逐一做谓词级验证。

## 2026-11-08 Electron 包瘦身、冷启动优化与 GitHub Release 交付（M92）
- 瘦包：`electron.vite.config.ts` 三处 `emptyOutDir: false → true`（renderer 不再叠加陈旧 hash chunk，`out/renderer` 12,846,382 → 5,824,500 B，139 个孤儿产物清零）；5 个渲染层专用且已被 vite 内联的包（`gl-matrix` / `@material/material-color-utilities` / `music-lyric-model` / `lodash-es` / `qrcode`）从 `dependencies` 移到 `devDependencies`；`src/main/providers/kg/lyric.ts` 改 `opencc-js/t2cn`（1,182,355 → 103,504 B）；`electron-builder.yml` 的 `extraResources` 由 2 条目录规则改为 7 条单文件规则，四个平台 `files` 表各排除 `!**/*.map`、`!node_modules/opencc-js/dist/{esm,esm-lib}/**`、`!node_modules/opencc-js/dist/umd/{cn2t,full}.js`、`!node_modules/opencc-js/README*.md`、`!node_modules/opencc-js/CHANGELOG.md`、`!node_modules/node-addon-api/**`。
- 冷启动：`src/main/modules/updater/index.ts` 改为按需 `import('electron-updater')`（同步 require 实测 188.7 ms），启动静默检查延后 5 s 且 `timer.unref()`；`%APPDATA%\kunyin-desktop\window-diagnostics.log` 5 轮中位数 `dom-ready` 934 → 771 ms（−17.5%）、`did-finish-load` 1077 → 935 ms（−13.2%）；`EnumWindows` 轮询测得主窗可见 1395/1235/1273 ms、桌面歌词 900/800/837 ms。
- 体积实测：安装包 98,782,611 → **94,004,088 B**（`app.asar` 33,076,386 → **8,922,983 B**，文件数 1960 → 554）；`7za l` 得 NSIS 载荷 57 files / 10 folders / 解压 300,548,817 B / 压缩 92,889,290 B，`7za x` 解出后与 `dist/win-unpacked` **57/57 sha256 全同（差异 0）**。`--config.compression=maximum` 只差 5 B 且更大，不采用。
- 守卫：新增 `scripts/m92-packaging-and-cold-start-tests.mjs`（8 条正向 + 9 条内置隔离负向对照 = 17 项），接入 `test:m92` 与 `test:safety`；`scripts/ipc-store-safety-tests.mjs` 的依赖键断言改为两区并集比对（允许在 `dependencies`/`devDependencies` 之间移动，不允许增删）。`npm run verify` 退出 0（CASES 52/52，15 段全绿）。负向对照 NC-146…NC-155；NC-155 用 `git show HEAD:` 的改动前文件做整体 fixture 得 **1 passed / 7 failed**，证明断言非恒真。
- 交付：上游 `ikunshare/kunyin-desktop` 无写权限（`permissions.push=false`，`POST .../releases` 404），故 fork 出 `Combineqw/kunyin-desktop` 并在其下发布 v1.1.0 Release（https://github.com/Combineqw/kunyin-desktop/releases/tag/v1.1.0 ），资产安装包 94,004,088 B / `.blockmap` 99,290 B / `latest.yml` 356 B；从 Release 回读下载得同尺寸、sha256 `4f887054615034f603e2dab34a784f21826425922dc0d1d7baba22ae9ee31a99`，与本地构建产物逐字节相同。
- 装-启-卸实测（补做）：`cmd.exe /c "<setup>.exe" /S /D=C:\kntest2` → `INSTALL_EXIT=0` / 8.8 s / 59 文件 / 301,393,157 B，57 个同名文件与 `dist/win-unpacked` sha256 全同（`SAME=57` / `DIFF=0`）；安装目录启动 6 进程全 Responding、两个可见窗口、`window-diagnostics.log` 三条无 renderer-console；卸载器进程约 152 ms 退出，随后异步收尾；等待 12 s 后确认目录·注册表·开始菜单·桌面快捷方式四项全清。
- 提交：代码 `a367d36`（`perf(build)`，9 files +522/−51），记档为本批次第二个提交。
- 限制：安装包只降 4.84%（Electron 39 单文件 exe 211,232,768 B 占载荷 70%，压缩后 60,672,655 B）；装-启-卸已补测，但未在干净机器（空 `%APPDATA%`、空 electron 缓存）从零重跑、未用耳朵确认出声；`music-metadata`（212.1 ms，走 `import()`）与 `semver`（54.8 ms，`src/main/plugins/source.ts` 静态 import）未改；三张主题大图按原样保留；发布在 fork 而非官方仓库；构建未签名（NotSigned）。

## 2026-11-14 交接资料更新与 Rust 路线评估（仅文档）

- 以 `ed74b84` / M92 为接手前基线，更新 CODEX_HANDOFF、DEVELOPMENT_HANDOFF、README 与 MEMORY（v5.96）；纠正 M74 旧摘要、100% 纯 Rust 默认产品、原生壳无安装包等过时事实，区分当前发布形态、历史记录、未来建议与未验收项。
- 路线建议：Electron 继续交付，复用 core/audio/library/player，按用户功能闭环逐步迁移；壳层可整理或局部重建，当前不建议整个 Rust 端从零重写。补记双 N-API 桥、Tauri 命令/事件契约缺口、IME 实测边界与旧 target 路径构建失败的待证假说。
- 基线复验：`npm run verify` 退出 0；aurora-app `cargo test --locked` 为 133 lib + 3 main 全过。Tauri `cargo check --offline` 退出 101（权限生成文件读取旧 `/xie/` 路径）；未修复或宣称构建通过。未重跑安装器、设备出声或主观听音。
- 源码交付：文档提交后从同一 commit 生成 `kunyin-neo-src-2026-11-14-handoff.zip`；完整版本、条目数、字节数、SHA-256 与 Git blob / 导出换行核验结果写入包外 `.receipt.txt`；Windows 脚本仅允许 `.gitattributes` 声明的 LF→CRLF 转换，单独列出清单。本轮无源码、测试、依赖或构建配置改动，不新增 M93 / NC。

## 2026-11-14 Electron 优先、播放竞态与自定义音源（M93–M97，工作区）

- 按用户最新方向优先Electron，保留已有Rust修复与共享核心，不扩建Rust/Tauri UI。报告新增§4.42–§4.46，累计46主题；本轮未提交，不沿用历史commit标作新结果。
- M93保留Rust真实时长/晚到快照/暂停末尾状态和四源滚动点击可达性修复；NC156–158隔离变红并按字节复原。M94修共享audio旧EOF结束新seek的竞态；真实WAV worker回归，NC159退出101后恢复通过。
- M95保留原生HTTP/LX管理预备入口（未完成原生真UI验收），QuickJS引擎提取为`aurora-source`供Electron复用；NC160/161为真实平台映射与HTTPS策略行为变红，live未写入。
- M96修Electron KG同步id=0串缓存，使用hash身份和源revision namespace，旧键不回读；真实codec/LruJsonStore/磁盘9/9。NC162/163各6通过3失败、恢复9/0，fixture源SHA与live一致。
- M97新增Electron设置→音源：HTTP六源、LX四源子集，本地JSON/JS、HTTPS文件直链、手动HTTPS接口；默认停用、启停/设为当前、删除恢复内建；原子保存`userData/data/music-sources.json`。真实types/_qualitys和逐档hash传入共享引擎；AsyncTask后台执行smoke heartbeat48次。
- 修复在途切源、context新key+旧source和缓存命中提前返回竞争；真实rename+预热旧自定义/内建缓存回归修前20/1、修后M97 21/21。NC164 18/3、165 20/1、166 19/2、167 20/1，恢复均21/0。真Electron独立profile验证管理/导入/取消/错误/删除/Escape焦点、浅深色小窗口长名称，并修设置长内容卷走左侧分类；三个UI文件Impeccable detect为空，Rust app lib149/149。
- 最后修复后完整verify和Windows预览包构建通过，重启持久化、隔离打包版LX导入/启用和包内main/preload/native一致性已验；未签名本地安装包精确哈希见报告§4.46，未发布或运行安装向导。LX `ureq`不继承应用代理，完整LX/Node API、真实音频、下载/代理/安装与听音仍按具体证据判断；不宣称任意LX脚本通用。

## 2026-11-14 无扩展名音源链接与HTTP/LX入口（M98，工作区）

- 修复脚本下载地址误填POST解析接口，以及无扩展名HTTPS直链被后缀门禁拒绝。截图404结合生产POST路径确认入口混用；实际端点只隔离GET下载/初始化，未另发POST探测。记录不含实际源名、主机、凭据或正文。
- 远程按UTF-8实际内容识别LX/严格JSON，不盲信后缀/query/Content-Type；真实离线初始化保留，本地文件仍限.js/.json。UI说明两入口、展示LX/HTTP类型并引导误填恢复；404/权限/3xx分别提示，异常不回显敏感URL。
- M98真实service/constants+实际.node受控23/23，M97仍21/21；NC168回退后缀门禁13/10、NC169统一消息回退20/3，恢复23/0且fixture源码SHA与live一致、.node未变；work/m98-nc/summary.json。
- M98完整verify/build退出0；生产IPC+真实native的受控Electron窗口已验误填拒存、焦点提示/转填query、无后缀LX/JSON默认停用、LX启用、HTML/404失败磁盘不变及大小窗口滚动。真实地址隔离GET1次/inspect1次成功，用户profile未改，无resolve/播放。累计47主题、NC至169。M98 build:win退出0，交付名`kunyin-neo-electron-2026-11-14-m98-preview-setup.exe`，95,243,277 B、NotSigned，哈希与54个产物/native核对见§4.47。打包版独立profile完成导入及production preload API关闭重启持久化；部分UI locator会话超时，不声称全UI稳定。M97历史哈希不改；未安装、发布、提交、改用户profile或实际源播放。

## 2026-11-27 Electron 核心迁移、上游同步修复与界面简化（M99–M102，工作区）

- JOOX 歌曲字段、音质及整页搜索结果交由 `aurora-core` 解析。整页通过一次异步原生调用返回，保留上游结果顺序、重复项及分页语义。损坏的音质信息按单曲处理。
- 自建 HTTP 音源的请求参数与响应校验迁入 `aurora-source`。Electron 负责网络、代理和音源状态。Rust 与 TypeScript 兼容路径均限制响应大小和缓存时效数组的嵌套深度。
- 移植上游 `fedb737` 的 LX 整表同步顺序修复。已有歌曲按远端顺序排列，保留的本地独有项目按原相对顺序追加。重复同步跳过无变化的位置写入。
- 主导航增加文字标签，收敛背景与切页动效。歌曲行减少卡片装饰，操作在悬停或键盘聚焦时显示。设置改用分隔线，音源新增方式合并为「HTTPS 链接」「本地文件」「HTTP 服务」。
- 定向回归通过 JOOX 17/17、HTTP 音源 26/26、同步顺序 10/10。Rust `aurora-core` 84/84、`aurora-source` 20/20。

## 2026-11-28 多连接传输与极光界面恢复（M103–M104，工作区）

- 接入上游 `fedb737` 的播放预取和分段下载。可验证为同一版本的普通在线音频支持后台预取，合格下载任务支持并行分段。两条路径共享每主机四个后台连接的额度，播放读流直接取流。服务器不支持分段时，下载转回单连接。分段完成并验证后才发布文件，取消时清理分段临时文件。
- 将 `Content-Range` 校验迁入 `aurora-core` 供两条传输路径复用。校验包含总长度、含尾端点的区间和精确整数边界。旧原生模块缺少该方法时使用 TypeScript 兼容实现。
- 主导航恢复纯图标，保留悬停名称和键盘焦点。恢复极光背景、玻璃层次与列表和设置卡片，加入极光主题的渐变播放进度。小窗口、全屏与减少动态效果模式各采用对应材质设置。
- Rust 核心单测 86/86，原生范围校验与兼容路径 4/4，分段下载回归 18/18。完整回归及 Windows 构建通过，隔离窗口检查覆盖浅色、深色、全屏及减少动态效果模式。AV3A 和 Apple Music 下载与 TTML 歌词待接入。

## 2026-11-30 Electron 上游同步（M105，工作区）

- 列表新增遵循顶部或末尾偏好，重复曲目保留原位，批量新增保留原顺序。
- 设置下拉跟随极光主题，支持键盘、长列表和字体缩放。
- 接入坤音账号 QQ 扫码登录、卡密自查、绑定、换卡、选用及进群验证码。
- 明文 AAC 和 ALAC 下载保留 M4A，Rust 可写入标签。TTML 支持本地边车播放和下载逐字歌词转换。
- 检测到 AV3A 时可自动尝试其他音质。AV3A 解码、Apple Music 音源和 ALAC 转 FLAC 仍待接入。

## 后续

- M92 已在 fork 发布 Electron v1.1.0；官方发布权限、自动更新渠道调整、签名与干净机器/主观体验验收仍需分别处理，不预写完成结论。
