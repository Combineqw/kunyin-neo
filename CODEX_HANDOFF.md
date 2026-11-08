# KUNYIN Neo · Codex 接手手册（从零上手）

> 读者：第一次打开这个仓库、没有任何上下文的人或 AI 代理。
> 读完这一份就能做到三件事：**跑起来 → 找到要改的文件 → 按本仓库的规矩改，并自己证明改对了**。
> 本文件只讲「怎么上手干活」。项目历史与逐条缺陷明细见第 10 节的文档地图。

## 0. 三十秒速览

- **这是什么**：Electron + Vue 3 + TypeScript 的桌面音乐播放器「坤音 neo」。Rust 核心经 N-API 接入，另有一个纯 Rust 原生壳 `crates/aurora-app` 在并行验证，尚未成为发布形态。
- **现在在哪**：最新巡检批次为 M74（代码 `48aa27b`；此前 M73 为 `8db157a`）。HEAD、工作树与提交总数分别用 `git rev-parse --short HEAD`、`git status --short`、`git rev-list --count HEAD` 现场读取，避免每次记档都让表格中的 tip 过期。审计基线是 `c856e56`。
- **能跑吗**：能。`npm run verify` 全绿（lint + 类型检查 + 18 段测试链）。
- **最大特点**：**这个仓库的每一处改动都必须自带回归守卫和负向对照**（第 5 节）。不按这个来，改动会被打回。
- **没有 remote**：`git remote -v` 为空，所有提交只在本机。交付靠源码包（第 9.4 节）。

## 1. 这个仓库是什么

衍生自 `ikunshare/kunyin-desktop`（MIT），本地改动以 `eef16b5` 为对照基线独立维护。产品能力：六源在线搜索播放（网易云 / QQ / QQ 云 / 酷狗 / 酷我 / JOOX）、本地曲库、逐字歌词与桌面歌词、10 段均衡器、ReplayGain、歌单同步与备份、主题。

技术栈分三块，读代码前先分清，否则会找错地方：

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 主进程 | `src/main/`（107 个文件） | Electron 主进程。Provider、下载、曲库、同步、原生桥都在这 |
| 预加载 | `src/preload/index.ts` | 唯一的 `window.api.*` 白名单 |
| 渲染层 | `src/renderer/`（327 个文件） | Vue 3 界面与播放器 |
| 共享域 | `src/common/`（23 个文件） | 纯逻辑，无 Electron 依赖，**最容易写单测的地方** |
| Rust 核心 | `crates/`（6 个 crate） | 见 3.3 |
| 纯 Rust 壳 | `crates/aurora-app` | 零 WebView 的原生 GUI 验证壳，非发布形态 |

## 2. 五分钟跑起来

前置：Node 22（本机实测 v22.23.2 / npm 10.9.8）、Rust + cargo、Windows（原生模块只构建 `win32-x64-msvc`）。

```powershell
npm install
npm run native:setup      # 一次性：装 napi-rs 构建依赖
npm run native:build      # 产出 crates/aurora-native/aurora-native.win32-x64-msvc.node
npm run build             # 产出 out/renderer/index.html
npm run verify            # lint + typecheck + 18 段测试链，秒级
npm run dev               # 起开发客户端
```

**中间两步不能省。** `verify` 里有两条对「已构建产物」的硬断言，干净检出时它们不存在，失败点却埋在某个测试套深处，读起来像测试挂了而不是缺构建。`scripts/preflight.mjs` 会在最前面把这两样检查掉，并直接告诉你该跑哪条命令。

`verify` 故意不自动构建（要保持秒级、可反复跑）；需要一条命令跑完用 `npm run verify:full`。

## 3. 代码地图

### 3.1 改界面 / 播放器 → `src/renderer/`

| 目录 | 内容 |
| --- | --- |
| `views/` | 页面：`SearchView` `PlayerView` `AlbumView` `ArtistView` `PlaylistView` `PlaylistsView` `DownloadView` `RecommendationsView` `PluginStoreView`，设置页在 `views/settings/`（含 `SettingPlay.vue` 均衡器） |
| `stores/` | Pinia：`player` `library` `search` `settings` `artist` `download` `mv` |
| `composables/` | 组合式逻辑。歌词链路全在这：`useLyricPlayer.ts`（`loadLyric()` 在 :350-417）、`lyricAlign.ts` |
| `audio/` | `audioGraph.ts`：WebAudio 图，均衡器滤镜在 `:271 setEqualizerProfile(preampDb, filters)` |

界面只通过 `window.api.*` 与主进程通信，**没有别的通道**。

### 3.2 改主进程 → `src/main/`

