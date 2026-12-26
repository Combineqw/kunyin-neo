# HANDOFF_kunyin.md — 坤音 Neo 本轮收尾报告（R-01）

- 炉名：kunyin
- 仓库：`F:\Dev\KunyinNeo\workspace\kunyin\kunyin-neo`（分支 `master`，HEAD `e7ff1ed`，未配置 remote）
- 本轮主题：用户两张播放条报错截图 → ①《在梅边》「无法载入音频（直链失效或代理不可用）」②《Intro》王力宏「Temari 密钥模板无效」
- 工作区状态：**未提交**（按交接红线，本轮未执行 `git commit` / `git push` / `git reset`）；改动全部保留在工作区


> **后续轮次（同一工作区，仍未提交）**：2026-12-25 完成 R-02 上游同步（更新器迁移 GitHub Releases + 应用公告/停用/节日免费模式）与 MR-01 Rust-Miuix 设计令牌（`1.2.0-alpha.13`，报告 §4.57、NC-180）；2026-12-26 完成 MR-02 / R-03 歌词净化规则进 Rust（`aurora-core::lyric_rules` + 5 个 N-API 导出 + 主进程 `/app/lyricRules` 模块 + 渲染层 `cleanLyricTracks` 接入，守卫 `scripts/lyric-rules-tests.mjs` 20/20、NC-181/NC-182、CDP 实机冒烟与 `npm run verify` 退出 0，报告 §4.58）；同日完成 MR-03 曲库写入全量 Rust 化 + 搜索索引原生快照 + 播放记录写入（`aurora-library::live_commands` + N-API 6 导出 + 主进程接线与严格/回退开关，守卫 `scripts/library-write-tests.mjs` 14/14、NC-183、10 万首基准、CDP 实机冒烟与 `npm run verify` 退出 0，报告 §4.59，严格口径 18/36 = 50%）；同日完成 MR-04 同步列表桥与编解码进 Rust（`aurora-core::sync` codec/crypto/rpc/list + 17 个 N-API 导出，`codec.ts` 收敛为 36 行薄转发、`listBridge.ts` 合并计划走 Rust，守卫 `npm run test:sync-native` 10/10 + 本机 LX v4 协议服务端冒烟 `test:sync-e2e` + NC-184 与 `npm run verify` 退出 0，报告 §4.60，严格口径 20/36 ≈ 56%）；同日完成 MR-05 下载 D3（`aurora-core::download::{naming,queue}` + 12 N-API 导出，命名/整专归组规则、母带 `.flac` 扩展名、队列调度与分段计划进 Rust，`npm run test:download-native` 8/8 与上游原版对拍 8,400 组零差异、NC-185 与 `npm run verify` 退出 0，报告 §4.61，严格口径 21/36 ≈ 58%；R-05 下载页整专卡片 UI 与 R-06 本地列表自动刷新未做并已说明原因）。本文件 §1–§5 的 R-01 结论（含《在梅边》未修复、alpha.12 安装包为最新构建产物）仍然有效；alpha.13 / MR-02 之后未再重建安装包。计划与进度见 `docs/RUST_MIUIX_SYNC_PLAN.md`（桌面副本同步更新）。

## 1. 已完成项

### 1.1 报错②「Temari 密钥模板无效」— 已修复
- 根因：服务端 `/app/key` 模板已升级为**紧凑 AES-128-CBC** 形态（`{"arch":"aes128cbc","key":"<b64>","iv":"<b64>"}`，或附加 `aesKey/aesIv`，或仅 `key/iv`；raw std base64，key/iv 各 16 字节——与上游 `SyngUp/amcore-hiro-go` `fairplay/template.go` 的 `ParseTemplate` 口径一致）。仓库内置 Temari WASM（`src/main/audio/temariWasmBinary.ts`，158,208 B，sha256 `0500e386…`，与 1.1.2 的完全相同）的 `tmpl_from_json` 只认旧扁平白盒模板（`ctx/state/rcx/rax/rdx/r9/rbp`），对紧凑 JSON 返回 0 → 旧 `TemariTemplate` 抛「Temari 密钥模板无效」。1.1.1/1.1.2 参考产物同样无 `aes128cbc` 分支，属服务端升级带来的共同缺口。
- 修复文件：`src/main/audio/temari.ts`
  - 新增导出 `parseCompactAesTemplate(json)`：在进 WASM 之前识别紧凑形态（`arch.trim().toLowerCase()==='aes128cbc'`，或出现 `aesKey/aesIv`，或仅 `key/iv` 且无 `ctx/state`）；Base64 容忍空白 / URL-safe / 缺省 `=` 并校验字符集；key/iv 必须解出 16 字节，否则抛带原因的「Temari 密钥模板无效（紧凑 AES-128-CBC 模板的 key/iv 须为 16 字节 Base64）」。
  - `TemariTemplate` 命中紧凑模板时走 `node:crypto` `createDecipheriv('aes-128-cbc', key, iv)` + `setAutoPadding(false)`，与上游 `fairplay/key.go` `DecryptSample` 同语义：只解密 `len &^ 15` 对齐前缀、不足 16 字节的尾部原样保留、每次调用从同一 IV 重新开始、不足一块直通；`close()` 幂等。
  - 白盒模板仍走原 WASM `tmpl_from_json` / `decrypt_sample_ffi`，行为不变。顺带修正 `private readonly handle: number = 0` 的类型标注（`tsc -p tsconfig.node.json` 通过）。
