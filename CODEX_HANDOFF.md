# KUNYIN Neo · Codex 接手手册（从零上手）

> 读者：第一次打开这个仓库、没有任何上下文的人或 AI 代理。
> 读完这一份就能做到三件事：**跑起来 → 找到要改的文件 → 按本仓库的规矩改，并自己证明改对了**。
> 本文件只讲「怎么上手干活」。项目历史与逐条缺陷明细见第 10 节的文档地图。

## 0. 三十秒速览

- **这是什么**：Electron + Vue 3 + TypeScript 的桌面音乐播放器「坤音 neo」，Rust 核心经 N-API 接入。`crates/aurora-app`（Win32/GDI）和 `src-tauri`（复用 Web UI）是两条实验壳路线；前者已有可构建的 exe / NSIS 包，但都没有达到 Electron 产品功能与验收覆盖。
- **当前进度**　2026-11-30 的 Electron 工作区已同步列表插入偏好、主题下拉与坤音扫码卡密流程。Rust 可写 M4A 标签，下载支持 TTML 转 ELRC，AV3A 检测接入播放音质重试。历史工程基线为 M92，接手 HEAD 为 `c42ffa62343b3426e47957e9c54e33eb1995a962`。实际 HEAD 和工作区用 Git 查询。
- **定向验证**　列表专项 15/15、下载 21/21、音频上游 24/24、Rust 核心 87/87。M99–M105 证据入口、预览包与待同步功能见 [开发交接](./DEVELOPMENT_HANDOFF.md)。
- **工作法**：按当前已授权的继续开发请求执行，Electron是开发与交付主线，保留Rust缺陷修复和共享核心，不扩大Rust/Tauri UI；产品改动带真实路径回归、NC和四处记档。下文过去“仅文档/不改代码”指此前交接任务，不覆盖本轮用户新请求。功能/性能方案见`RUST_UI_DEVELOPMENT_PLAN.md`。
- **当前交接**　1.2.0 Alpha 7 的构建、待验收动效与后续计划见 [Alpha 7 交接方案](./docs/ALPHA_7_HANDOFF.md)。本页的 M105 条目保留为历史记录。

## 1. 这个仓库是什么

衍生自 `ikunshare/kunyin-desktop`（MIT）。本仓库可复现的根提交是 `c856e56`；更早文档里的 `eef16b5` 等属于历史记账，不是本地可解析的对照指针。产品能力：六源在线搜索播放（网易云 / QQ / QQ 云 / 酷狗 / 酷我 / JOOX）、本地曲库、逐字歌词与桌面歌词、10 段均衡器、ReplayGain、歌单同步与备份、主题。

按职责与宿主区分代码，避免把验证壳的存在当作整机迁移完成：

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 主进程 | `src/main/`（107 个文件） | Electron 主进程。Provider、下载、曲库、同步、原生桥都在这 |
| 预加载 | `src/preload/index.ts` | 唯一的 `window.api.*` 白名单 |
| 渲染层 | `src/renderer/`（327 个文件） | Vue 3 界面与播放器 |
| 共享域 | `src/common/`（23 个文件） | 纯逻辑，无 Electron 依赖，**最容易写单测的地方** |
| Rust 核心 | `crates/`（含新增共享 `aurora-source`） | 见 3.3 |
| 纯 Rust 壳 | `crates/aurora-app` | Win32/GDI 原生 GUI 实验；已有安装包，完整替代未完成 |
| Tauri 壳 | `src-tauri/` | 另一条实验路线；配置指向 `out/renderer`，不等于生产能力全部接通 |

## 2. 五分钟跑起来

前置：Node 22（本机实测 v22.23.2 / npm 10.9.8）、Rust + cargo、Windows（原生模块只构建 `win32-x64-msvc`）。

```powershell
npm ci
npm run native:setup      # 一次性：装 napi-rs 构建依赖
npm run native:build      # 产出 crates/aurora-native/aurora-native.win32-x64-msvc.node
npm run build             # 产出 out/renderer/index.html
npm run verify            # lint + typecheck + 18 段顶层测试链
npm run dev               # 起开发客户端
```

**中间两步不能省。** `verify` 里有两条对「已构建产物」的硬断言，干净检出时它们不存在，失败点却埋在某个测试套深处，读起来像测试挂了而不是缺构建。`scripts/preflight.mjs` 会在最前面把这两样检查掉，并直接告诉你该跑哪条命令。

`verify` 故意不自动构建；完整链耗时随环境和测试数量变化，不承诺秒级。依赖安装后，需要一条命令构建并验证可用 `npm run verify:full`。Windows 原生编译还需 MSVC Build Tools / Windows SDK。仓库根和 `crates/` 没有 Cargo workspace，Rust 命令必须指定 `--manifest-path` 或在具体 crate 中执行。

