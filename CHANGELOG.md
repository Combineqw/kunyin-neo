# Changelog

本文件只记录已提交的工程变化，不代替真机验收结论。

> 注：下方 M0–M7 各里程碑条目携带的短哈希属于**更早/被压平的历史**。本仓库的根提交即本轮基线 `c856e56`（`git rev-list --count --all` 的数值随本轮记档增长，需要时现算），这些哈希在本仓库 `git cat-file -t` 一律 `fatal: Not a valid object name`，属历史记账而非可复现指针。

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

## 后续

- M7 发布收尾需要由项目所有者结合最终构建产物和主观清单决定发布渠道；本仓库不在此处预写验收结论。