- 新增守卫测试：`scripts/temari-template-tests.mjs`（`npm run test:temari`，挂入 `test:safety` 紧随 `test:mini-player`；`TEMARI_FIXTURE_ROOT` 仅供 NC 隔离夹具），7/7 通过：判据源码正则；`arch=aes128cbc` 往返与 Node 参考逐字节一致 + 尾部保留 + 重复解密 IV 复位 + `close()` 后拒绝；`aesKey/aesIv` 附加 / 仅 `key/iv` / base64url / 大小写 / 空白变体；非法紧凑模板抛带原因错误；合成旧白盒 `ctx(0x8000)/state(0x2000)` 仍走 WASM 得有效句柄；负向基线：紧凑 JSON 直接喂旧 WASM `tmpl_from_json` 必得 0；NIST SP 800-38A F.2.1 AES-128-CBC 已知向量逐块还原且重复解密不串联 IV。
- 负向对照 **NC-179**：`work/nc-179/run.mjs`（隔离夹具 `work/nc-179/iso` 仅复制 `temari.ts`、`temariWasmBinary.ts`、测试脚本）：把 `isCompactShape` 改为 `false && (…)`（不再识别紧凑模板，全部交给旧 WASM）→ 最终用例集下 `3 通过，4 失败`、退出 1（首项 `FAIL arch=aes128cbc + key/iv… -> Temari 密钥模板无效`，与修复前旧代码报错一致）；还原后 `7 通过，0 失败` 退出 0；live `src/main/audio/temari.ts` sha256 `a865bea0ded73afd6f627afa64489060731b5b41de7ca85251ee5c384bfc53ba` 前后一致（`work/nc-179/result.json`）。