## 3. 代码地图

### 3.1 改界面 / 播放器 → `src/renderer/src/`

| 目录 | 内容 |
| --- | --- |
| `views/` | 页面：`SearchView` `PlayerView` `AlbumView` `ArtistView` `PlaylistView` `PlaylistsView` `DownloadView` `RecommendationsView` `PluginStoreView`，设置页在 `views/settings/`（含 `SettingPlay.vue` 均衡器） |
| `stores/` | Pinia：`player` `library` `search` `settings` `artist` `download` `mv` |
| `composables/` | 组合式逻辑。歌词链路全在这：`useLyricPlayer.ts`（`loadLyric()` 在 :350-417）、`lyricAlign.ts` |
| `audio/` | `audioGraph.ts`：WebAudio 图，均衡器滤镜在 `:271 setEqualizerProfile(preampDb, filters)` |

Electron 界面的宿主业务能力主要通过 `window.api.*` 进入预加载白名单；Tauri 实验通过兼容桥适配，不能直接假设 Electron IPC 契约已全部满足。

### 3.2 改主进程 → `src/main/`

| 目录 | 内容 |
| --- | --- |
| `providers/` | 六个音源：`wy` `qq` `qqc` `kg` `kw` `joox`，加 `base.ts` `getUrl.ts` |
| `native/bridge.ts` / `native/bridge-runtime.js` | 两个实际在用的 N-API 桥入口，改契约要同时核对，见 4.1 |
| `ipc/handlers/` | 18 个 handler，IPC 的落地端 |
| `modules/` | 9 个业务模块：`download` `sync` `backup` `local-music` `media` `mini-player` `desktop-lyrics` `updater` |
| `store/` | 6 个：`db` `library` `settings` `playlog` `recommendation` `daily-recommendation` |
| `crypto/` | 加密格式解密（`mflac.ts` 等） |
| `audio/` | 本地音频协议与 `prefetch.ts` 播放预取 |
| `net/` | 请求头、代理、Range 规划与响应校验、后台连接限额 |
| `windows/` | 窗口与生命周期 |

### 3.3 改原生 → `crates/`

| crate | 职责 |
| --- | --- |
| `aurora-core` | 12 个模块：`scan` `lyrics` `matcher` `metadata` `network` `provider` `download` `settings_io` `sync` `theme` `error` `lib`。**大部分业务真相在这里** |
| `aurora-audio` | 宿主无关的音频后端边界与有界 PCM 传输 |
| `aurora-library` | SQLite 曲库仓储 |
| `aurora-player` | 播放会话与时间轴状态机 |
| `aurora-native` | N-API 胶水，产物 `aurora-native.win32-x64-msvc.node`；LX使用AsyncTask后台执行 |
| `aurora-source` | 共享受限QuickJS LX引擎，供Electron原生桥和Rust实验壳复用 |
| `aurora-app` | 零 WebView 的纯 Rust 壳，验证用 |

### 3.4 改测试 → `scripts/`

2026-11-14 基线共 99 个被跟踪文件，其中 91 个 `.mjs`、3 个 `.ts`。**没有测试框架**（无 Jest / Vitest），全是自制脚本用 `npm run verify` 串起来。这是故意的：脚本能直接跑、能读源码做静态断言、不引入依赖。

## 4. 三个必须先懂的机制

### 4.1 原生模块加载与「静默回退」

`src/main/native/bridge.ts` 是 Rust N-API 的 TypeScript 孪生，共 **103 个** `export function native*`。`loadBinding()`（:470-483）依次试三个路径，全失败就返回 `null`；每个 `nativeXxx` 再用 `?.` 调一次，失败就退回 TS 兜底。

**这意味着：原生模块没加载成功时，程序不报错，只是悄悄用了 TS 实现。** 于是同一个函数有两份真相源，行为可能不同，而且用户看不出区别。

这里踩过一个已经修好的坑，注释留在 `bridge.ts:454-457`：本文件是 ESM，`__dirname` 不存在，直接引用会抛 ReferenceError，而那一行在 `try` 之外，于是每次加载都从 `nativeCandidates` 里炸出去，**103 个入口全部静默退回兜底**——表面上一切正常。

> **修改模块初始化和路径探测时，对可能不存在的运行时全局先作存在性判断，并确保异常能够进入预期回退；不要把保护范围泛化到所有业务代码。**

另一个入口 `src/main/native/bridge-runtime.js` 有 86 个 `native*` 导出，两个桥的导出名并集为 107；音频调度、流协议与部分 IPC 实际导入 JS 桥，不能只检查 TS 桥。2026-11-14 静态引用清点：107 个名字中 69 个在 `src/` 的桥外出现，38 个未出现，其中 26 个在 `scripts/` 出现。这只是符号引用统计，不是运行时覆盖率或死代码证明，Rust 内部调用也不会被这类计数捕捉。

