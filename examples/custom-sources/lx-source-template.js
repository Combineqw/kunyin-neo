/**
 * @name 自建 HTTPS 音源模板（请替换 ENDPOINT）
 * @version 1.0.0
 * @description 可离线初始化的 LX musicUrl 模板；不提供解析服务或真实第三方音源。
 * @author KUNYIN Neo template
 */
/* global lx */

// 必须替换为你自建的 HTTPS JSON 解析接口。example.invalid 是占位域名。
const ENDPOINT = 'https://example.invalid/replace-with-your-resolver'
const PLATFORM = { kg: 'kugou', kw: 'kuwo', tx: 'qq', wy: 'wyy' }
const QUALITIES = ['128k', '320k', 'flac', 'flac24bit']

// 初始化阶段只注册能力，不联网；请求仅在用户播放时发起。
lx.on(lx.EVENT_NAMES.request, ({ source, action, info }) => {
  if (action !== 'musicUrl') throw new Error('模板只支持 musicUrl')
  if (!PLATFORM[source]) throw new Error('模板不支持此平台')
  if (!info || !info.musicInfo || !QUALITIES.includes(info.type)) {
    throw new Error('歌曲信息或请求音质不受支持')
  }
  if (ENDPOINT.includes('example.invalid')) {
    throw new Error('请先把模板 ENDPOINT 替换为你自建的 HTTPS 解析接口')
  }

  const music = info.musicInfo
  const identity = source === 'kg'
    ? music.hash || music.musicId || music.songmid || music.id
    : music.musicId || music.songmid || music.id
  if (identity === undefined || identity === null || String(identity).trim() === '') {
    throw new Error('搜索结果没有可用曲目 ID/hash')
  }
  const body = {
    platform: PLATFORM[source],
    musicId: String(identity),
    // 原生壳将 hires 转为 LX flac24bit；这里转回自建 HTTP 接口使用的名称。
    quality: info.type === 'flac24bit' ? 'hires' : info.type
  }

  return new Promise((resolve, reject) => {
    lx.request(ENDPOINT, {
      method: 'POST',
      timeout: 5000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    }, (error, response, responseBody) => {
      if (error) return reject(error)
      if (!response || response.statusCode !== 200) {
        return reject(new Error('自建解析接口未返回 HTTP 200'))
      }
      let result = responseBody
      if (typeof result === 'string') {
        try {
          result = JSON.parse(result)
        } catch {
          return reject(new Error('自建解析接口返回的不是 JSON'))
        }
      }
      if (!result || result.code !== 200 || typeof result.url !== 'string') {
        return reject(new Error('自建解析接口需返回 { code: 200, url: "HTTPS 音频地址" }'))
      }
      if (!result.url.startsWith('https://')) {
        return reject(new Error('模板只接受 HTTPS 音频地址'))
      }
      if (result.isEncrypt === true || (result.ekey && result.ekey !== 'null')) {
        return reject(new Error('模板需要普通音频地址，不支持加密流'))
      }
      resolve(result.url)
    })
  })
})

lx.send(lx.EVENT_NAMES.inited, {
  sources: {
    kg: { type: 'music', actions: ['musicUrl'], qualitys: QUALITIES },
    kw: { type: 'music', actions: ['musicUrl'], qualitys: QUALITIES },
    tx: { type: 'music', actions: ['musicUrl'], qualitys: QUALITIES },
    wy: { type: 'music', actions: ['musicUrl'], qualitys: QUALITIES }
  }
})