| 目录 | 内容 |
| --- | --- |
| `providers/` | 六个音源：`wy` `qq` `qqc` `kg` `kw` `joox`，加 `base.ts` `getUrl.ts` |
| `native/bridge.ts` | Rust 的 TypeScript 孪生，2344 行，见 4.1 |
| `ipc/handlers/` | 18 个 handler，IPC 的落地端 |
| `modules/` | 9 个业务模块：`download` `sync` `backup` `local-music` `media` `mini-player` `desktop-lyrics` `updater` |
| `store/` | 6 个：`db` `library` `settings` `playlog` `recommendation` `daily-recommendation` |
| `crypto/` | 加密格式解密（`mflac.ts` 等） |
| `net/` | 请求头、代理、Range 规划 |
| `windows/` | 窗口与生命周期 |

### 3.3 改原生 → `crates/`

| crate | 职责 |
| --- | --- |
| `aurora-core` | 12 个模块：`scan` `lyrics` `matcher` `metadata` `network` `provider` `download` `settings_io` `sync` `theme` `error` `lib`。**大部分业务真相在这里** |
| `aurora-audio` | 宿主无关的音频后端边界与有界 PCM 传输 |
| `aurora-library` | SQLite 曲库仓储 |
| `aurora-player` | 播放会话与时间轴状态机 |
| `aurora-native` | N-API 胶水，产物 `aurora-native.win32-x64-msvc.node` |
| `aurora-app` | 零 WebView 的纯 Rust 壳，验证用 |

### 3.4 改测试 → `scripts/`

82 个被跟踪文件，74 个 `.mjs` 脚本 + 3 个 `.ts` 测试。**没有测试框架**（无 Jest / Vitest），全是自制脚本用 `npm run verify` 串起来。这是故意的：脚本能直接跑、能读源码做静态断言、不引入依赖。

## 4. 三个必须先懂的机制

### 4.1 原生模块加载与「静默回退」

`src/main/native/bridge.ts` 是 Rust N-API 的 TypeScript 孪生，共 **103 个** `export function native*`。`loadBinding()`（:470-483）依次试三个路径，全失败就返回 `null`；每个 `nativeXxx` 再用 `?.` 调一次，失败就退回 TS 兜底。

**这意味着：原生模块没加载成功时，程序不报错，只是悄悄用了 TS 实现。** 于是同一个函数有两份真相源，行为可能不同，而且用户看不出区别。

这里踩过一个已经修好的坑，注释留在 `bridge.ts:454-457`：本文件是 ESM，`__dirname` 不存在，直接引用会抛 ReferenceError，而那一行在 `try` 之外，于是每次加载都从 `nativeCandidates` 里炸出去，**103 个入口全部静默退回兜底**——表面上一切正常。

> **改这个文件时，任何新代码都要放进 `try` 内，或先 `typeof` 判断。**

由此产生本仓库的一条固定工作法：**Rust 与 TS 是孪生，改一边必须核对另一边，口径不一致就是缺陷**（见 4.3）。历史上批次 R（音质择优）和批次 T（请求头兜底）都是这么发现并修掉的。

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

核对口径的标准做法：**读 Rust 源码，逐条对照 TS 实现，找出分叉，然后决定以谁为准**。绝大多数情况下 **Rust 是权威**（原生壳才是目标形态），TS 侧向 Rust 对齐。

历史例子（都已完成，可当模板）：

- **M68（批次 R）音质择优**：TS 兜底按等级表重写，与 Rust 一致。
- **M69（批次 T）请求头兜底**：TS 按 Rust 重写。
- **M70 均衡器文本往返**：先确认 `crates/` 里**没有** EQ 文本编解码器的 Rust 孪生（`serialize_equalizer_apo_text` / `GraphicEQ` 全 0 命中），于是 `src/common/domain/equalizerText.ts` 是唯一真相源，可以直接改。**这个前置检查很重要——先确认有没有孪生，再决定改哪边。**

## 5. 这个仓库的工作方式（最重要的一节）

**这里不接受「改完了，看起来对」这种交付。** 一次改动要自带回归守卫和负向对照，缺一不可。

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

负向对照 = **把修复撤掉，证明守卫脚本会变红，然后逐字节还原**。没有 NC 的守卫脚本不算交付。编号连续递增，当前最大是 **NC-155**。

**NC-93 的教训（务必记住）**：第一次做 NC 时是**假绿**。测试数据邻点是 0，而 `0 + (7.25 - 0) * 1` 在 IEEE754 下恰好精确等于 `7.25`，所以把「精确频点直取」删掉也不变红。换成邻点 7 / 目标 1.23 之后才红。

> **负向对照必须用能区分实现的数据，不能只看「跑过了」。** 顺便：`a + (b - a) * 1 !== b` 在 ±12 dB 随机值里约 **32.6%** 成立（实测 65,282 / 200,000），所以这类边界不是洁癖。

还原后必须核对文件哈希。例如 M70 还原后 `src/common/domain/equalizerText.ts` 的 sha256 应为 `fce995ab...557b5`（完整值见报告 §4.19）。