固定工作法：**核对 Rust、TS 桥和运行时 JS 桥对外契约**；真实可达的契约分叉才进入修复。历史批次 R（音质择优）和 T（请求头兜底）可作参考。

### 4.2 IPC 三层

一条调用要穿过三层，改任何一层都要三处对齐：

```text
src/renderer  →  window.api.xxx  →  src/preload/index.ts（白名单）
              →  ipcRenderer.invoke("channel", args)
              →  src/main/ipc/handlers/xxx.ts（实现）
```

- 新增一个能力要改三处：`preload/index.ts` 的白名单、`ipc/handlers/` 的实现、`src/renderer` 的调用方。少一处就是运行时 `undefined is not a function`。
- **没有通用的「白名单通道 ↔ 主进程 handler」对账脚本**。部分守卫脚本会切出 handler 片段做源码级断言（例如 `ipc-store-safety-tests.mjs` 对 search / redirect / account 三个 handler），但新增 IPC 时两侧对齐要你自己确认。

### 4.3 Rust 与 TS 孪生必须同口径

核对口径的标准做法：**先读既定契约与 Rust 实现，再逐条核对 TS / JS 兼容路径和生产调用方**。已有 Rust 契约及行为测试确认正确时，兼容路径向它对齐；Rust 本身有错就修 Rust。语言选择不构成正确性证明，原生壳也不是本轮已批准的唯一最终形态。不能用静态 needle 或测试数量替代行为、调用链和真实交互证据。

历史例子（都已完成，可当模板）：

- **M68（批次 R）音质择优**：TS 兜底按等级表重写，与 Rust 一致。
- **M69（批次 T）请求头兜底**：TS 按 Rust 重写。
- **M70 均衡器文本往返**：先确认 `crates/` 里**没有** EQ 文本编解码器的 Rust 孪生（`serialize_equalizer_apo_text` / `GraphicEQ` 全 0 命中），于是 `src/common/domain/equalizerText.ts` 是唯一真相源，可以直接改。**这个前置检查很重要——先确认有没有孪生，再决定改哪边。**

## 5. 这个仓库的工作方式（最重要的一节）

产品代码修复要自带回归守卫与负向对照。以下 5.1–5.5 针对工程缺陷批次；纯文档交接只做事实核对、差异检查与归档验证，可独立提交 `docs:`，不生成新的缺陷批号或虚构 NC。

### 5.1 一次改动的完整流程

1. **先读权威实现**。要改 TS，先确认 Rust 有没有孪生；要改 Rust，先看 TS 兜底会不会分叉。
2. **确认缺陷可达**。顺着真实调用链走到用户可见的后果，**别改不可达的分支**。仓库里已排除若干理论债（例如 m4a 的 `ftyp` 缺分支：扩展名宇宙只有 mp3/flac，走不到），只记进技术债不改代码。
3. **改最小的一处**。一个提交只解决一个问题。
4. **写守卫脚本**（`scripts/xxx-tests.mjs`），接进 `test:safety`。
5. **做负向对照**：把修复临时撤掉，确认脚本变红；再逐字节还原。
6. **跑全量**：`npm run verify`，要求 0 条 FAIL、0 条 `error TS`。
7. **记档四处**（见 5.5），分两个提交：代码一个、文档一个。

### 5.2 守卫脚本怎么写

没有测试框架。范本：`scripts/quality-fallback-parity-tests.mjs`、`scripts/equalizer-text-roundtrip-tests.mjs`。骨架：

```js
let pass = 0
let fail = 0

function check(name, fn) {
  try {
    fn()
    pass++
    console.log("  ok   " + name)
  } catch (error) {
    fail++
    console.log("  FAIL " + name + " -> " + error.message)
  }
}

check("导出文本不止两行", () => {
  const lines = serialize(profile).split(String.fromCharCode(10))
  if (lines.length <= 2) throw new Error("只有 " + lines.length + " 行")
})

console.log("均衡器文本往返：" + pass + " 通过，" + fail + " 失败")
process.exit(fail === 0 ? 0 : 1)
```

三条硬要求：

- **第 0 节必须是判据**：直接读源码，断言你测的分支确实存在（例如检查源码里是否含 `GraphicEQ: `）。防止脚本测的是一个碰巧同名的桩。
- **带 loader 跑**：`src/common/` 里的 `.ts` 内部用无扩展名相对 import（如 `from "./equalizer"`），Node ESM 直接跑会报 `ERR_MODULE_NOT_FOUND`。单独跑一个脚本时加 `--experimental-loader ./scripts/typescript-test-loader.mjs`。
- **接入 `package.json` 的 `test:safety`**，放在同类脚本旁边。