### 1.2 报错①「在梅边 无法载入音频（直链失效或代理不可用）」— **未修复，仅定位，如实汇报**
- 用户点的是**汽水音乐（qs）版**《在梅边》：已装应用 `Local Storage/leveldb` 存档显示队列 10 首全为 qs《盖世英雄》专辑，当前曲 `{type:'qs', id:37376860629983, trackId:'7201067177863186433', title:'在梅边', quality:'hires'}`；用户设置 `preferredQuality=hires`、`nativeRemoteAudioEnabled=true`、`mixMode=autoMix`、`autoSwitchSource=true`、`blockAi=true` 且 `aiQualities=['atmos','atmos_plus','master']`。
- 该曲仅 128k（4,574,125 B）/ hires（11,112,813 B，无损 HiRes）/ atmos 三档；128k 与 hires 都走后端 CENC 加密 MP4（ClearKey 源自响应 `spade_a/clearKey/key/ekey/encrypt_info` + `kid/keyId`，AES-128-CTR `cenc`，`enca`+`sinf`+`tenc`+`senc`），由 `kunyin://` 的 `serveCencStream`（`src/main/audio/protocol.ts`）+ Rust `aurora-audio/src/cenc.rs` 经典非分片会话流式解密后喂 `<audio>`；解码器只接受 `mp4a`（AAC）与 `fLaC`（FLAC）。
- 证据链：
  1. 已装 alpha.11 的 asar 主进程**已含 M109-0**（推广拦截、`汽水 CENC 流初始化或解密失败` 等字样均在）→ 该文案只可能来自 `<audio>` 的 `MEDIA_ERR_SRC_NOT_SUPPORTED`（`src/renderer/src/playback/mediaError.ts`），而 qs 未激活/被拒/推广回退的取链提示都是新文案「内建解析未返回真实播放地址（后端返回的是推广音频，需有效卡密解锁，或在「设置 → 音源」启用自定义音源）」。
  2. `data/auth.bin` 于 13:41:46 被重写（应用内只有「提交卡密通过」或「清除卡密」会写该文件），但 `url-cache.json` 命名空间 `builtin-cdk-v1 / music-source-v1:20:builtin / 230e273c…:1` 的代数全程为 1（媒体卡密上下文 authst/isValid 自 13:16 启动以来未变）→ 用户大概率在 Apple 报错后重新提交了同一张有效卡密，卡密状态本身没问题。
  3. 同命名空间 13:37:39–13:39:27 的 am《在梅边》320k+flac 与《Intro》（am_1134344901）320k+flac 共 4 条 `apple-hls` 解析结果已入缓存（缓存只存成功结果）→ 取链成功，随后在 `/app/key` 模板构造处抛出「Temari 密钥模板无效」（该文案只由 `new TemariTemplate(JSON.stringify(response.data))` 抛出）。
  4. 同命名空间 32 条缓存全是 am(10)/wy(10)/qq(8)/kg(4)，**无任何 `qs_` 条目**且缓存未满 200（说明会话内 qs 取链都没进缓存：不是解析失败就是根本没发出）。
  5. `window-diagnostics.log` 仅记录 console level≥2：13:22:57 一次、13:39:59–13:42:14 八次 `[player] 共享音频图无法开始播放 [object DOMException]`（来自 `playWithFadeIn` 的 catch，是 `audio.play()` 被拒，不是 Temari 报错路径）；13:22:55 的 qs《刀剑如梦》`played_ms=26.5s` 是历史成功播放事件（`song_id -6471884636116806` 对应曲目 id 123017813046644 现不在 songs 表）。
  6. 用占位无效 authst 经加密信封探测 `/app/getUrl {platform:'qishui'}`（`work/qs-diag/probe-qs-geturl.cjs`，不打印直链）：在梅边各档与刀剑如梦各档均返回 code 200 + 推广 mp3（`cdn-img.gitcode.com`），被 `isBackendPromoUrl` 先行拦截；隔离的已打包实机（`work/bugfix-probe/qs-diag-profile`，无效凭据）调用 `player.resolveUrl/stream(qs 在梅边)` 得到的是推广拦截文案，不是截图文案。
- **结论**：仓库没有真实服务端 `/app/getUrl (platform=qishui)` CENC 响应样本，也未用用户真实卡密（遵守不读取/不使用 `auth.bin` 的约束），无法离线确认是「CENC 元数据字段形状不匹配」「真实响应未带 CENC 字段（旧式 ekey/直链）」「样本格式超出 Rust 支持（ALAC/EC-3/无 moov 等）」还是「上游直链本身不可达」。**报错①未修复，不计作已解决。**

## 2. 未决项 / 风险

1. 报错①（汽水 qs《在梅边》）未修复；alpha.12 相对 alpha.11 **只有 Temari 修复 + 测试 + 版本号**，不含针对该报错的代码改动。
2. 报错②只验证了合成向量与离线解析/构造链路（含 NIST AES-CBC 已知向量、旧 WASM 负向基线、NC-179）；**未用有效卡密在线实测真实 `/app/key` 模板与分片解密**（无凭据可用）。
3. 现有 `kunyin://` 失败只回 415/404，渲染层只能给 `MEDIA_ERR_SRC_NOT_SUPPORTED` 的通用文案，具体 CENC 失败原因只写到主进程 console（`[audio] 汽水 CENC 流初始化或解密失败 <原因>` / `[audio] 未知或已失效的流 token`）。
4. 本地未安装 alpha.12（未触碰用户 `D:\kunyin\kunyin-desktop` 的已装 alpha.11 与正在运行的进程）；用户需自行用新安装包覆盖安装后复测。

### 下一步建议（供后续接手）
- (a) 用有效卡密在装有 alpha.12 的机器上复测 Apple《Intro》：若仍失败，看主进程 console 的 `[audio]`/apple 相关错误。
- (b) 复现《在梅边》时抓主进程 console：`[audio] 汽水 CENC 流初始化或解密失败 <error.message>`（协议层初始化/解密失败）或 `[audio] 未知或已失效的流 token`（注册表 LRU 挤出/被顶替）；据此再定位 `src/main/providers/qs/media.ts` `parseQishuiEncryption` 字段或 `crates/aurora-audio/src/cenc.rs` 的拒绝分支（如 `Unsupported("…")`）；可考虑让协议层失败原因经共享状态/IPC 回流到 `describeMediaError`（本次未改，避免半成品与扩大范围）。
- (c) 若 128k 档可播而 hires 不行 → 指向 hires 档封装（可能 ALAC/其它）不在 Rust 经典 CENC 支持范围；若各档均报同一 CENC 错误，再按具体 message 放宽解析器/字段容错。