### 5.4 提交纪律

- **不 force push**（反正也没有 remote）。
- **不提交**：密钥 / 账号 / 真实音乐素材 / `target/` / `node_modules/` / `dist/` / `out/` / `work/`。`_review/` 是复审材料包，已在 `.gitignore` 里，**不入库**。
- **提交前**：`git diff --check`、`git status`、敏感文件扫一遍。
- **两个提交**：代码提交 + 文档提交，信息用 `fix(scope): 中文说明` / `docs: 记档 Mxx ...` 的格式。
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

| 项 | 值 |
| --- | --- |
| HEAD / 工作树 | `git rev-parse --short HEAD` / `git status --short` 现场读取；最新已提交批次为 M92：`a367d36`（`perf(build)` Electron 包瘦身与 electron-updater 延后加载）+ 记档提交（即本文件所在提交，报告 §4.41）。前序：`fb6f202`（M91 守卫脚本假绿加固）+ `c31e2f1`（M91 记档）+ `bbd9fc6`（订正 M91 提交哈希）；更早 M90 收口 `1090ad8` → `11ad83d` → `c4c2eb5` → `e65bb37` |
| 审计基线 | `c856e56` `chore: baseline M59 source snapshot (pre-audit)` |
| 提交总数 | `git rev-list --count HEAD` 现场读取 |
| 已落库批次 | A…T 加 M70 … M92，共 **41** 个主题批次（M90 分 provider 与接线两段见报告 §4.39；M91 守卫脚本假绿加固见 §4.40；M92 Electron 包瘦身、冷启动优化与 GitHub Release 交付见 §4.41） |
| 版本 | 1.1.0 |
| 最近三个批次 | M90 QQ 音乐与网易云搜索与播放接线 / M91 守卫脚本假绿与切片失配加固 / M92 Electron 包瘦身、冷启动优化与 GitHub Release 交付 |

最近完成的批次摘要（只到 M74；M75–M92 见报告 §4.24-§4.41）：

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
| `npm run verify` | preflight + lint:gate + typecheck + test（18 段链）。**秒级，改完就跑** |
| `npm run test` | 只跑测试链 |
| `npm run test:core` | `src/common/` 域测试（含 EQ 文本解析） |
| `npm run test:safety` | 29 段安全链（28 个 node 脚本 + tag 往返） |
| `npm run verify:full` | 先构建再全量验证 |
| `npm run build:win` | 出发布包（记录大小与 SHA-256） |
| `npm run native:build` | 重编 Rust 原生模块 |

单独跑一个守卫脚本时**必须带 loader**，否则 `src/common/` 的 `.ts` 解析不到依赖：

node --experimental-strip-types --experimental-loader ./scripts/typescript-test-loader.mjs scripts/xxx-tests.mjs

### 7.2 踩过的工具坑（省你几小时）

- **读文件别信行数**：`read` 工具单次返回会被截断（`limit: 2000` 实际只回 1734 行，`totalLines` 才是真值）。**数行数 / 数函数个数必须用 node `readFileSync`**。曾因此把 103 个 `export function native*` 数成 95 个。
- **中文文件在 pwsh 里 `Select-String` 是 GBK mojibake**，行号还偏移约 40 行。用编辑器的 grep / 读取工具。
- **pwsh 控制台是 GBK**，Python 打印的中文会全成乱码。**这是控制台编码问题，不是文件内容问题**——用「探针字符串是否在文本里」的 True/False 判断，别被乱码误导。
- **`node ... > log 2>&1` 写出的日志是 UTF-16LE**，要用 `utf16le` 读，`utf8` 读出来全是空。
- **NativeCommandError 不等于失败**：node 的 stderr 警告（UNDICI-EHPA / MODULE_TYPELESS_PACKAGE_JSON / ExperimentalWarning）会让 pwsh 显示成错误，但 `$LASTEXITCODE` 才是真判据。
- **`git show <rev>:package.json | node -e ...` 在 pwsh 里拿不到 stdin**，把脚本落盘再用 `execSync` 取。
- **git 排除路径用 `:!*.md`**，`:(exclude)*.md` 在 node `execSync` 的 Windows 引号规则下会被拆坏。
- **别在 JS 模板字面量里写字面三反引号**，会截断字符串。用 `String.fromCharCode(96)` 拼。
- **单引号字符串里别再放单引号**：写 markdown 代码示例时，把 `invoke(` 和 `channel` 这类片段直接写进单引号字符串会截断字符串，报 `Expected , got <lexing error>`。改用双引号或 `String.fromCharCode(34)` 拼。
- **`edit` 工具要求先用 `read` 读过该文件**（用 node `readFileSync` 读不算），否则报 `file has not been read`。
- **pwsh 的破坏性删除可能被拦截**，改用 node 的 `fs.rmSync`（先 `existsSync` + 正则校验路径形态）。