`scripts/typescript-test-loader.mjs` 做两件事：给相对 import 依次补 `.ts` / `/index.ts`，以及把图片 import 桩成 `asset-stub:`。完整命令：

```powershell
node --experimental-strip-types --experimental-loader ./scripts/typescript-test-loader.mjs scripts/xxx-tests.mjs
```

### 5.3 负向对照（NC）与那条假绿的教训

负向对照 = **把修复撤掉，证明守卫脚本会变红，然后逐字节还原**。没有NC的产品修复守卫不算交付。编号连续递增，当前已记录到 **NC-169**，见报告§5。

**NC-93 的教训（务必记住）**：第一次做 NC 时是**假绿**。测试数据邻点是 0，而 `0 + (7.25 - 0) * 1` 在 IEEE754 下恰好精确等于 `7.25`，所以把「精确频点直取」删掉也不变红。换成邻点 7 / 目标 1.23 之后才红。

> **负向对照必须用能区分实现的数据，不能只看「跑过了」。** 顺便：`a + (b - a) * 1 !== b` 在 ±12 dB 随机值里约 **32.6%** 成立（实测 65,282 / 200,000），所以这类边界不是洁癖。

还原后必须核对文件哈希。例如 M70 还原后 `src/common/domain/equalizerText.ts` 的 sha256 应为 `fce995ab...557b5`（完整值见报告 §4.19）。

### 5.4 提交纪律

- **不 force push**（反正也没有 remote）。
- **不提交**：密钥 / 账号 / 真实音乐素材 / `target/` / `node_modules/` / `dist/` / `out/` / `work/`。`_review/` 是复审材料包，已在 `.gitignore` 里，**不入库**。
- **提交前**：`git diff --check`、`git status`、敏感文件扫一遍。
- **工程批次两个提交**：代码 + 文档，使用 `fix(scope): 中文说明` / `docs: 记档 Mxx ...`；纯文档维护单独一个 `docs:` 提交即可。
- **只记录事实，不替所有者下验收结论**。没跑过的不要说跑过。

### 5.5 批次编号与「记档四处」

批次用 **M 编号**，每个批次是一个主题（一批相关缺陷）。历史批号曾用字母（A…T），对应关系：M=M63、N=M64、O=M65、P=M66、Q=M67、R=M68、T=M69，**M70 起直接用 M 编号**。

一个批次完成要同时改四处：

| 文件 | 改什么 |
| --- | --- |
| `kunyin-neo-remediation-report-2026-10-25.md` | 新增 `### 4.x` 小节（缺陷 / 修法 / 验证 / NC / 边界），并在 §0 §3 §5 §9 §10 补引用 |
| `MEMORY.md` | 首行版本号 +1，追加 `◆ Mxx 中文标题 (English Title)` 条目（格式：`- 起因：` / `· ①…` / `- 验证：` / `- 负向对照` / `- 边界：`） |
| `CHANGELOG.md` | 追加该批次的条目 |
| `DEVELOPMENT_HANDOFF.md` | 新增 `## <日期> <主题>批（事实记录，Mxx）` 段，并更新 `## 当前基线` 的巡检进度行 |

四处齐了才算这个批次收口。**漏一处，下一个人就会读到互相矛盾的文档。**

## 6. 当前状态

下表记录 2026-11-14 的 M98 交付时点。最新工作区增量见开发交接的 2026-11-28 条目。[开发交接](./DEVELOPMENT_HANDOFF.md)

| 项 | 值 |
| --- | --- |
| HEAD / 工作树 | `git rev-parse --short HEAD` / `git status --short`现场读取；最新已提交工程批次M92，M93–M98为本轮工作区改动，未提交。历史M92代码`a367d36`、记档`02d35f7`、补测`ed74b84`仍按原记录解读 |
| 审计基线 | `c856e56` `chore: baseline M59 source snapshot (pre-audit)` |
| 提交总数 | `git rev-list --count HEAD` 现场读取 |
| 已记录批次 | A…T加M70…M98，共 **47** 主题；M93–M98在报告§4.42–§4.47，记录不等于已提交 |
| 版本 | 1.1.0 |
| 最近批次 | M93 Rust时间线/搜索修复保留；M94共享audio EOF/seek；M95原生音源预备/共享引擎；M96 Electron缓存隔离；M97 Electron HTTP/LX管理与解析；M98无扩展名直链、入口辨识及状态提示 |

本轮状态（细节见报告§4.42–§4.47）：