## 3. 关键产物路径

| 产物 | 路径 | 说明 |
|---|---|---|
| 安装包（本轮） | `dist/kunyin-desktop-1.2.0-alpha.12-setup.exe` | 120,147,617 B；sha256 `fcd32f02276e83eb96606ca72bc683beefdbd574e1278a5f51f96f1d2b3740fa`；`latest.yml` 1.2.0-alpha.12（releaseDate `2026-12-20T08:46:50.003Z`）；blockmap 同名 `.blockmap` |
| 上一版安装包 | `dist/kunyin-desktop-1.2.0-alpha.11-setup.exe` | 120,146,298 B；sha256 `55c05403b594b6f43a8e046e42b088e8d93cab7c958b57515494b202332c0483`（用户已装版本） |
| 打包未压缩目录 | `dist/win-unpacked/` | `out/main/index.js` 与 asar 内主进程产物 sha256 前 16 位 `6ba58bb8e3b21dc4`，均含 `parseCompactAesTemplate`/`aes128cbc`/`createDecipheriv`；asar 内版本 `1.2.0-alpha.12` |
| 修复源码 | `src/main/audio/temari.ts` | 紧凑 AES-128-CBC 模板支持；live sha256 `a865bea0ded73afd6f627afa64489060731b5b41de7ca85251ee5c384bfc53ba` |
| 新增测试 | `scripts/temari-template-tests.mjs` | 7 用例；`npm run test:temari` |
| NC-179 | `work/nc-179/run.mjs`、`work/nc-179/{result.json,nc-179-negative.log,nc-179-restored.log,iso/}` | 负向 3 通过 4 失败退出 1；还原 7/0 退出 0；live 未变 |
| 门禁日志 | `work/bugfix-probe/verify-temari.log`（`verify-exit=0`）、`work/bugfix-probe/verify-temari-safety.log`（`safety-exit=0`，test:temari 7/0）、`work/bugfix-probe/build-win-temari.log`（`build-win-exit=0`） | |
| 探针/诊断产物 | `work/qs-diag/`（`seed-profile.mjs`、`eval-main.mjs`、`probe-resolve.js`、`probe-stream.js`、`probe-qs-geturl.cjs`、`read-ls-queue.mjs`）、`work/bugfix-probe/qs-diag-profile/`、`work/bugfix-probe/qs-diag-run-alpha12.log` | 仅占位无效凭据与隔离 profile；已结束全部探针进程 |
| 项目记档（已更新，未提交） | `MEMORY.md`（◆ R-01）、`CHANGELOG.md`（2026-12-20 · 1.2.0-alpha.12（紧急修复 R-01））、`DEVELOPMENT_HANDOFF.md`（2026-12-20 紧急修复 R-01）、`kunyin-neo-remediation-report-2026-10-25.md`（§4.56 + NC-179 表行） | 四份文档均 UTF-8 无 BOM、LF；`git diff --check` 退出 0 |

工作区改动清单（`git status --short`）：`M CHANGELOG.md`、`M DEVELOPMENT_HANDOFF.md`、`M MEMORY.md`、`M kunyin-neo-remediation-report-2026-10-25.md`、`M package-lock.json`、`M package.json`、`M src/main/audio/temari.ts`、`?? scripts/temari-template-tests.mjs`。

## 4. 最新测试 / 构建结果

