# 坤音 Neo 交接 · Electron 预览反馈与下一版开发

记录于 2026-11-30（Asia/Singapore）。适用于在另一条对话继续开发的同一台 Windows 工作站。

## 1. 接手后先做什么

用户最新反馈是「极夜瞎眼睛」「动画点一下顿一下」「三个主题长得太像了」，并希望参照 Material 3 的取色与色彩角色。这次交接记录反馈、复现入口和开发建议。下一轮优先交付能当面切换对照的 Electron 预览，先解决阅读和点击体验，再把通过验收的实现接入产品。

- 用 F 盘当前工作树继续开发。Electron + Vue 是交付宿主，Rust 负责渐进迁移可复用逻辑。2026-11-14 源码 ZIP 是旧 HEAD 的 Git 归档，缺少 M93–M105 的工作树增量。
- 沿用顶部搜索、纯图标主导航、跨页贴底播放器、原来的歌单和设置入口、歌词页左封面右歌词。主导航保持图标，保留无障碍名称、选中态和悬停提示。用户要求低适应成本，先保持按钮、焦点、筛选、滚动锚点与返回路径。
- 极光是视觉识别的一部分，适合集中在窗口边缘和沉浸区。文字旁用稳定阅读面，玻璃和悬浮只用在确有层次关系的位置。磁性用在吸附到已有锚点的连续动作，弹性用在实际输入反馈和一次柔和归位。
- 三条开发线继续有效。**UI** 优先做深色、主题差异、点击连续性，**Rust** 推进在线输出和检索索引，**功能** 推进 HTTP / LX 音源、上游特性及大曲库。三线发布范围仍以暂定 1.2.0 的计划和实际验收结果为准。[下一版三线计划](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/NEXT_RELEASE_PLAN.md>) · [仓库接手地图](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/CODEX_HANDOFF.md>) · [M105 历史记录](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/DEVELOPMENT_HANDOFF.md:17>)

## 2. 在本机复现与保留对照

### 用现有预览启动

PowerShell 中运行以下命令，或直接双击启动文件：

~~~powershell
$kunyinRepo = 'F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo'
$kunyinCodex = 'C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3'
$kunyinPreview = Join-Path $kunyinCodex 'outputs/kunyin-layout-preview'

Set-Location -LiteralPath $kunyinRepo
git status --short --branch
git rev-parse HEAD
git remote -v
git diff --check
Get-FileHash -Algorithm SHA256 -LiteralPath 'out/main/index.js','out/renderer/index.html'
& (Join-Path $kunyinPreview 'Open Preview.cmd')
~~~