## 8. 已知技术债与未做项

### 8.1 技术债（不影响使用，但要知道）

1. **`tools/node/node.exe` 被 git 跟踪**，86,997,320 B = 82.97 MB，占仓库体积绝大部分。且全仓 `.mjs` 里对 `tools/node` 的引用数为 **0**，是一份没被任何脚本使用的 Node 发行版。
2. **m4a / MP4 的 `ftyp` 盒不在任何魔数表里**：`crates/aurora-core/src/download.rs:214-226` 的 `looks_like_audio_head`、`src/main/crypto/mflac.ts:273-280` 的 `looksLikeAudio`、`src/main/modules/download/manager.ts:134-155` 的 `sniffAudioExtension` 三处都只认 fLaC / OggS / RIFF / ID3 / MPEG 同步字。**当前不可达**（`extFor` 只产出 mp3/flac，加密格式只有 .mflac/.mgg），属理论债。
3. **`src/common/domain/autoeq.ts` 的 `checksum` 是装饰性字段**：16 个预设各带一个，全仓无人校验，实测 8 种规范化候选 **0/16 命中**，值无法从内容复现。用户改过滑块后必然与实际内容不符。要么删，要么定义规范化算法——**属产品决策**。
4. **无 remote**：`git remote -v` 为空，提交只在本机，交付靠源码包。

### 8.2 未做项

- **干净机器验收**：所有验证都在开发机上跑过，没在一台全新 Windows 上从零装过。
- **用耳朵确认出声**：音频链路只做了程序性验证（PCM 非全零、采样率与声道数正确），没有人真的听过。
- **批次 U**：`nativeLyricsFindActiveLine` 的两处分叉（早于首行时 Rust 回第 0 行 / TS 回 `null`；行间空隙 Rust 二分取 `start <= time` 的最大下标并夹 `progress` 到 1.0 / TS 回 `null`）。该函数在 `src/` 里**零调用点**（渲染层歌词走外部 LRC kit：`useLyricPlayer.ts:350-417` 用 `ParserPipeline`），改它不改变用户可见行为，优先级低。
- **其余零调用点原生兜底 8 个**：`nativeScanLyrics`、`nativeAudioReplayGainLinear`、`nativeAudioReplayGainDb`、`nativeLyricsParse`、`nativeDesktopLyricComputeAppearance`、`nativeMiniPlayerComputeAppearance`、`nativeNetworkPlanStreamRange`、`nativeNetworkValidateProxy`。其中 `nativeMiniPlayerComputeAppearance` 已核对与 Rust `lyrics.rs:616-628` 完全一致，**无分叉**。
- **纯 Rust 宿主 release 产物**：`crates/aurora-app` 能编，但没有发布形态。
- **「最近播放」视图**：产品决策未定。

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

改三处：`src/preload/index.ts` 白名单 → `src/main/ipc/handlers/xxx.ts` 实现 → `src/renderer` 调用方。然后跑 `ipc-store-safety-tests.mjs` 确认通道两侧对齐。

### 9.3 改 Rust

改完 `npm run native:build`，再核对 `src/main/native/bridge.ts` 里同名的 `nativeXxx` 兜底是否还同口径——**不然原生模块加载失败时行为会变**。

### 9.4 重新打源码包

git archive --format=zip --output=../kunyin-neo-src-<日期>.zip HEAD

然后用 Python `zipfile` 核对：zip 条目数 = `git ls-tree -r --name-only HEAD` 的条目数，两边差集为空，逐条目解出比 SHA-256。

### 9.5 把交接文档导出成 DOCX

仓库外的 Python（带 python-docx）跑 `_review/md2docx.py`，再用 `_review/check-docx2.py` 校验结构计数（headings / bullets / tables 三项，md 与 docx 必须完全相等）。**视觉检查目前不可用**（当前模型不声明图片输入），所以只做内容与结构检查，交付时要如实说明这一点。

## 10. 文档地图

| 文件 | 内容 | 什么时候读 |
| --- | --- | --- |
| `CODEX_HANDOFF.md` | **本文件** | 第一次上手 |
| `README.md` | 用户向说明与构建步骤 | 要装环境 |
| `DEVELOPMENT_HANDOFF.md` | 逐批事实记录、Rust 迁移地图、技术债、提交纪律 | 要知道「为什么这么改」 |
| `MEMORY.md` | 里程碑账本（M 编号），决策与事实 | 要查某个 M 编号 |
| `CHANGELOG.md` | 版本变更 | 对外说明 |
| `kunyin-neo-remediation-report-2026-10-25.md` | **逐条缺陷明细**：41 个 `### 4.x` 小节、NC-1…NC-155 | 要查某条缺陷的证据链 |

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