| 门禁 | 命令 | 结果 |
|---|---|---|
| 单测（新增） | `npm run test:temari` | 7 通过，0 失败，退出 0 |
| 负向对照 | `node work/nc-179/run.mjs` | 负向退出 1（3 通过 4 失败，`negativeFailed=true`）；还原退出 0；`liveUnchanged=true` |
| 全量 verify | `npm run verify`（preflight + lint:gate + typecheck + test） | **退出 0**（日志 `work/bugfix-probe/verify-temari.log`，运行时 test:temari 为前 6 项 6/0） |
| safety 复跑（最终用例集） | `npm run test:safety` | **退出 0**（`work/bugfix-probe/verify-temari-safety.log`；末尾 M109 12/0、mini-player 7/0、Temari 7/0） |
| 下载解密失败边界复跑 | `node --experimental-strip-types scripts/download-decrypt-failure-tests.mjs` | 31 通过，0 失败，退出 0 |
| ESLint | `npx eslint --quiet src/main/audio/temari.ts scripts/temari-template-tests.mjs work/nc-179/run.mjs` | 退出 0 |
| TypeScript | `npx tsc --noEmit -p tsconfig.node.json --composite false` | 退出 0（修掉了 `readonly handle = 0` 被收窄为字面量 `0` 的 TS2322） |
| 原生 classic CENC 文件解密 | `node scripts/cenc-file-clear-native-tests.mjs` | 通过（`Native classic CENC file-clear tests passed for supplied and tenc-discovered KIDs.`） |
| 构建 | `npm run build:win -- --publish never`（含 `electron-vite build` + `electron-builder --win`） | **`build-win-exit=0`**，产出 alpha.12 安装包（见上） |
| 打包产物隔离实机冒烟 | `dist/win-unpacked/kunyin-desktop.exe --user-data-dir=work/bugfix-probe/qs-diag-profile --remote-debugging-port=9346` | 启动日志 `[appApi] 私有协议客户端：已启用原生加密信封`；CDP：`window.api.app.getVersion()` = `1.2.0-alpha.12`、`document.readyState="complete"`；`player.resolveUrl/stream`（qs 在梅边 128k+hires，无效凭据）返回推广拦截原因；结束后按命令行 `qs-diag-profile` 过滤结束探针进程，用户已装应用进程（PID 28724 及其子进程）未触碰 |

## 5. 双炉状态

见 `F:\_炉子状态\kunyin.done` 与本文件对应的会话收尾输出；`sz3.done` 是否齐备由收尾步骤判定。

（2026-12-26 后续补充：已应用户要求用当前工作区重建安装包 `dist/kunyin-desktop-1.2.0-alpha.13-setup.exe`，120,814,328 B，sha256 `9a048109e6dc5dccbe17341c3f4b59819176e14c52e300990ff10d31279bf1e8`，含 MR-01～MR-05 与 R-01/R-02；随包 `resources/assets/aurora-native.win32-x64-msvc.node` sha256 `bfe2331f373840aea71fad042476e6feb407f7f874a239955566eb5fbd437e00` 与源码构建产物完全一致，MR-03/04/05 全部原生导出在位。因此上方各节「未重建安装包」仅描述各批次完成当刻状态。）

2026-12-26 补充：MR-06 完成（`aurora-audio::stream_plan` + 18 N-API 导出，`protocol.ts` 纯计划走 Rust，test:stream-native 8/8 + NC-186 + verify 退出 0，严格口径 **22/36 ≈ 61%**，达成计划原定目标）。GitHub Release 安装包仍为 MR-05 时点构建。

## 2026-12-27 R-07 匿名 Cookie + MR-07（F3/F2 部分）与全量合流（1.2.0-alpha.14）


◆ R-07 匿名 Cookie + MR-07（F3/F2 部分）+ 版本 1.2.0-alpha.14（2026-12-27）
- 严格 Rust 覆盖率：22/36≈61% → 23/36≈64%（F3 ✔，F2 因 kunyinAccount/credentials 仍 TS 保持 ◐，不虚报）。
- R-07：crypto/netease.ts 支持匿名 Cookie（wy_anon.json、30 天 TTL、提前 24h 刷新、code!=200 作废重取一次、MUSIC_A/MUSIC_U 双键支持），未登录 eapiPost 自动回退；真实联网实测 code 200 返回 250 条「晴天」搜索结果；守卫 npm run test:wy-anon 4/4 挂入 test:safety。
- MR-07：aurora-core::updater（版本挑选/状态机/URL 白名单/公告解析弹窗策略）与 aurora-core::auth（checkAuth 分类脱敏文案/validateAndSave 规划/parseCdkQuery），mr07_bridge.rs 12 个 N-API，双桥 nativeUpdater*/nativeAppStatus*/nativeAuth* 包装，开关 KUNYIN_LEGACY_MR07_JS / KUNYIN_MR07_STRICT_NATIVE 互斥在 src/main/modules/mr07-dispatch.js。守卫 npm run test:mr07 8/8 + NC-187（work/nc-187，改坏 → 6/2 退出 1 → 还原 8/0，sha256 34852598…）挂入 test:safety。aurora-core test 128 passed。

- 版本升级为 `1.2.0-alpha.14`（包含此前未发布的 MR-06、Miuix 40×22 主题色开关铺开与 Codex 合流的 R-05/R-06/R-08），经全量 `npm run verify`（`work/verify-alpha14.log`）与 Rust 门禁后构建安装包、提交并推送到 `Combineqw/kunyin-neo`（推送由用户在终端执行或批准后执行；发布 Release `desktop-v1.2.0-alpha.14` 为预发布）。