- **M98新增**：脚本下载链接与POST JSON解析接口分开；远程按实际正文导入，无需.js/.json后缀，HTML/未知内容/错误初始化不落盘，本地文件类型规则不变。23项受控回归及NC168/169、完整verify/build与受控真窗口已通过，M98预览包及包内核对、打包版导入/重启持久化也已验证；不以API检查推导全部UI稳定，详见§4.47。

- **Electron主线**：设置→音源支持HTTP六源/LX四源子集，默认停用，文件/HTTPS直链/手动接口、启停/选择/删除与原子持久化；URL缓存按KG hash和源revision隔离，在途切源、context快照和缓存命中提前返回竞争已补行为回归。使用说明见`CUSTOM_SOURCES.md`。
- **Rust保留范围**：M93时间线/搜索与M94共享audio修复收口；M95原生管理入口未验真UI，共享QuickJS已提取到`aurora-source`供Electron AsyncTask后台执行。LX ureq不继承应用代理，完整LX/Node API未实现。
- **当前交付**：M98最后修复后的verify/构建、包内核对与有限打包版检查见报告§4.47；M97历史包见§4.46。管理UI与preload API检查不等于全部界面稳定、真实服务出声或干净安装验收。

此前完成阶段（历史证据，细节见报告§4.24–§4.41）：

- **M75–M84**：心动模式退出作废旧请求；Rust app 接入本地曲库持久化、文件选择、目录扫描、队列、文件关联、本地搜索、歌词、Unicode 粘贴与十段 EQ。
- **M85–M90**：Rust app 接入 KG / KW / QQ / WY 搜索与单曲渐进播放，补凭据存取与取消代次守卫。已有 Rust NSIS 包，仍有首屏分页、加密流与实机验收缺口。
- **M91**：修掉守卫的恒真谓词与源码切片失配，NC-132…NC-145；不是新产品功能。
- **M92**：Electron 安装包 98,782,611 → 94,004,088 B；启动 `dom-ready` 中位数 934 → 771 ms（本机五轮历史测量）。已在 fork 发布并完成本机装-启-卸；干净机器与听音验收仍未完成。

较早修复模板：

- **M69（`03d9eae`）**：请求头兜底的 TS 实现按 Rust 重写。
- **M70（`781c505`）**：均衡器文本导出的静默数据丢失。`serializeEqualizerApoText` 只遍历 `filters` 从不输出 `bands`，而 GraphicEQ 导入产生的 profile 只有 `bands`、`filters` 为空 → 导出 .txt 只有标题和 Preamp 两行 → 再导入十个频段全 0，**全程无报错**。修法：`filters` 为空时改发一行 `GraphicEQ: ` 曲线；同时补 Preamp 解析、单位词过滤（`3.5 dB` 不再被拆成两个数）、精确频点直取。新增 19 条守卫脚本，3 条 NC（NC-91/92/93）。

- **M71（`a8cf8f6`）**：GraphicEQ 不再从后续或行内注释提取数值；完整十进制/指数词法拒绝损坏点。导出以普通十进制保留 bands、滤镜与 Preamp 精度，`1e-7` 和 `-6.125` 可往返。新增 33 条守卫，NC-94…NC-96 全部变红并按哈希还原，`build` 与 `verify` 退出 0，详见报告 §4.20。

- **M72（`d6ff3b3`）**：LX 试听列表导入改用 `appendSongDirect` 按当前最大 `position + 1` 追加；删除留下位置空洞时，新歌不再插入旧歌中间。新增真实生产链守卫 17 条，NC-97 退回 `existing.size` 后 9/17 通过、8 条失败；`build` 与 `verify` 退出 0，详见报告 §4.21。

- **M73（`8db157a`）**：数据库拒写时备份恢复与 LX 导入不再吞异常或虚报成功数；按实际插入计数，单曲写入原子化，批次中途失败刷新缓存并提示可能部分完成。新增 12 条真实模块/IPC 内存 SQLite 守卫，NC-98 在隔离旧实现中 6 项变红。

- **M74（`48aa27b`）**：普通选歌或试听切歌会作废仍在途的心动推荐请求，避免旧响应替换新歌曲/队列。新增 4 个受控 Promise 场景并接入安全链，NC-99/100 分别撤销两个入口的失效调用后变红。完整 `verify` 与 `build` 退出 0，详见报告 §4.22-§4.23。

## 7. 已验证可用的命令与坑

### 7.1 命令

| 命令 | 作用 |
| --- | --- |
| `npm run verify` | preflight + lint:gate + typecheck + test（18 段顶层链） |
| `npm run test` | 只跑测试链 |
| `npm run test:core` | `src/common/` 域测试（含 EQ 文本解析） |
| `npm run test:safety` | 45 段安全链（按 package.json 中 `&&` 分段计，含嵌套 npm script） |
| `npm run verify:full` | 先构建再全量验证 |
| `npm run build:win` | 出发布包（记录大小与 SHA-256） |
| `npm run native:build` | 重编 Rust 原生模块 |

