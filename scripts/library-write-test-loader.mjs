// Loader for the MR-03 library-write reconciliation harness.
// Runs the real store modules (library.ts / playlog.ts / db.ts / library-live.ts)
// against an isolated Electron mock and an in-process better-sqlite3 database.
import { access } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join, resolve as resolvePath } from 'node:path'

const repoRequire = createRequire(join(resolvePath(fileURLToPath(new URL('..', import.meta.url))), 'package.json'))
const root = process.env.LIBRARY_WRITE_FIXTURE_ROOT
  ? resolvePath(process.env.LIBRARY_WRITE_FIXTURE_ROOT)
  : resolvePath(fileURLToPath(new URL('..', import.meta.url)))

const dataUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`

const STUBS = {
  './settings': dataUrl(
    'export function getSettings() { return { list: { addToPlaylistPosition: globalThis.__lwPosition ?? "bottom" } } }'
  ),
  './daily-recommendation': dataUrl(
    'export function invalidateDailyRecommendations() { globalThis.__lwDailyInvalidations = (globalThis.__lwDailyInvalidations ?? 0) + 1 }'
  ),
  './library-index': dataUrl(
    'export function scheduleLibraryIndex(revision) { (globalThis.__lwIndexSchedule ??= []).push(revision) } export async function readIndexedLibraryPage() { return null }'
  ),
  '../native/bridge': dataUrl(
    `export function getNativeLiveLibrary() { return globalThis.__lwNativeBridge?.live ?? null }
     export function getNativeLibraryIndex() { return globalThis.__lwNativeBridge?.index ?? null }
     export function getNativePlayHistory() { return globalThis.__lwNativeBridge?.history ?? null }`
  )
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return { url: 'mock:electron-library-write', shortCircuit: true }
  if (specifier === '@common') {
    return { url: pathToFileURL(join(root, 'src/common/index.ts')).href, shortCircuit: true }
  }
  if (specifier.startsWith('@common/')) {
    return {
      url: pathToFileURL(join(root, 'src/common', specifier.slice('@common/'.length))).href,
      shortCircuit: true
    }
  }
  if (specifier === 'better-sqlite3') {
    return { url: pathToFileURL(repoRequire.resolve(specifier)).href, shortCircuit: true }
  }
  // The real runtime loads the repo .node; fixture roots only override store code.
  if (process.env.LIBRARY_WRITE_FIXTURE_ROOT && specifier.includes('native/bridge-runtime')) {
    return {
      url: pathToFileURL(
        join(resolvePath(fileURLToPath(new URL('..', import.meta.url))), 'src/main/native/bridge-runtime.js')
      ).href,
      shortCircuit: true
    }
  }
  if (Object.hasOwn(STUBS, specifier)) {
    if (specifier === '../native/bridge' && process.env.KUNYIN_LW_BRIDGE_STUB !== '1') {
      // Fall through to the real bridge module.
    } else {
      return { url: STUBS[specifier], shortCircuit: true }
    }
  }
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (!specifier.startsWith('.') || !context.parentURL?.startsWith('file:')) throw error
    for (const suffix of ['.ts', '/index.ts']) {
      const candidate = new URL(`${specifier}${suffix}`, context.parentURL)
      try {
        await access(fileURLToPath(candidate))
        return { url: candidate.href, shortCircuit: true }
      } catch {
        // Try the next TypeScript entry point.
      }
    }
    throw error
  }
}

export async function load(url, context, nextLoad) {
  if (url === 'mock:electron-library-write') {
    return {
      format: 'module',
      shortCircuit: true,
      source: `export const app = { getPath: () => process.env.KUNYIN_TEST_USER_DATA }
               export default { app }`
    }
  }
  return nextLoad(url, context)
}
