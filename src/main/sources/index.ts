import { net } from 'electron'
import { appDataPath } from '../core/paths'
import { nativeLxSourceInspect, nativeLxSourceResolve } from '../native/bridge-runtime.js'
import { CustomSourceService } from './service'

export const customSources = new CustomSourceService({
  filePath: () => appDataPath('music-sources.json'),
  fetch: (address, init) => net.fetch(address, init),
  inspect: nativeLxSourceInspect,
  resolveScript: nativeLxSourceResolve
})