单独跑直接导入工程 TypeScript 的守卫脚本时需要 loader，以解析相对模块与资源 import；只读源码做断言的独立 `.mjs` 不一定需要：

node --experimental-strip-types --experimental-loader ./scripts/typescript-test-loader.mjs scripts/xxx-tests.mjs

### 7.2 踩过的工具坑（省你几小时）

- **读取片段不等于完整文件**：旧执行器曾截断返回而导致 103 个导出误数成 95 个；检查工具给出的总行数，按 offset/limit 续读。数量统计应基于完整文件，并遵守接手环境当前的文件访问规则。
- **中文文件在 pwsh 里 `Select-String` 是 GBK mojibake**，行号还偏移约 40 行。用编辑器的 grep / 读取工具。
- **pwsh 控制台是 GBK**，Python 打印的中文会全成乱码。**这是控制台编码问题，不是文件内容问题**——用「探针字符串是否在文本里」的 True/False 判断，别被乱码误导。
- **`node ... > log 2>&1` 写出的日志是 UTF-16LE**，要用 `utf16le` 读，`utf8` 读出来全是空。
- **NativeCommandError 不等于失败**：node 的 stderr 警告（UNDICI-EHPA / MODULE_TYPELESS_PACKAGE_JSON / ExperimentalWarning）会让 pwsh 显示成错误，但 `$LASTEXITCODE` 才是真判据。
- **Windows shell 引号与 `%` 展开容易污染 Git 参数**：需程序调用 Git 时用 `execFileSync('git', args)` / 参数数组，避免 `execSync` 拼接命令；文本检查仍使用当前环境提供的 read / grep 工具。
- **git 排除路径用 `:!*.md`**，`:(exclude)*.md` 在 node `execSync` 的 Windows 引号规则下会被拆坏。
- **别在 JS 模板字面量里写字面三反引号**，会截断字符串。用 `String.fromCharCode(96)` 拼。
- **单引号字符串里别再放单引号**：写 markdown 代码示例时，把 `invoke(` 和 `channel` 这类片段直接写进单引号字符串会截断字符串，报 `Expected , got <lexing error>`。改用双引号或 `String.fromCharCode(34)` 拼。
- **`edit` 工具要求先用 `read` 读过该文件**（用 node `readFileSync` 读不算），否则报 `file has not been read`。
- **策略拒绝不能换工具绕过**：删除前确认绝对路径和授权；若沙箱或审批策略拒绝，遵守当前会话规则。不能把 `fs.rmSync` 当作绕过策略的办法。
- **NSIS `/D=` 实测坑**：M92 用 `cmd.exe /c` 原样传 `/S /D=C:\kntest2` 才得到正确路径；`/D=` 放最后且遵守 NSIS 参数规则。卸载器进程退出后仍可能异步收尾，M92 等 12 s 才确认目录、注册表、两个快捷方式均消失。
- **日志编码取决于执行器**：上述 GBK / UTF-16LE 是旧运行器实测，不能推断所有 PowerShell 版本；先看 BOM 或使用明确编码。

## 8. 已知技术债与未做项

### 8.1 技术债（不影响使用，但要知道）

1. **`tools/node/node.exe` 被 git 跟踪**，86,997,320 B，约 82.97 MiB，占源码包体积绝大部分。旧 `.mjs` 引用统计不能证明 Windows 构建入口或 CI 不使用它；移除前核对这些依赖，本轮保留。
2. **m4a / MP4 的 `ftyp` 盒不在任何魔数表里**：`crates/aurora-core/src/download.rs:214-226` 的 `looks_like_audio_head`、`src/main/crypto/mflac.ts:273-280` 的 `looksLikeAudio`、`src/main/modules/download/manager.ts:134-155` 的 `sniffAudioExtension` 三处都只认 fLaC / OggS / RIFF / ID3 / MPEG 同步字。**当前不可达**（`extFor` 只产出 mp3/flac，加密格式只有 .mflac/.mgg），属理论债。
3. **`src/common/domain/autoeq.ts` 的 `checksum` 是装饰性字段**：16 个预设各带一个，全仓无人校验，实测 8 种规范化候选 **0/16 命中**，值无法从内容复现。用户改过滑块后必然与实际内容不符。要么删，要么定义规范化算法——**属产品决策**。
4. **无 remote**：`git remote -v` 为空，提交只在本机，交付靠源码包。

### 8.2 未做项

