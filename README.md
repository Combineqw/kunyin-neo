# 坤音 neo · kunyin-neo

<p align="center">
  <img src="./resources/icons/icon.png" width="120" alt="坤音 neo 图标">
</p>

**多平台在线音乐 + 面向发烧友的本地曲库。**

坤音 neo 基于 KunYin Desktop 持续演进，保留在线搜索、播放、歌单和歌词能力，逐步补齐本地音乐管理、音量均衡与桌面体验。**当前已交付产品是 Electron + Vue 3 + TypeScript 客户端**；共享 Rust 核心经 `crates/aurora-native` 的 N-API 适配层逐步接入，保留兼容回退。`crates/aurora-app` 是 Win32/GDI 原生壳；`src-tauri` 保留历史验证源码，Tauri 启动入口与测试已退役。纯 Rust Win32 客户端使用独立 Windows x64 预览构建与安装入口，功能和真机体验仍按项验收，Electron 安装链保持独立。

接手前基线为 `ed74b84`，最新工程批次 M92；发布数据沿用该批历史记录。本轮只改文档，复跑 `npm run verify` 与 aurora-app 测试均通过；Tauri 构建检查未通过，详见交接手册。未重新打安装包或进行产品体验验收。

- 项目仓库：[Combineqw/kunyin-neo](https://github.com/Combineqw/kunyin-neo)
- 项目所有者：[南风知我意 (@Combineqw)](https://github.com/Combineqw)
- 协议：[MIT License](./LICENSE)

## 项目来自哪里

本项目衍生自 [ikunshare/kunyin-desktop](https://github.com/ikunshare/kunyin-desktop)，感谢原作者 **ikunshare** 及上游贡献者提供基础播放器与功能实现。

上游提供了 Electron 桌面框架、多音源搜索播放、歌词、歌单、本地导入和主题等基础能力。本仓库可复现的根提交为 `c856e56`，更早记录中的 `eef16b5` 属于历史记账；本分支独立维护后续修改，并保留原项目的 MIT 许可证和版权声明。

## 作者与协作

**Codex · 清言 · Claude · [南风知我意 (@Combineqw)](https://github.com/Combineqw)**

南风知我意是项目所有者与维护者，负责方向、需求和最终验收；Codex、清言、Claude 为 AI 协作署名。上述署名用于本分支的维护与协作，上游原作归属见“项目来自哪里”及许可证。

## 现有基础功能

以下能力继承自上游，在本分支持续维护：

- **在线音乐**：聚合网易云音乐、QQ 音乐、QQ 音乐云、酷狗、酷我和 JOOX 等来源，提供歌曲、专辑与歌手搜索。
- **播放与歌单**：多档音质播放和下载、收藏、试听列表、自建歌单、在线歌单与专辑浏览。
- **歌词**：逐行、逐字、翻译与音译歌词，以及桌面歌词悬浮窗。
- **本地音乐**：导入本地音频、解析标签，读取失败时回退文件名。
- **桌面设置**：多主题、字体与窗口设置、代理设置，以及歌单同步和导入导出。

在线功能的可用性取决于对应来源、账号权限与网络情况。

## 本分支已做的修改

下表保留 M2–M35 等早期批次的演进记录，阶段状态按当批记载；后续进展见其后的 M76–M92 摘要，不应把早期的“尚未接入”当作当前全仓结论。

| 方向          | 已完成内容                                                           | 阶段状态与说明                                  |
| ------------- | -------------------------------------------------------------------- | ----------------------------------------------- |
| 桌面交互      | 极光分隔条、点击弹性回弹、歌词点击跳转                               | 实现已提交，真机体验仍待验收                    |
| Rust 扫描模块 | 音频目录扫描、元数据解析，补充跳过文件、解析失败和遍历错误计数       | Electron 本地扫描优先调用 Rust，异常回退 Node |
| Rust 歌词模块 | LRC 行级解析与 Node 语义比对                                         | 共享核心已接入 N-API，生产歌词链仍保留 Node 能力 |
| Rust 设置模块 | 设置读取、序列化和沙箱回环测试，真实文件由哈希校验保护               | Electron 设置读路径优先调用 Rust，保留 Node 回退 |
| M2 扫描进度岛 | 可取消异步扫描、节流进度、批量事务写入与顶层进度展示               | 已完成，待所有者主观验收                          |
| M3 地基批 | 失焦暂停、封面取色、玻璃三档与动效基础                         | 已完成，待所有者主观验收                          |
| M4 四季极光 | 春夏秋冬主题、日期自动/手动切换与 0.28s 过渡                     | 已完成，待所有者主观验收                          |
| M5 功能批 | F1 本地信息补全、F1.5 ReplayGain、F3' 曲库管家、F2 聚合搜索       | 已完成；F4' 仅完成 WASAPI 评估                   |
| M6 双绑定 | `aurora-core` 共享 Electron N-API 与独立 Tauri v2 验证壳           | 历史验证壳，已退役，未替换 Electron 主壳                     |
| M9 原生切片 | 历史 Tauri Rust commands：设置读写、曲库扫描、歌词解析、能力探针          | 验证壳已退役，Electron 主壳仍为正式产品          |
| M10-M12 Rust 数据与标签 | SQLite 曲库 CRUD、Lofty 标签读写、Electron 本地元数据桥接 | 已完成影子路径，保留兼容回退                  |
| M18-M21 Rust 播放与解码边界 | 播放会话、Electron 播放影子桥、Symphonia 本地解码 | 已完成边界，实际声音仍由 HTMLAudio 输出        |
| M22 Rust 设备输出 | Windows CPAL/WASAPI shared 默认设备、有界 PCM 队列、输出快照 | 已完成输出边界，尚未接入生产播放生命周期      |
| M23 Rust 本地播放 | Symphonia 解码、CPAL/WASAPI shared 输出、播放控制与快照；本地文件原生优先、失败回退 HTMLAudio | 已完成纵向切片；远程/加密流与 DSP 仍由现有路径负责 |
| M26 Rust 本地搜索 | SQLite FTS5 索引、中文安全回退、分页查询与 Tauri command | 已完成本地搜索切片；远程 Provider、认证和同步仍由 Electron 负责 |
| 同源测试      | 将本地音乐纯逻辑抽到 `core.ts`，生产入口与 shadow 扫描共用源码       | 已完成，消除扫描模块的复刻副本漂移              |
| 回归样本      | 固化扫描 8 条、歌词 15 条、设置回环 10 条边界用例                    | 存档记录为 33/33 PASS；用例生成与执行比对需区分 |
| 打包修复      | 修正平台级 `files` 覆盖顶层白名单，排除测试素材、Rust 工程和工具目录 | 历史 asar 从 2844.5 MB 降至 22.2 MB             |
| FPS/GPU 调度  | Rust profile 支持自动显示器同步、连续 FPS 与静态回退；GPU 硬件优先并监控失败 | M34 过渡切片；设置滑杆与原生窗口仍在后续迁移     |
| 合并桌面歌词  | `lyrics / combined` 模式；封面、曲目信息、歌词和播放控制共用一个桌面窗口 | M35 已接入；完整 Rust 原生窗口仍在后续迁移 |
| 工程存档      | `MEMORY.md` 记录决策与里程碑事实，随升版提交                         | 当前档案版本 v5.96；验收结论由项目所有者作出     |

后续里程碑摘要（M76–M90 为 Rust 原生壳切片，M91 为守卫加固，M92 为 Electron 交付）：

| 批次 | 已完成内容 | 边界与状态 |
| --- | --- | --- |
| M76–M84 Rust 本地切片 | 持久曲库、文件/目录导入、本地播放与队列、文件关联启动、本地索引搜索、歌词、Ctrl+V、十段 EQ 与 Rust NSIS 构建入口 | 属于 `aurora-app` 实验；Electron 曲库/设置迁移尚未完成，真实桌面交互与听音仍待验收 |
| M85–M87 酷狗（KG） | 在线搜索、单曲解析与播放、64 KiB 首段缓冲后渐进播放 | 已接通切片；远程顺序流不支持 HTTP Range 快速 seek |
| M88–M89 酷我（KW） | 在线搜索、单曲渐进播放、authst 的 Windows DPAPI 存取与设置页操作 | 未知加密流拒播；真实服务、窗口与设备验收仍待完成 |
| M90 QQ 音乐 / 网易云（WY） | QQ 签名搜索、网易云搜索、搜索结果页与单曲渐进播放接线 | 已完成 provider 与 UI/播放两段接线；不代表完整账号、同步或全功能替代 |
| M91 守卫加固 | 修正断言恒真、切片失配与格式敏感问题，补充隔离负向对照 | 历史验证与边界详见交接手册；未改产品代码 |
| M92 包瘦身与启动延后 | 清除陈旧构建产物、收窄打包依赖/资源，按需加载更新器并将启动静默检查延后 5 秒 | 已闭环；Electron 安装包与装/启/卸记录见下方发布说明及交接手册 |

逐批证据、未验收项和源码包交付说明见 [开发交接手册](./DEVELOPMENT_HANDOFF.md)。Rust 壳已有的搜索/播放切片与安装包不意味着完整 Rust 产品已交付。

2026-09-04 的 Windows 安装包记录为 **97,099,765 字节**（按 1024 换算约 **92.6 MiB**）。这是指定历史构建的记录，后续构建需重新核验，不能据此推断当前机器的性能或体验。

自动化测试和构建结果不等于整机验收通过；真机手感、卡顿、主题观感和功能清单仍由项目所有者检查。

## 规划功能

以下是后续路线与尚未承诺完成的能力。

### 功能路线

已完成 **F1 → F1.5 → F3' → F2**；F4' 目前只有评估记录，生产实现等待所有者决定：

| 顺序 | 功能                | 计划内容                                                   |
| ---- | ------------------- | ---------------------------------------------------------- |
| F1   | 本地音乐自动补全    | 已交付：按标签匹配封面、歌词和专辑名，支持可取消批量任务 |
| F1.5 | ReplayGain 音量均衡 | 已交付：读取标签并平滑应用单曲/专辑增益                   |
| F3'  | 曲库管家            | 已交付：`KUNYIN__` 清理预览/撤销、查重与健康检查           |
| F2   | 聚合搜索增强        | 已交付：六源并发、先回先显、来源标记和过期搜索作废         |
| F4'  | WASAPI 独占评估     | 先评估收益与实现成本，再决定是否实现；不作为现有能力承诺   |

### 性能、架构与体验

- **曲库基建**：增量扫描、SQLite FTS5、虚拟滚动与缓存，围绕大型曲库逐步验证。
- **在线体验**：封面缓存、歌单虚拟滚动和下一首预加载。
- **桌面体验**：继续完善扫描进度岛、封面取色、玻璃与光照、统一动效 tokens、极光返工及失焦暂停的真机验收。
- **架构演进**：Electron 继续作为现有交付主线，共享 Rust 核心经 N-API 逐步接管；Tauri 已退役。Win32/GDI 是独立的纯 Rust Windows 预览版，通过 `npm run rust:build:win` 编译、`npm run rust:package:win` 打包至 `dist/rust-native/`，与 Electron 使用不同安装目录、可执行文件和文件关联。

性能目标需要基准与真机数据支持；不预先承诺内存下降幅度或具体完成时间。

### Rust 迁移路线建议

推荐保留 Electron 的现有交付链，将可复用的扫描、曲库、解析、音频与 Provider 边界逐步下沉到共享 Rust 核心，经 N-API 接回产品。每批按行为对等、错误处理、回退路径和性能数据验收，复用已有实现与守卫，避免仅以语言占比或实验安装包大小判断迁移完成度。

壳层另行评估：对 `aurora-app` 的 Win32/GDI 路线与 `src-tauri` 的 Tauri 路线，分别核对功能缺口、中文输入/IME、无障碍、窗口与桌面歌词、数据迁移、打包更新和维护成本，再以真实服务与设备测试决定是否推进。现阶段不承诺从零重写，也不把任何实验壳视为 Electron 的完整替代。

## 获取与运行

**已发布的 Electron Windows 安装包**：[Combineqw/kunyin-desktop · v1.1.0](https://github.com/Combineqw/kunyin-desktop/releases/tag/v1.1.0)，发布于 **2026-11-08**，安装包为 **94,004,088 字节**。这是 M92 的历史交付记录，安装包未签名；已记录该包的安装、启动与卸载检查，不等于干净机器、真实服务或听音体验全部验收。

项目源码与身份仍为 [Combineqw/kunyin-neo](https://github.com/Combineqw/kunyin-neo)；上述 Release 位于另一个发布仓库。1.2.0 开发状态、验证命令和接手顺序见 [Alpha 7 交接方案](./docs/ALPHA_7_HANDOFF.md)。`electron-builder.yml` 的 `publish` 仍为 `owner: ikunshare` / `repo: kunyin-desktop`，**自动更新渠道尚未切换**，不能由 fork 上已有 Release 推断客户端会从该渠道更新。

源码构建按下方步骤执行；交接记录与源码包范围、冻结版本及核验方式见 [开发交接手册的源码包章节](./DEVELOPMENT_HANDOFF.md#源码包交付物)。

### 开发环境

- 推荐 **Node.js 22.18+**（22.x LTS）及 npm；影子脚本直接导入 TypeScript，使用支持默认类型擦除的 Node 版本。
- 开发客户端使用 Electron 39、Vue 3、TypeScript、electron-vite 和 electron-builder。
- 构建 Rust 核心与 N-API 模块另需 Rust/Cargo、napi-rs 构建依赖及对应平台编译工具；运行 Electron 客户端会优先使用可用的 Rust 本地模块，缺失时回退 Node。

```bash
git clone https://github.com/Combineqw/kunyin-neo.git
cd kunyin-neo
npm ci
npm run native:setup
npm run native:build
npm run build
npm run verify
npm run dev
```

`native:setup` 为 `crates/aurora-native` 准备独立的 `@napi-rs/cli`，根目录 `npm ci` 不会代替这一步；`native:build` 编译 N-API 模块。按当前 `package.json` 与 `scripts/preflight.mjs`，`verify` 先检查 `crates/aurora-native/aurora-native.win32-x64-msvc.node` 和 `out/renderer/index.html`，因此干净检出必须先完成原生与前端构建。当前这条完整验证链以 Windows x64 为前提，其他平台需单独核对产物和测试前置。

### 检查与构建

```bash
# 前置产物就绪后：ESLint、类型检查与完整测试链
npm run verify

# 依赖已安装时，串行执行静态检查、native:setup/native:build、应用构建与测试
npm run verify:full

# 单独编译应用
npm run build

# Windows 安装包
npm run build:win
```

Windows 也可使用根目录的 `build-kunyin.cmd` / `build-kunyin.ps1`。仓库附带的 `tools/node/` 是 Windows x64 构建工具，不随应用打包。构建产物位于 `dist/`。

macOS / Linux 构建入口分别为 `npm run build:mac` 和 `npm run build:linux`；本分支的跨平台体验需分别验证。

`npm run native:compare` 用于 Node/Rust 影子比对，需先准备本机对应的原生模块产物及测试素材。扫描和歌词的边界样本可通过 `node scripts/boundary-fixtures.mjs` 生成；该命令只生成样本，不代表比对测试已经执行或通过。

## Native Rust migration（M10–M33 历史逐批记录）

> 以下英文保留各批次当时的实现边界与检查命令，文中的 “now / remains / later” 只描述对应历史阶段，不代表 `ed74b84` 的整体现状。当前产品形态、M76–M92 进展和迁移建议以上文为准；更多逐批事实与验证边界见 [开发交接手册](./DEVELOPMENT_HANDOFF.md)。本节仅保留历史检查命令，本轮实际复验结果以上文与交接手册为准；未全量重跑历史检查。

M10 extends the Tauri slice with a Rust SQLite repository (`aurora-library`)
that preserves schema v9, system playlists, ordering, redirects, and JSON song
payloads. Tauri commands now expose playlist CRUD/query operations and
read-only Lofty metadata extraction. Electron local-song parsing tries the Rust
metadata bridge first and keeps its existing fallback when the native module is
unavailable or a container cannot be read.

The Tauri shell remains a migration harness while providers, playback,
downloads, tag writing, sync, and desktop window contracts are moved in later
stages. Full Rust native migration is therefore still in progress. Verify the
slice with `cargo check --manifest-path src-tauri/Cargo.toml`,
`cargo test --manifest-path crates/aurora-library/Cargo.toml`, and
`cargo test --manifest-path src-tauri/Cargo.toml`.

The audio migration now includes a Symphonia-backed local decoder in the
shared `aurora-audio` crate. It decodes local, unencrypted files one packet at
a time into bounded interleaved `f32` PCM chunks, and exposes that capability to
the N-API adapter and Tauri shell. Desktop playback still uses the existing
Chromium HTMLAudio fallback; remote streams, provider encryption, device
output, and WASAPI exclusive mode remain later slices.

M22 adds a Windows CPAL/WASAPI shared-mode output controller. It selects the
default endpoint, exposes its sample format and bounded PCM queue, and keeps
the real-time callback non-blocking by emitting silence on queue underrun or
lock contention. This is an output boundary for the next playback slice;
Electron playback, resampling, remote/encrypted streams, and lifecycle
integration still need to move over before native output can be enabled in
production.

M23 adds the first native local-file playback slice. `NativePlaybackEngine`
combines the Symphonia decoder with a bounded PCM queue and Windows shared
output, including bounded linear resampling and deterministic channel mapping
to the default device format. It exposes play, pause, stop, seek, and snapshot
operations through six optional N-API functions. Electron tries this path for
local files and falls back immediately to its existing `kunyin://` + HTMLAudio
route when the native module cannot open the file or the native start fails.
Remote streams and encrypted provider paths are unchanged. DSP/EQ, remote
providers, downloads, encryption, and WASAPI exclusive mode remain later
slices, so the complete application is still a staged migration.

M24 moves QQ QMC2 (`mflac`/`mgg`) stream decryption into the shared Rust audio
crate. The decryptor handles ekey V1/V2 and map/RC4 range chunks by absolute
encrypted-file offset, so HTTP range requests can be decrypted independently.
Electron prefers the `audioDecryptQmc2Chunk` N-API export and keeps the
existing TypeScript decryptor as a compatibility fallback for missing native
modules, stale bindings, or invalid keys. Remote provider requests,
authentication, downloads, DSP, and desktop window integration remain staged
work; this slice does not claim complete Rust migration.

M25 adds a bounded-buffer Rust path for completed QQ encrypted downloads.
`audioDecryptQmc2File` transforms a file in place in 256 KiB chunks, preserving
the absolute offset semantics while avoiding the previous full-file read and
second full-file allocation. Electron uses it when available and falls back to
the existing TypeScript decryptor for older bindings or unsupported keys.

M26 adds a Rust SQLite FTS5 index for local-library search. Song writes and
schema migration rebuild the denormalized index from canonical JSON payloads;
ASCII queries use literalized FTS5 matching with BM25 ordering, while Chinese,
non-ASCII, and short terms use an escaped parameterized `LIKE` fallback so
substring search remains useful with SQLite's unicode61 tokenizer. The Tauri
validation shell exposes the paginated `library_search_songs` command and keeps
the existing JSON DTO shape. Remote providers, authentication, synchronization,
and the Electron production shell remain staged migration work.

M27 shares one 100 ms renderer scheduler between the mini-player and desktop
lyrics state bridges, avoiding duplicate timers while keeping their immediate
state pushes. M28 moves LX sync server URL normalization and persisted-session
validation into `aurora-core::sync`, exposed through N-API and Tauri commands;
Electron retains a TypeScript fallback. HTTP/WebSocket transport, credentials,
encryption, compression, and full sync orchestration remain on the existing
Electron path, so the full application has not yet completed Rust migration.

M29 moves QQ single-track JSON normalization into `aurora-core::provider` and
exposes it through the N-API adapter. QQ and QQC retain the existing provider
request paths while the parser uses Rust first and the TypeScript implementation
as a compatibility fallback. The provider shadow corpus passes at the JSON
boundary; remote HTTP, authentication, encryption, downloads, and the desktop
shell remain staged migration work.

M30 adds the same Rust-first JSON normalization boundary for Netease Cloud
Music single-track responses. The existing eapi/weapi, request scheduling, and
TypeScript fallback remain unchanged. Native release builds use ThinLTO and a
two-job default to keep local CPU and memory pressure bounded while the adapter
grows; `CARGO_BUILD_JOBS` can override that default for a release host.

M31 adds bounded, stateful QMC2 sessions for encrypted remote playback. Each
`kunyin://` HTTP Range response creates one Rust session, parses its ekey once,
and sends only the session id, absolute offset, and bytes for subsequent chunks.
Normal stream completion and renderer aborts close the session; missing or
failing native bindings still fall back to the existing chunk bridge and
TypeScript decryptor. HTTP, proxy, Range handling, and Chromium decoding remain
unchanged. This moves the remote buffering/decryption boundary only; complete
remote playback, provider authentication, DSP, downloads, and desktop shell
migration remain staged work.

M32 keeps the compatibility decryptor lazy: encrypted remote playback does not
construct the TypeScript QMC2 decryptor unless the Rust binding is unavailable
or a native chunk fails. This removes redundant key parsing and fallback state
from the normal Rust path while preserving the existing recovery behavior.

M33 moves theme motion profiles into `aurora-core`. Seasonal blob geometry,
timing, blur, opacity, frame interval, and reduced-motion policy are computed
by Rust and exposed through `themeMotionProfile`; the renderer only applies the
returned values as CSS variables for final compositing. This keeps animation
policy native without pretending Chromium's compositor has been replaced.

M11 also routes Electron's local enrichment, tag reads, and local-library
health probes through the Rust metadata bridge first. The existing TypeScript
tag writers and `music-metadata` fallback remain available for unsupported
containers and compatibility.

## 数据目录

| 系统    | 默认目录                                                        |
| ------- | --------------------------------------------------------------- |
| Windows | `%APPDATA%/kunyin-desktop`                                      |
| macOS   | `~/Library/Application Support/kunyin-desktop`                  |
| Linux   | `$XDG_CONFIG_HOME/kunyin-desktop` 或 `~/.config/kunyin-desktop` |

## 仓库权限与反馈

仓库公开可读，**写入权限由项目所有者控制**，普通访客无法直接推送或修改本仓库。欢迎通过 [Issues](https://github.com/Combineqw/kunyin-neo/issues) 反馈问题；Pull Request 只是变更提案，是否合并由所有者决定。

公开代码仍按 MIT 许可证提供，允许他人在遵守许可证的前提下克隆、fork 和修改自己的副本。这与本仓库的写入权限是两回事。

## 许可与致谢

本项目沿用 [MIT License](./LICENSE)，保留 **Copyright (c) 2026 ikunshare** 及上游版权声明。感谢 KunYin Desktop、Electron、Vue、Rust 及所用开源依赖的贡献者。

请尊重音乐与封面的版权，使用具有合法访问权限的内容。
