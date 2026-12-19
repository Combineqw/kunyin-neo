# 自定义音源使用说明（Electron 优先）

当前主入口是 **Electron → 设置 → 音源**，提供 HTTP JSON 音源和 LX `.js` 音源兼容子集。Electron 插件商店里的「自定义源」是插件仓库，歌单/LX 试听列表导入则是曲目数据导入，不能用这两个入口添加音源脚本。`aurora-app` 的原生管理窗口仅作为已保留的实验入口，尚未完成真实窗口验收，本阶段不继续扩大 Rust UI。

## 添加与切换

1. 打开 Electron 版，在「设置」中选择「音源」。
2. 在「添加音源」选择一种方式。
   - **HTTPS 链接**接受直接返回 LX 脚本或 HTTP 音源 JSON 配置的 HTTPS 下载地址。链接可以没有文件后缀，也可以带查询参数。选择「从 HTTPS 地址导入」，应用按实际 UTF-8 正文识别文件，要求链接直接返回 HTTP 200。
   - **本地文件**通过「选择音源文件」导入 UTF-8 编码的 `.json` 或 `.js`，单文件上限为 1 MiB。
   - **HTTP 服务**接受自建 HTTPS 解析接口。填写名称和接收 POST JSON 的地址，选择「添加 HTTP 音源」。手动添加的配置包含 `kg/kw/qq/wy/qqc/joox`，服务端需实现所需平台。可以用表单中的「HTTPS 链接导入」把已填地址转到链接导入。
3. 新增音源默认停用。在列表先「启用」，再「设为当前」；页面会显示当前音源。启用项目与选为当前是两个动作。
4. 切换在**下次解析播放地址**时生效，正在播放的歌曲继续播放。若要立即使用新音源，重新选择需要播放的歌曲。

「停用」当前音源会恢复内建音源；「移除」从应用配置中删除它，原始导入文件保留。「恢复内建音源」清除当前自定义选择，保留已导入项目。应用最多保存 32 个音源；相同 ID 的 JSON 或完全相同的 LX 脚本会被拒绝重复导入，更新请先移除旧版再导入。

列表会显示「LX 脚本」或「HTTP 服务」类型。若把脚本下载链接添加为 HTTP 服务，播放时应用会向它 POST 解析参数，而下载端点通常只处理 GET，因此可能返回 404。请核对类型与添加入口，通过 HTTPS 地址重新导入脚本后，再按需移除误建的 HTTP 项；不要把脚本地址改写成带 `.js` 的不存在路径。界面对明显脚本下载路径会提前拒绝误存，并提供转到链接导入的入口；路径提示只是防误填，不替代正文校验。

远程内容为 LX 时，开头需有包含 `@name` 的元信息块，再经真实受限 QuickJS 初始化与能力握手；JSON 则走严格 schema 校验，不会把坏 JSON 当成脚本执行。HTML、未知正文、非法 UTF-8、超限或初始化失败均拒绝导入，原列表及已保存文件保持不变。本地文件选择仍限定 `.js/.json`，远程链接内容识别不会改变本地文件类型规则。

自定义音源接管现有搜索结果的**播放地址解析**，不会新增搜索平台或自动提供歌曲内容。HTTP 支持 Electron 六源，LX 子集支持 `kg/kw/qq/wy` 四源；配置声明还须与服务实际能力一致。当前选中的音源不支持某个平台、请求失败或返回非法数据时会明确报错，不会悄悄用内建音源替代；可手动恢复内建后重试。播放与下载共用解析入口，下载仍受既有格式、加密与请求头链约束。

## HTTP JSON 格式

可从 `examples/custom-sources/http-source.json` 开始修改。模板中的 `example.invalid` 是特意使用的占位域名，**必须替换为你自建且可访问的 HTTPS 解析接口**；模板本身不提供可用解析服务。

```json
{
  "schemaVersion": 1,
  "id": "my-private-resolver",
  "name": "我的自建音源",
  "version": "1.0.0",
  "endpoint": "https://example.invalid/replace-with-your-resolver",
  "sources": ["kg", "kw", "qq", "wy"]
}
```

只接受以上六个字段，`schemaVersion` 必须为 `1`。`id` 为 1–80 位字母、数字、横线或下划线；名称不能为空且最多 80 字，版本不能为空且最多 80 字符。Electron 的 `sources` 可从 `kg/kw/qq/wy/qqc/joox` 中选择实际支持的平台，至少一个且不能重复；JSON 配置中不要使用 LX 的 `tx`。模板保留四源示例，需要六源时自行扩充。

播放时向 `endpoint` 发出 `POST`，请求头为 `Content-Type: application/json`、`Accept: application/json`，请求体只有：