- **干净机器验收**：所有验证都在开发机上跑过，没在一台全新 Windows 上从零装过。
- **用耳朵确认出声**：音频链路只做了程序性验证（PCM 非全零、采样率与声道数正确），没有人真的听过。
- **批次 U**：`nativeLyricsFindActiveLine` 的两处分叉（早于首行时 Rust 回第 0 行 / TS 回 `null`；行间空隙 Rust 二分取 `start <= time` 的最大下标并夹 `progress` 到 1.0 / TS 回 `null`）。该函数在 `src/` 里**零调用点**（渲染层歌词走外部 LRC kit：`useLyricPlayer.ts:350-417` 用 `ParserPipeline`），改它不改变用户可见行为，优先级低。
- **历史 TS 桥巡检另外记录的 8 个兜底**（范围不同于 4.1 的双桥统计，改前重新查调用方）：`nativeScanLyrics`、`nativeAudioReplayGainLinear`、`nativeAudioReplayGainDb`、`nativeLyricsParse`、`nativeDesktopLyricComputeAppearance`、`nativeMiniPlayerComputeAppearance`、`nativeNetworkPlanStreamRange`、`nativeNetworkValidateProxy`。其中 `nativeMiniPlayerComputeAppearance` 已核对与 Rust `lyrics.rs:616-628` 完全一致，**无分叉**。
- **纯 Rust 宿主验收**：M90 已构建 `aurora-app.exe`（8,517,632 B）与 `dist/kunyin-rust-1.1.0-setup.exe`（3,855,154 B），安装器载荷逐字节核对通过；存在产物不代表完整产品、真实窗口或设备出声已验收。旧文档的「没有产物」不再成立。
- **发布与更新渠道**：M92 Electron 包发布在 [Combineqw/kunyin-desktop v1.1.0](https://github.com/Combineqw/kunyin-desktop/releases/tag/v1.1.0)，未签名；`electron-builder.yml` 的 publish 仍指向 `ikunshare/kunyin-desktop`，不能宣称自动更新已切到 fork。本机 Git remote 为空与 Release 已存在是两回事。
- **「最近播放」视图**：产品决策未定。

### 8.3 Rust 路线判断与下一阶段顺序（2026-11-14，建议）

**以 Electron 继续交付、共享 Rust 核心逐步接管为主线。现在不建议全仓或全部 Rust 从零重写。** `aurora-core` / `aurora-audio` / `aurora-library` / `aurora-player` 已有契约、测试和集成使用；保留这些资产。`aurora-app` 的界面及宿主适配层若继续堆叠使开发成本过高，可在保留核心的前提下分模块整理，必要时只重建壳层。

证据：Electron 渲染层约 40,215 行 `.vue` / `.ts`（含大量 vendored 歌词代码，不能当全是自研）；Rust app 为 26 个 `.rs`、15,196 行（含测试），其中 `window.rs` 4,581 行 + `state.rs` 3,626 行约占 54%。两者体量不能换算迁移百分比；瓶颈是产品交互、边界契约与集成验收，不是 Rust 语法。

当前原生壳只接 QQ / WY / KG / KW 四源，未与 Electron 的六源、下载管理、插件、详情页、同步、托盘/系统媒体控制、IRS 音效链等达到同等覆盖。QQ/WY 只展示第一页 30 条；QQ ekey 加密流拒播；WY 仍走免加密 API；顺序远程流尚无 Range 快速 seek，同步阻塞读取不能即时取消。IME 输入、键盘可达性、DPI、设备切换与干净安装需真实桌面验证，缺少显式 IME 分支不能证明中文无法输入。

Tauri 是备选壳而非已完成替代：`src-tauri/tauri.conf.json` 的 `frontendDist` 指向 `../out/renderer`，因此旧 `src-tauri/ui/main.js` 的调用数不能衡量当前 Vue 的接通度。应对账 `src/renderer/src/tauri-bridge.ts`、后端 commands 与事件，并让不支持的调用有明确结果。当前 `cargo check --offline` 在权限生成文件读取处失败，报错引用旧目录 `2026-09-06/xie/.../target/.../app_hide.toml`，当前仓库实际在 `2026-09-06/1/`；缓存绝对路径污染是待验证假设，未隔离 target 复现前不归因于 tauri-build 转义或仓库源码缺陷。

下一阶段按`RUST_UI_DEVELOPMENT_PLAN.md`推进：先完成Electron自定义音源和缺陷验收，再检查既有Vue输入/焦点、DPI与错误状态，按同机profile处理性能热点，最后做完整播放/下载/设备/安装回归。Rust/Tauri新UI扩展暂缓；未来确有迁移需求时再以同一功能切片比较成本，不阻塞Electron交付。

## 9. 常见任务配方

### 9.1 修一个 bug

1. 顺着调用链确认可达，写下用户可见后果。
2. 确认 Rust 有没有孪生（`grep` 关键函数名 / 常量）。
3. 改最小一处。
4. 写守卫脚本（5.2），接进 `test:safety`。
5. 做 NC（5.3），记录编号。
6. `npm run verify` 全绿。
7. 记档四处（5.5），两个提交。

### 9.2 加一个 IPC 能力

对齐 `src/common/types/ipc.ts` 契约、`src/preload/index.ts` 白名单、`src/main/ipc/handlers/xxx.ts` 实现与 `src/renderer` 调用方。既有 `ipc-store-safety-tests.mjs` 只覆盖部分通道；新通道仍要补自己的契约或行为守卫，不能由它通过推断全部对齐。

### 9.3 改 Rust

改动共享核心或 N-API 后重跑 `npm run native:build`，同时核对 `src/main/native/bridge.ts`、`src/main/native/bridge-runtime.js` 与调用方；原生壳的定向测试用 `cargo test --locked --manifest-path crates/aurora-app/Cargo.toml`。单改 `aurora-app` 不意味着 Electron 的原生绑定也需要重建。

### 9.4 重新打源码包

git archive --format=zip --output=../kunyin-neo-src-<日期>.zip HEAD

先提交文档再归档。用 Python `zipfile` 核对：非目录条目集合与 `git ls-tree -r --name-only HEAD` 一致；默认与同一提交的 Git blob 逐字节及 SHA-256 核对；`.gitattributes` 指定 CRLF 的 `.cmd` / `.bat` / `.ps1` 必须先按 LF→CRLF 生成预期导出字节，再核对 ZIP，并验证逆转换还原原 blob。只允许仓库明确声明的转换，不能对所有文件无差别归一化；抽查最新交接标题和 M92 / NC-155。SHA-256 与完整 commit 写入包外回执，避免文档改哈希又让包过期。2026-11-14 最终包命名 `kunyin-neo-src-2026-11-14-handoff.zip`；不带 handoff 后缀的同日包是 `ed74b84` 基线，尚无本轮文档更新。

### 9.5 把交接文档导出成 DOCX

只在用户需要 DOCX 时额外导出，Markdown 始终是仓库内真相源。历史转换脚本位于忽略目录 `_review/`，不会随源码包交付，应先确认实际存在与依赖就绪；导出后核对标题、列表、表格与渲染结果。不要把过去工具的能力限制写成所有接手环境的永久限制。

## 10. 文档地图

| 文件 | 内容 | 什么时候读 |
| --- | --- | --- |
| `CODEX_HANDOFF.md` | **本文件** | 第一次上手 |
| `README.md` | 用户向说明与构建步骤 | 要装环境 |
| `DEVELOPMENT_HANDOFF.md` | 逐批事实记录、Rust 迁移地图、技术债、提交纪律 | 要知道「为什么这么改」 |
| `MEMORY.md` | 里程碑账本（M 编号），决策与事实 | 要查某个 M 编号 |
| `CHANGELOG.md` | 版本变更 | 对外说明 |
| `CUSTOM_SOURCES.md` | Electron设置→音源的协议、模板、兼容限制与恢复 | 添加HTTP或LX脚本 |
| `RUST_UI_DEVELOPMENT_PLAN.md` | Electron优先的功能、交互、性能预算与阶段门槛；保留旧文件名 | 安排后续开发 |
| `kunyin-neo-remediation-report-2026-10-25.md` | **逐条缺陷明细**：47个 `### 4.x` 小节、NC-1…NC-169 | 要查某条缺陷的证据链 |

**读文档的顺序**：本文件 → `DEVELOPMENT_HANDOFF.md` 的「当前基线」和最近三段事实记录 → 需要细节时再查报告对应小节。

## 11. 排错

| 症状 | 原因 | 处理 |
| --- | --- | --- |
| `verify` 在某个测试套深处失败，提到缺 `.node` 或 `index.html` | 没构建 | 跑 2 节里的 `native:build` 和 `build` |
| 原生行为与 Rust 源码不一致 | 原生模块没加载，静默退回 TS 兜底 | 查 `loadBinding()` 的三个候选路径，确认 `.node` 在不在 |
| 单独跑 `.mjs` 报 `ERR_MODULE_NOT_FOUND` | 缺 loader | 加 `--experimental-loader ./scripts/typescript-test-loader.mjs` |
| 中文输出是乱码 | pwsh 控制台 GBK | 用探针字符串做 True/False 判断，不要读乱码 |
| `run_code` 报 `lexing error` | 单引号字符串里嵌了单引号，或程序过长被截断 | 改双引号 / 拆成多次 `appendFileSync` |

---

**最后一句**：这个仓库的规矩不是形式主义。每一条守卫脚本背后都有一个真实发生过的、用户可见的缺陷；每一个 NC 背后都有一次「以为修好了其实没测到」的假绿。照着做，你会比照着不做少踩一半的坑。