- 启动后默认是极夜和「新版预览」。点比较按钮或按 **Ctrl+Shift+B**，可以在当前页面切换到「现版对照」。后者是同一次启动加载的 Electron 构建附带的样式，便于保留相同窗口、主题和内容。独立 HTML 概念稿属于更早一轮，当前预览以此 Electron 入口为准。[打开预览](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/Open Preview.cmd>)
- 预览通过现有项目的 Electron 和 **out/** 运行真实 Vue 页面，每次新建临时 userData/sessionData/music，不用现有安装的用户资料。提供离线的八首样例、歌单、双语歌词、封面与可播放的生成 WAV。网络请求在预览 session 被拦截，常用搜索和歌曲解析由样例 IPC 响应提供。适合量 UI，真实在线响应和设备出声另测。[启动器](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/launch.cjs>) · [样例数据](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/fixtures.cjs>)
- 重建之前留存现有截图、必要的构建产物和性能录制。启动器读取当前 out/，执行构建后，「现版对照」也会跟着改变。现场指纹为 out/main/index.js SHA-256 **CC9478F1A2747C7FA397B07F8790174183E608AAEAF105DD9297315FC8EDF143**，out/renderer/index.html SHA-256 **9DCD33FA7E543F82D326906A0915595C781338B1342E49CE7369C44090F8CB01**。两项用于辨认本机基线，完整构建归档还需包括各自的依赖资产。
- 若从别处移动了源码，先设 KUNYIN_PREVIEW_REPO。启动器还读取 KUNYIN_PREVIEW_THEME（实际 ID）和 KUNYIN_PREVIEW_MODE（baseline 或默认 refined）。PowerShell 环境变量会影响从同一 shell 发起的后续启动。

~~~powershell
$env:KUNYIN_PREVIEW_REPO = $kunyinRepo
$env:KUNYIN_PREVIEW_THEME = 'aurora_winter'
$env:KUNYIN_PREVIEW_MODE = 'baseline'
& (Join-Path $kunyinPreview 'Open Preview.cmd')
Remove-Item Env:KUNYIN_PREVIEW_THEME, Env:KUNYIN_PREVIEW_MODE
~~~

### 复现路径与证据

| 反馈 | 建议复现 | 证据边界 |
| --- | --- | --- |
| 极夜刺眼 | 极夜下对照有歌词和普通阅读页面。搜索「极光」得到八行，进入「极光散步」歌单，再到设置。固定显示器亮度、DPI 和接近的光场相位，比较左侧图标、普通文本、次要文本、暗底与焦点。打开底栏封面看歌词舞台，再回到浏览页。 | 刺眼为用户实测感受。截图附件展示的是三张浅色卡片。深色合成像素的对比、亮度分布和长期阅读体验仍需复验。 |
| 点击停顿 | 分组记录搜索和设置间切换、三个主题逐个点选与快速点选、播放暂停、封面开合和队列开合。另外记录只按下后移出、键盘激活、滚动后点列表。分别跑现版和新版，区分首击、热态与快速交替。 | 已确认串行切页、同步布局读取和主题落盘等待。尚未用用户相同动作采集 Chromium 帧轨迹，实际占比待量。 |
| 三主题太像 | 设置的「江南清夏」「枫红秋韵」「冬日极光」同时比较，再逐个进入搜索和歌单。固定曲目、窗口和数据，一次采集同位置截图。 | 用户截图显示三种梯度色相已经不同，卡片共同使用相似图形与共同底部信息区。运行时浏览页也有共用的光场几何。 |

[用户主题截图，已从临时目录留存](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/user-theme-feedback-2026-11-30.png>) · [设置现版](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/settings-warm-baseline.png>) · [设置预览](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/settings-warm-refined.png>) · [歌词现版](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/lyrics-baseline.png>) · [歌词预览](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/lyrics-refined.png>)

## 3. 主题与 Material 3

### 现在的两条颜色路径

| 层 | 已核对的实现 | 接手时的检查点 |
| --- | --- | --- |
| 产品主题 | ThemeDef → buildThemeColors → applyComfort → #theme-vars。applyTheme 解析系统深浅色、季节或自定义定义，再应用 data-theme 和原生 motion profile。亮度档位对现有语义变量做处理。 | 尊重系统、季节、自定义导入及旧设置。弄清组件用的语义变量，再替换实际背景与内容配对。[主题定义](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/themes.ts>) · [主题应用](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/apply.ts:87>) · [亮度档](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/comfort.ts:136>) |
| Electron 预览 | tone-entry.ts 读取 --color-primary，以 HCT seed 和当前深浅色构造 Material Color Utilities 的 SchemeTonalSpot，contrastLevel 为 0。脚本写入根级 --preview-*。CSS 覆盖产品颜色和材质。预览缓存键目前是 seed + dark，未直接纳入亮度档。surfaceContainerLow、primaryContainer 和 onPrimaryContainer 已算出，当前预览 CSS 没有消费。 | 直接放入已计算的颜色还不能构成完整的 M3 对比关系，要让应用布局真正消费角色对。预览注入可用来测差异，正式产品改 renderer 源码。[预览取色](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/tone-entry.ts:47>) · [预览变量与材质](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/preview.css:2>) |
| 歌词舞台 | 预览用 64×64 canvas 采样与项目的 Celebi、Score、HCT 封面提色，提取失败用当前主题 seed。预览把封面色用于舞台和光场，浏览页保持所选主题。生产源码目前有 coverPalette.ts，但本次按源码搜索没发现生产消费方。 | 封面色限制在歌词环境光与局部高亮。以曲目或封面标识丢弃迟到结果，处理封面加载、缺失、地址更新和跨源 canvas。避免画布采样抢占点击首帧。[项目封面取色](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/coverPalette.ts:97>) · [预览舞台应用](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/tone-entry.ts:68>) · [舞台样式](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/lyrics.css:20>) |

### 极夜先改阅读面

产品「极夜」ID 是 **aurora_polar_night**。定义里的主面 token 是 **#22272F**，当前生产 MainLayout 以 72% 混合暗色主面、55% 混合侧栏。预览则改为 Material 3 surface 的 35% 和 25%，让移动的径向极光更多透过整个阅读区。主题定义曾记录历史刺眼问题及旧版本的数值。当前用户反馈按当前构建和预览重新复现。[极夜定义及旧记录](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/themes.ts:124>) · [生产极夜主题](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/themes.ts:397>) · [生产主面合成](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/layouts/MainLayout.vue:185>) · [预览极光合成](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/preview.css:30>)

本机依赖算出的示例用极夜 seed **#7ABED6**、Tonal Spot、深色和 contrastLevel 0。surface #0F1416 配 onSurface #DEE3E6 是 **14.34:1**，同一 surface 配 onSurfaceVariant #BFC8CC 是 **10.91:1**。surfaceContainerHigh #252B2D 对两种文字分别是 **11.10:1** 和 **8.45:1**。这些是裸色对比，界面上还有混合、透明度和层叠。试算中 contrastLevel −0.5 时，surfaceContainerHighest 与次要文字可降到 **4.03:1**，因此全局降低 contrastLevel 可能牺牲正文可读性。

下一步按颜色角色落到具体区域：

1. 深色的窗口底、正文阅读面、侧栏／播放器和队列菜单分别绑定稳定的 surface／surface container 层。先用近不透明的低彩度阅读面验证耐读程度，将主题光留在边缘、间隙和歌词的暗区。用实色和细微明度差标出层级，避免高亮边框和白雾铺在每个块上。
2. 标题和正文选择适合该 surface 的 on-surface 色，时间、来源和辅助信息选择较低强调的 on-surface-variant。导航选中、播放和焦点用匹配的 primary 或 primary-container／on-primary-container。检查被选中行、禁用、悬停、播放中、输入框和弹窗。首先做少量配对，避免新增一套同义变量。
3. 固定文字颜色和取色角色后，再调极光主峰位置、亮度、面积和尾部。普通文字检查实际合成至少 **4.5:1**，适用的控件边界与焦点提示检查与相邻面的 **3:1**。切换不同亮度档，采集光场亮段和暗段，做长列表和设置的现场阅读对比。项目已有 12.5:1 暗底对比上限及 #121212 暗底下限检查，属于产品已有规则。核对新角色消费是否覆盖到测试，亮度数值通过后仍要人工确认舒适度。[Material 3 色彩角色](https://m3.material.io/styles/color/the-color-system) · [Material Color Utilities](https://github.com/material-foundation/material-color-utilities) · [WCAG 文字对比](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) · [WCAG 非文字对比](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html)

### 三个浅色主题先做出不同的光形和材质

| 主题 | 现有定义 | 可试的识别变化 |
| --- | --- | --- |
| 江南清夏 / aurora_summer | #52A4B0 主色，青绿与竹意 | 冷青底、偏上窄而散开的青绿光带，选中色靠近深青。歌名区的背景接近中性。 |
| 枫红秋韵 / aurora_autumn | #C24C39 主色，暖红与橘红 | 米暖阅读面、左下或侧边集中暖光，缩小高饱和红色区域，选中与播放操作延续深赭。 |
| 冬日极光 / aurora_winter | #A0CEEB 主色，冰蓝与雪 | 偏灰蓝的阅读面，上角偏斜的清冷光弧，留较多中性空白；选中色保持可读的深雪青蓝。 |

「可试的识别变化」一列是下一轮待验证的设计提案。现有 ThemePicker 共用线性渐变角度、遮罩、极小状态条和由当前外壳主题提供的卡片正文背景。可用各主题自己的稳定 surface、字色、选中标记，加上折算成小尺寸的静态光场来绘制卡片。卡片与实际界面复用一份描述，可先只给这三个内置主题加光场位置、形状和强度的元数据，普通与自定义主题仍使用通用回退。保持卡片尺寸、位置、键盘访问以及高对比环境里的可辨识状态。对照时截取同一设置区和同一搜索／歌单内容，并把色相之外可辨认的差异列出来。[三主题定义](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/theme/themes.ts:473>) · [主题卡片模板](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/views/settings/components/ThemePicker.vue:182>) · [预览卡片背景](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/preview.css:348>)

## 4. 动画停顿的排查顺序

按不同动作录制。一次点击可以同时碰到 Vue 过渡、按压类变化、主题 IPC 和绘制，因此先用独立开关或局部改动做一次只变一个因素的对照。

| 路径 | 确认的源码行为 | 建议先对照的改动 |
| --- | --- | --- |
| 主导航切页 | Vue Transition 采用 out-in 并依 fullPath 取 key。进入页会等待退出过渡，默认基础时长约 350 ms，且点击另触发整页的 route-wipe。上一轮预览调淡 wipe 并缩小滑动距离，原过渡次序还在。窄窗口已有单独规则。 | 保留页面缓存、选择指示和回退。先移除整页 wipe，对比尽快提交新页、可选短入场。核对 query 变化、懒加载、返回、快速连点，内容未准备时用现有加载反馈。[布局模板](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/layouts/MainLayout.vue:19>) · [路由过渡](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/layouts/MainLayout.vue:225>) · [预览过渡](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/preview.css:124>) |
| 普通按钮按压 | usePressFeedback 全局监听 .pressable。结束时先改 class，再同步读 offsetWidth 重启动画。捕获阶段可能早于业务 click，具备强制布局条件。已有弹性曲线对快速连按会从固定的压缩值重新起跳。 | 先量 pointerdown→第一帧。普通点击用就地的短 press/release，去掉重启动画需同步读布局的写法。动画允许从当前视觉位置反向，保持命中区与焦点不移动。取消拖拽、失焦和减少动效重复验证。[按压实现](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/composables/usePressFeedback.ts:23>) · [按压关键帧](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/assets/base.css:526>) |
| 切换主题 | ThemePicker 调 store.update。renderer 等 settings.set，主进程做同步设置写入和广播。来源窗口可能依次收广播和 IPC 返回，重复进入外观应用。applyTheme 启动 280 ms 主题过渡并请求 motion profile，base.css 在较大区域上插值多种样式。setThemeVars 对相同值已有幂等保护。 | 测按下、选中提示、首帧配色、IPC 确认四个时间点，统计 applyTheme 次数和落盘时延。先做相同外观的去重及短反馈。若视觉先应用，需保证最新选择优先、失败回滚、重启持久化、多个窗口和系统模式一致。切换时可仅过渡光场的 opacity，稳定阅读色直接提交。[主题选择](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/views/settings/components/ThemePicker.vue:79>) · [设置 store](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/stores/settings.ts:62>) · [设置 IPC](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/main/ipc/handlers/settings.ts:33>) · [持久化](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/main/store/settings.ts:243>) · [颜色过渡](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/assets/base.css:368>) |
| 浮层和搜索结果 | 全局弹窗观察器会扫描新增 DOM 并读 offsetWidth。搜索前 12 行存在逐项延时，和每行入场时长叠加，默认约 680 ms 到最后一行入场结束。 | 分别验证点开队列、设置下拉、搜索结果就绪，区分数据迟到与人为动画节奏。优先测试取消结果逐行等待、限制观察范围或在弹层自身管理入场。[弹窗动画](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/composables/usePopupAnimation.ts:21>) · [搜索结果动效](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/views/SearchView.vue:194>) |
| 极光和歌词背景 | 主壳背景、装饰光带、歌词 AMLL 网格有不同绘制路径。预览在窄窗可能因选择器优先级重启主极光漂移，歌词隐藏层的 CSS 可见性不等于网格停止执行。封面提取有同步采样与量化，需在切歌轨迹中独立看待。 | 录制光场开关前后帧开销。后台、失焦、隐藏、0 FPS、减少动效分别检查实际调度是否停住。用静态色场覆盖 GPU 回退。优先测 transform 与 opacity 的窄范围变化；用轨迹确认绘制成本。[窗口活动](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/App.vue:46>) · [歌词背景挂载](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/views/PlayerView.vue:422>) · [网格背景](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/components/AmllBackground.vue:68>) · [预览窄窗相关规则](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-layout-preview/preview.css:67>) |

### 录制与验收方法

1. 固定同机、Electron 版本、GPU 和刷新率、窗口大小／DPI、同一歌和歌单。预览 A/B 用同一构建。生产候选比 M105 时记下对应包或构建指纹。测量时 DevTools 用独立窗口，以免改变应用视口。已有 Playwright 打开方式可用于录制版本的独立 profile。
2. Chrome DevTools Performance 开启 Screenshots 和 Frames，录制窗含输入前后各一段稳定时间。用 Interaction、Main、Frames 对齐 pointerdown/click、更新和第一帧；展开样式重算、Layout、Paint、Raster 和合成查看因果。把是否等待到业务完成、是否出现 >50 ms 主线程长任务和是否掉帧分别记录。[Chrome Performance 参考](https://developer.chrome.com/docs/devtools/performance/reference/)
3. 每组分别记录热／冷、第一次和快速连点。对候选版做可复现的至少 30 次比较，记录首个可见反馈、最终内容稳定、帧时 p50/p95/最大值、长帧数和失败数。每次只改一个开关时保留对应轨迹。建议目标是点击后 **1–2 帧内**有清晰反馈，普通 press 路径无强制同步布局，滚动按实际刷新预算判断（60 Hz 约 16.7 ms／帧，120 Hz 约 8.3 ms／帧）。这些是后续目标。当前只核对了代码路径和旧预览流程。
4. 先修按压和路由的节奏，按轨迹判断是否需要改主题落盘、搜索动画或背景渲染。签名交互优先挑「底栏封面 → 歌词页 → 回到底栏」，沿既有锚点保持图像连续，近目标时一次轻弹。连续开合从当前呈现状态重定向，Escape 归位并恢复焦点，直接进入歌词或封面缺失走简短直接过渡。上一轮未实现这条跨页共享元素。
5. 同时验键盘、IME、窗口 828 × 540 和常规尺寸，100%/125%/150%/200% 缩放，系统减少动效和减少透明度、应用动效关闭与背景帧率、F11 和多显示器。确认主题不会在下一首歌变色，歌词仍能在缺图或取色失败时播放和滚动；大列表测试保留原筛选和滚动位置。

按 skill 分工，Metro 保证图标导航与内容层级，Fluent 负责常驻阅读面和临时浮层，Material 1 负责封面对象的连续性，Material 3 负责色彩角色与成对取色，ColorOS 17 提供贴近动作的局部形变和凝光。放大、弹性、模糊或发光只跟自身动作与状态走，全屏极光以低频方式承载品牌。[fluid-desktop-design](<C:/Users/Administrator/.codex/skills/fluid-desktop-design/SKILL.md>) · [交互与预览参考](<C:/Users/Administrator/.codex/skills/fluid-desktop-design/references/interaction-and-preview.md>) · [ColorOS 17](https://www.coloros.com/version/coloros17/) · [Fluent 材质](https://fluent2.microsoft.design/material) · [Material 1 动画编排](https://m1.material.io/motion/choreography.html)

## 5. 建议实施顺序与本机命令

| 阶段 | 交付物 | 完成条件 |
| --- | --- | --- |
| 复现 | 有截图和轨迹的旧预览 | 同机 A/B 能定位点击等待，保留当前深浅主题和用户主题卡参考。 |
| 主题与反馈预览 | 实际 Electron 内极夜、新卡片方案和点击对照 | 保留现有布局，按第 3 节测对比并做人工阅读。卡片方案和实际运行效果吻合。快点、返回、取消不跳变，报告首帧和长帧样本。 |
| 合入正式界面 | 收敛到正常 Vue、主题和动效入口 | 测经过生产 Vue/preload/main 的常用操作、既有主题存档和系统设置，留正常和减少动效真窗对照。 |
| 发布前 | Windows 打包版和回归记录 | 对同机 M105 验证播放、曲库、主题、键盘、窗口与性能。旧包可独立对照，真声、安装升级、回退逐项留证。 |

从仓库运行 npm 命令。若默认 PATH 找不到 Rust，先使用用户目录的工具链。已在本机确认 Node **22.23.2**、npm **10.9.8**、已安装 Electron **39.8.10**、Rust/Cargo **1.98.1**。

~~~powershell
Set-Location -LiteralPath $kunyinRepo
& 'C:/Users/Administrator/.cargo/bin/cargo.exe' -V
npm run dev
~~~

~~~powershell
Set-Location -LiteralPath $kunyinRepo
npm run test:theme
npm run test:m3
npm run test:m34
npm run test:m51-transparency
npm run test:animation
npm run test:window-size

# 变更完成后逐项检查退出码。构建会更新预览依赖的 out。
npm run verify
npm run build:win -- --publish never
~~~

如果后续只改 tone-entry.ts，需用项目里的 esbuild 重打预览 tone.js，启动器加载的是 .js。建议将输出先落到暂存位置复查，源码中的两条 import 目前指向本机 F 盘：

~~~powershell
Set-Location -LiteralPath $kunyinRepo
$kunyinTone = Join-Path $kunyinPreview 'tone-entry.ts'
$kunyinToneBuild = Join-Path $env:TEMP 'kunyin-preview-tone-check.js'
& './node_modules/.bin/esbuild.cmd' $kunyinTone --bundle --platform=browser --format=iife --minify "--outfile=$kunyinToneBuild"
~~~

交接当次复跑了以下两支 Electron 脚本，暗／亮启动、离线流程、切换按钮与快捷键、搜索、歌单、WAV 播放暂停以及 828 × 540 检查通过。用 node 执行即可；脚本依赖 Codex 工作目录的 work/ui-deps/node_modules/playwright 和上述 Electron。原预览验证还核对过双语歌词、封面跟色和小窗队列。测试体感与速度时需另加轨迹。[流程脚本](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/work/layout-preview-flow-qa.cjs>) · [最小窗口脚本](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/work/layout-preview-minimum-qa.cjs>)

~~~powershell
Set-Location -LiteralPath $kunyinCodex
node work/layout-preview-flow-qa.cjs
node work/layout-preview-minimum-qa.cjs
~~~

主题对比、M3 基础、主题接线、透明度和动效约束测试本次通过。对比脚本覆盖生产色表及部分角色，M3 基础脚本对封面取色部分主要检查源码标识，不能据此推断生产已消费封面色。暗色舒适度、实际合成像素、录制帧时和 1.2.0 打包版均待下一轮验证。[对比测试](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/scripts/theme-contrast-tests.ts:91>) · [M3 检查](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/scripts/m3-foundation-tests.mjs:21>) · [动效约束](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/scripts/animation-constraint-tests.mjs>)

## 6. 版本、Rust 与功能上下文

- **工作树**　master 的现场 HEAD 为 c42ffa62343b3426e47957e9c54e33eb1995a962，git remote -v 为空。写交接前有 65 条已修改、38 条未跟踪 Git 状态记录，未跟踪目录计数可能折叠。许多 M93–M105 实现还在其中，处理基线时保留这些文件和现有测试。out/、node_modules/、仓库 work/ 属于 Git 忽略范围。11 月 14 日归档由 Git archive 生成，只含该 HEAD 的 720 个跟踪文件。[旧归档收据](<F:/Dev/KunyinNeo/deliverables/source/kunyin-neo-src-2026-11-14-handoff.receipt.txt>)
- **M105 产品包**　版本 1.1.0，Windows x64 包 95,366,950 字节，SHA-256 为 **59c73b1c36ab8b8be442a923a7ced29c0d985d0c160087dcc47128785e2b8427**，Authenticode 为 NotSigned。M105 曾跑通过完整 verify、Windows 构建与部分打包版回归。安装过程、真实在线出声和本轮 UI 用户反馈另验。[M105 安装包](<C:/Users/Administrator/Documents/Codex/2026-11-14/bug-rust-ui-electron-3/outputs/kunyin-neo-electron-2026-11-30-m105-preview-setup.exe>) · [M105 验证日志](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/work/m105-verify-retry.log>) · [打包日志](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/work/m105-build-win-final.log>)
- **Rust 迁移**　保留 Electron renderer、preload 和主进程职责。现有 Rust 迁移包括 JOOX、HTTP JSON codec、LX QuickJS、Range 校验与现有音频实验。下一批优先用可控明文 MP3/FLAC Range 样本接入 Electron 正式播放会话及真实设备，保留现有兼容路径，验证切歌取消、定位、音质、设备切换、磁盘和内存边界。曲库先用 SQLite 一致性副本复现 v9 缺 genre/bpm 而 Rust 提前建索引的问题，修迁移顺序后对账，增量期间保留单一正式写入口。aurora-app 是纯 Rust Win32/GDI 验证壳，src-tauri 是另一条实验路线，现阶段由 Electron 承担发布。[Rust 后续计划](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/NEXT_RELEASE_PLAN.md>) · [Electron 数据库](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/main/store/db.ts:86>) · [Rust schema](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/crates/aurora-library/src/lib.rs:604>)
- **音源功能**　用户明确同时要自有 HTTP 和 LX .js。Electron 已有设置管理、HTTPS 链接、本地 JSON/JS 与 HTTP 接口入口、解析桥接。HTTP 覆盖六源，LX 覆盖四源子集，LX 不继承应用代理。下一轮分别覆盖导入、启用、恢复、解析、取流、下载和设备实听。解析成功只证明拿到了结构化结果，还要测后续链路。大曲库按现有分页查询接界面可视区，保留曲目身份、选择、完整队列和滚动锚点。[音源契约](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/CUSTOM_SOURCES.md>) · [设置页面](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/renderer/src/views/settings/SettingSources.vue>) · [生产解析](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/src/main/providers/getUrl.ts>)
- **上游同步**　最后使用的基线是此前核实的 ikunshare/kunyin-desktop v1.1.0，完整提交 fedb737e666d75b90394908f3394726c3ed3f984。11 月 30 日历史记录显示公开入口返回 404。下一轮从本地缓存逐功能核对，公开入口恢复后再复查最新提交。M105 已覆盖列表插入偏好、主题下拉、卡密与 QQ 扫码账户交互、M4A 保留容器、TTML 逐字歌词部分流程，以及 AV3A 探测后回落。完整 AV3A 解码与下混、Apple Music 音源、ALAC 转 FLAC、QQ 本机快捷登录与真实服务联调仍列作后续。[上游缓存 Git](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/work/upstream-fedb-public-git>) · [上游参考文件](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/work/upstream-fedb-reference>) · [M105 对照](<F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/DEVELOPMENT_HANDOFF.md:17>)

## 7. 可直接发给新对话的开场

> 继续开发坤音 Neo。打开 F:/Dev/KunyinNeo/workspace/kunyin/kunyin-neo/UI_HANDOFF_2026-11-30.md，从 F 盘当前工作树与现有 Electron A/B 预览继续。先复现极夜阅读刺眼、点击停顿、江南清夏／枫红秋韵／冬日极光太像。应用 fluid-desktop-design，借鉴 Material 3 的成对取色，把极光保留在浏览边缘和歌词舞台。保持顶部搜索、纯图标主导航、贴底播放器及歌词页布局，先交付能原位切换的预览和点击性能证据。之后继续 Rust 渐进迁移和 HTTP / LX 两类音源与上游功能开发。以交接里记录的实测和待验证项为起点。
