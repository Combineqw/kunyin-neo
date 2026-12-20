/**
 * Electron 主进程入口。
 * 按严格时序完成特权协议注册、数据目录初始化、IPC/常驻模块装配与主窗口创建；业务实现保留在对应分域模块。
 */
import { app, BrowserWindow, dialog } from 'electron'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { createMainWindow, showMainWindow } from './windows/main'
import { registerIpc } from './ipc'
import { registerModules } from './modules'
import { registerAudioScheme, installAudioProtocol } from './audio/protocol'
import { checkOnStartup } from './auth/manager'
import { initCredentials } from './auth/credentials'
import { initAppApiClient } from './net/appApi'
import { applyProxy } from './net/proxy'
import { initAppDataDir } from './core/paths'
import { appEvent } from './core/events'
import { installGpuMonitor } from './core/gpu'

/**
 * 无效证书放行是既有的线上行为，不能直接去掉：部分音源/接口域名的证书链残缺，一旦按
 * Chromium 默认拒绝，这些来源的播放与登录会整体不可用。
 *
 * 代价是中间人可以用任意自签证书冒充这些站点，所以这里做两件事兜底：每次命中都写
 * 诊断日志（hostname + error，方便事后判断是不是被劫持），并留 KUNYIN_STRICT_TLS=1
 * 让排查/加固时可以整体退回 Chromium 的严格校验。
 */
const STRICT_TLS = process.env.KUNYIN_STRICT_TLS === '1'

function diagnosticLogPath(fileName: string): string {
  return join(app.getPath('userData'), fileName)
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    // 不是合法 URL 时原样记下来，至少能看出是哪个来源
    return url
  }
}

function recordCertificateError(hostname: string, error: string): void {
  const payload = JSON.stringify({
    timestamp: new Date().toISOString(),
    event: 'certificate-error',
    hostname,
    error,
    strict: STRICT_TLS
  })
  try {
    appendFileSync(diagnosticLogPath('certificate-diagnostics.log'), `${payload}\n`, 'utf8')
  } catch (writeError) {
    console.error('[main] failed to write certificate diagnostic log', writeError)
  }
  console.error('[main] certificate-error', hostname, error)
}

// Chromium 启动参数必须在 app ready 前设置，否则不会生效
if (!STRICT_TLS) app.commandLine.appendSwitch('ignore-certificate-errors')

// 保持 Chromium 硬件合成默认值。GPU 能力和进程崩溃由 gpu monitor 观察，
// 渲染层根据状态进入静态材质模式；全局 disable-gpu 会让所有动画永久走 CPU。
installGpuMonitor()

// 对 Chromium 页面与 Electron net 请求统一处理无效证书：默认放行但留痕，严格模式拒绝
app.on('certificate-error', (event, _webContents, url, error, _certificate, callback) => {
  event.preventDefault()
  const hostname = hostnameOf(url)
  recordCertificateError(hostname, error)
  callback(!STRICT_TLS)
})

// 自定义音频协议 kunyin:// 必须在 app ready 前注册为特权 scheme
registerAudioScheme()

// 单实例锁：第二个实例启动时聚焦已有窗口
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      showMainWindow()
    }
  })

  const ready = app.whenReady().then(() => {
    // 须在任何数据文件读写前（applyProxy 读 settings、preload 同步读 settings.json）：
    // 建 userData/data/ 并把散落在根目录的旧数据一次性迁入，与 Chromium 数据分离
    initAppDataDir()

    // Windows 任务栏/通知归属
    electronApp.setAppUserModelId('com.ikunshare.sound')

    // 私有协议客户端：加载原生加密信封模块（/app/* 握手/封包）；之后 applyProxy/checkOnStartup 才走它
    initAppApiClient()

    // 开发期 F12 开关 DevTools、生产禁用刷新快捷键
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    installAudioProtocol()
    void applyProxy()
    registerIpc()
    // 平台登录凭据载入并注入各 provider（须在 registerIpc 后、创建窗口前）
    initCredentials()
    registerModules()
    createMainWindow()
    appEvent.emit('app-inited')

    // 本地有卡密则静默校验一次（不阻塞启动）
    void checkOnStartup()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
      else showMainWindow()
    })
  })

  // 启动期致命错误（缺原生模块、userData 不可写等）不能只在终端留一条 unhandled
  // rejection——用户看到的会是「双击没反应」。弹窗说明原因后退出。
  ready.catch((e: unknown) => {
    const detail = e instanceof Error ? (e.stack ?? e.message) : String(e)
    dialog.showErrorBox('坤音neo 启动失败', detail)
    app.exit(1)
  })

  // 非 macOS：所有窗口关闭即退出
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
