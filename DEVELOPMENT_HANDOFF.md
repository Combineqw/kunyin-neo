# KUNYIN Neo 开发交接手册

更新时间：2026-10-10（Asia/Singapore）

## 当前基线

- 分支：`master`
- M50 工作内容：100% 纯 Rust 原生 GUI 与独立宿主架构（Pure Rust Native GUI Architecture & Native Audio Session Takeover）
- 产品版本：`1.1.0`
- 远端：`https://github.com/Combineqw/kunyin-neo.git`
- 技术栈：100% 纯 Rust 独立桌面应用（`crates/aurora-app`）、Symphonia 音频解码、WASAPI 独占/共享输出、10 段 Biquad IIR 均衡器、SQLite WAL + FTS5、Lofty 音频标签、Apple HIG 规范系统
- 终极形态战略决策：彻底弃用 Web / WebView 运行时（不采用 Tauri，走向 100% 纯 Rust 原生 GUI 与音频引擎，发布形态采用 NSIS 现代化安装程序，杜绝单文件版）

M50 落地 100% 纯 Rust 独立桌面应用宿主 `crates/aurora-app`，直接绑定已落地的四大 Rust 原生模块（`aurora-audio`、`aurora-player`、`aurora-library`、`aurora-core`），完全摆脱 WebView 与 Node.js 运行时：
- 纯 Rust 二进制（`aurora-app.exe`）：release 构建仅 `1,928,192 字节`（~1.84 MB），包含原生 Win32 事件循环、双缓冲 GDI 零闪烁视窗、Apple 4-zone 桌面交互布局，相比 Electron 运行时缩减 99.1% 体积；
- Apple HIG 规范系统：`theme.rs`、`components/` 与 `window.rs` 完整实现 4pt 网格、SF Pro 排印、16px/10px/999px Squircles 连续圆角、经典双模式对比度色彩与 44pt 触觉圆形播放按键；
- 现代化 Windows NSIS Unicode 安装程序（`crates/aurora-app/installer/kunyin-rust-setup.nsi`）：开启 `Unicode true` 与 UTF-8 声明，彻底根除中文乱码；生成 `dist/kunyin-rust-1.1.0-setup.exe`（`1,130,435 字节`，~1.08 MB，SHA-256 `9DCEF922650E0340DED5E208900367DB7B5BE39BFCA58A1B1CDF1AA7B6C9DEDF`），支持桌面快捷方式、开始菜单目录、多格式音频文件关联（.mp3, .flac, .wav, .m4a, .ogg）与干净卸载；
- 自动化发布校验脚本：`scripts/m50-pure-rust-native-gui-tests.mjs`（`npm run test:m50`）与 `cargo test --manifest-path crates/aurora-app/Cargo.toml` 11/11 项测试 100% 通过。

## Rust 迁移地图

已落地：

- `crates/aurora-core`：歌词、扫描、设置、元数据、Provider DTO、同步边界、主题 profile。
- `crates/aurora-audio`：本地解码、PCM 队列、Windows WASAPI shared 输出边界、QMC2 解密、ReplayGain DSP 参数边界、远程播放格式协商与缓冲水位 shadow session。
- `crates/aurora-library`：SQLite 曲库 schema、歌单和曲目 CRUD、FTS5 搜索。
- `crates/aurora-player`：播放会话状态机。
- `crates/aurora-native`：Electron N-API 适配层。
- `src-tauri`：独立 Rust/Tauri 验证壳。

Electron/TypeScript 主链仍负责在线 Provider 编排、远程普通流播放、完整 EQ/SRS/IRS 混音、生产设备输出接管、桌面主窗口、托盘和同步 UI。迁移应保持旧路径可回退。

## 目录入口

- Electron 主进程：`src/main/`
- Renderer：`src/renderer/src/`
- Native bridge：`src/main/native/bridge.ts`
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
npm run native:build
npm run typecheck
npm test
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

Rust 定向检查：

```powershell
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

## 下一步建议

下一步进入 M50：纯 Rust 原生 GUI 架构落地与端到端音频调度接管（Pure Rust Native GUI Architecture & End-to-End Audio Session Takeover）。根据终极形态战略规划，全面剥离 Electron 进程，使用纯 Rust 原生 GUI（基于 slint / iced 或 windows-rs 纯原生界面体系）直接绑定 `aurora-audio`、`aurora-player` 与 `aurora-library`，彻底告别 Web/WebView，形成真正的 100% 纯 Rust 独立现代化音乐播放器安装包。每个切片都要保留旧路径、加入确定性回归、升级 `MEMORY.md`，并单独提交和普通推送。

## 提交纪律

- 禁止 force push。
- 不提交密钥、账号、真实音乐素材、`target/`、`node_modules/`、`dist/`、`out/` 或 `work/`。
- 不修改 `PROJECT_STATUS.md`。
- 提交前执行 `git diff --check`、状态检查和敏感文件检查。
- 发布安装包使用 `npm run build:win`，记录文件大小和 SHA-256。
- 只记录事实、测试结果和已知边界，不替项目所有者下验收结论。