```json
{
  "platform": "kuwo",
  "musicId": "123456",
  "quality": "320k"
}
```

| 配置/应用平台 | 请求的 `platform` | `musicId` |
| --- | --- | --- |
| `kg` | `kugou` | 当前曲目的 hash（小写） |
| `kw` | `kuwo` | 曲目 ID |
| `qq` | `qq` | QQ 曲目 mid |
| `wy` | `wyy` | 曲目 ID |
| `qqc` | `qq` | 曲目 ID |
| `joox` | `joox` | mid，缺失时使用曲目 ID |

`quality` 来自当前曲目的请求档位，例如 `128k`、`320k`、`flac`、`hires`；服务端必须根据实际能力返回结果或失败。它不是承诺所有曲目均有对应音质。请求**不包含内建音源的 `authst` 卡密**，也不会读取它后传给自定义接口。

接口应返回 HTTP 200 和 UTF-8 JSON，沿用已有解析响应格式：

```json
{
  "code": 200,
  "url": "https://example.invalid/replace-with-your-audio.flac"
}
```

该 URL 同样只是格式占位，实际必须返回可读取、受播放器支持的音频。HTTP JSON 解析结果接受不含内嵌账号密码的 HTTP(S) 音频 URL，建议使用 HTTPS；LX 子集返回值要求 HTTPS。随后仍进入既有播放/下载链。带 `isEncrypt`/`ekey` 等加密标记或无法解码的内容不能当作普通可播放流；不得用返回一个 URL 的测试替代实际解码与输出验收。

解析接口只允许 HTTPS，禁止 URL 内嵌账号密码或片段，不跟随重定向；单次请求总超时为 12 秒，解析响应上限为 1 MiB。这里的限制指音源文件、解析 JSON 和脚本请求，音频数据另受既有播放器缓存与下载限制约束。

## LX `.js` 兼容范围

可导入已有 LX 脚本，但目前只支持以下子集，**不保证任意 LX 脚本都可运行**：

| 能力 | 当前边界 |
| --- | --- |
| 元信息 | 文件开头的块注释，至少有 `@name`；支持读取 `@version/@description/@author` |
| 初始化 | `lx.on(lx.EVENT_NAMES.request, handler)` 与 `lx.send(lx.EVENT_NAMES.inited, { sources })`；需声明 music 平台、`musicUrl` 动作及有效 `qualitys` |
| 播放解析 | 调用已注册处理器的 `musicUrl`；处理器返回 HTTPS 音频地址字符串，可使用 Promise/async |
| 平台/音质映射 | 应用 `qq` 对应 LX `tx`；应用 `hires`/`hi-res` 对应 LX `flac24bit`；支持 `128k/320k/flac/flac24bit`，其他特殊档位可能被拒绝 |
| 网络 | `lx.request(url, options, callback)`；HTTPS、无重定向，支持常见方法、普通头部、body/form/普通字段 formData；回调为 `(error, response, body)` |
| 字节与哈希 | 常用 Buffer/from/concat/alloc、UTF-8/hex/base64 等转换，`lx.utils.buffer`、MD5 与 SHA-256；不是完整 Node Buffer API |
| 尚未实现 | AES/RSA、随机字节、zlib、定时器、模块加载/Node API、歌词/封面动作、自动更新提示等完整 LX 接口 |

Electron 会保留真实 `MusicItem` 字段，并补入 `source/name/singer/albumName/songmid/strMediaMid/interval`、`types` 与 `_qualitys`；音质表包含原结果可用的档位、文件大小、hash、bitrate 和 mediaInfo，`hires` 对应 `flac24bit`。酷狗每档 hash 不再因只传摘要而丢失。原搜索结果没有的字段仍不会虚构；依赖额外平台元数据或未实现工具函数的脚本可能不能工作。

导入检查会在受限 QuickJS 中执行脚本初始化及能力握手，**这不是仅扫描注释**；检查期间禁止联网。只有能离线注册处理器并发送 `inited` 的脚本才能导入。网络只应放在播放请求处理器内；依赖联网初始化的脚本会被拒绝。

当前 QuickJS 每次检查/解析使用新运行时，限制内存 32 MiB、栈 256 KiB；初始化预算 750 ms、解析预算 12 秒、最多 4096 个 Promise jobs。一次解析最多 8 次 HTTPS 请求，每次不超过 5 秒且受剩余总预算限制；请求体、响应与 Buffer 均有大小限制，响应上限 1 MiB。没有开放文件系统、进程或原生模块访问。运行时位于应用进程内，这些限制不等同于独立操作系统进程沙箱，仍只启用你信任的脚本。

Electron 经 N-API `AsyncTask` 在后台运行共享 `aurora-source` 引擎，避免直接占用主线程；定向 smoke 中等待期间观察到 48 次 heartbeat，这只证明该样例的异步边界。**LX 的网络请求由 Rust `ureq` 发出，不继承 Electron 应用代理设置**；需代理才能访问的脚本可能失败。HTTP JSON 请求与 LX 脚本请求是两条不同网络路径，不能由其中一条成功推导另一条代理已生效。

`examples/custom-sources/lx-source-template.js` 是可离线初始化的模板：声明四平台，在 `musicUrl` 时通过 `lx.request` 向用户自建 HTTPS 接口 POST JSON。必须先替换 `ENDPOINT`；未替换时它会明确报错。模板把 `flac24bit` 转回自建接口使用的 `hires`，并把 `tx` 映射为 `qq`，不包含真实第三方解析地址。

## 常见错误与恢复

| 提示/现象 | 处理方式 |
| --- | --- |
| JSON 无效、字段不支持 | 核对六字段、`schemaVersion: 1`、UTF-8 编码和平台缩写 |
| 音源 ID 已存在 | 确认旧版后先移除再导入；不要直接编辑持久化文件绕过校验 |
| HTTPS 链接没有 `.js/.json` 后缀 | 在「HTTPS 链接」粘贴原地址，选择「从 HTTPS 地址导入」 |
| HTTP 服务播放时 404，地址实际用于下载脚本 | 在「HTTPS 链接」导入脚本，确认列表显示「LX 脚本」。随后可移除误建的 HTTP 音源 |
| HTTPS 下载返回 404 | 地址或下载路径不存在；核对原始直链，404 不等同于重定向 |
| HTTP 301/302/307/308 | 应用不跟随重定向，需使用直接返回 HTTP 200 的下载/解析地址 |
| HTTP 401/403 | 检查链接有效期或服务访问权限；不要在反馈中公开完整带凭据地址 |
| HTTPS 直链下载失败、返回网页或内容格式错误 | 使用实际返回脚本/JSON 的地址；排除登录页、HTML、超时、超限、无效 UTF-8 和证书问题 |
| 导入检查不允许联网 | 把脚本联网操作放进请求处理器；依赖在线初始化的脚本不在当前子集范围 |
| LX API 不支持/音质不支持 | 对照上表修改自己的脚本，或使用兼容脚本/HTTP 接口；不要把导入成功当成全功能兼容 |
| 解析超时、返回非 200 或无 URL | 检查自建服务、平台/ID/音质及响应结构；可恢复内建后重试 |
| 音源设置损坏 | 先备份 Electron `userData/data/music-sources.json` 再修复；应用不会静默清空它 |

Electron 音源配置与脚本保存在 `userData/data/music-sources.json`（通常为 `%APPDATA%\kunyin-desktop\data\music-sources.json`，以实际 Electron userData 路径为准）。文件可能包含接口地址及用户写入脚本的内容；不要公开分享带私钥或令牌的文件。内建卡密不经此配置传给自定义音源。写入采用临时文件与 rename，失败保留旧状态；缓存按歌曲真实身份和音源配置代次隔离，切源前的迟到结果不会作为新源地址返回；即使命中已有自定义或内建缓存，返回前也会核对当前音源代次，切换期间的旧地址会被拒绝。

Rust 实验入口仍使用 `%LOCALAPPDATA%\KunyinNeo\sources.json`，与 Electron 存储独立；未提供两者自动迁移，不要直接混用文件。

## 如何理解验证结果

M100 将 HTTP 请求和响应解析迁入 Rust 共享核心，覆盖请求字段、URL 校验、缓存时效和加密元数据，定向回归为 26/26。M102 使用同一个「添加音源」区域呈现三种添加方式。

M98已以受控响应验证无后缀LX/JSON导入、入口提示与失败不改状态，并检查生产IPC/真实原生模块的Electron窗口。对实际地址的隔离检查只做下载及初始化，未执行resolve/播放；导入成功仍不等于该音源全部音质可用或已经输出音频。M98未签名预览包已构建并核对，打包版导入和生产preload API设置后的关闭重启持久化已检查；曾观察到UI启用/设当前成功，后续自动化定位有超时，不表示所有打包界面流程稳定通过。未运行安装向导、未改实际用户资料，包哈希和详细记录见报告§4.47。

模板是协议起点，不是可直接播放的音源。程序 fixture 可以证明导入、握手、映射、HTTP 回调与错误分支在受控条件下工作；它不能证明你的接口在线、第三方脚本全部兼容、真实设备出声或主观听音已经验收。实际使用应依次检查导入、启用、解析、获取音频、设备输出；当前发布/验收记录只应写明实际做过的步骤。
