import { access } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return { url: 'mock:electron-playlist', shortCircuit: true }
  if (specifier === '@common') {
    return { url: new URL('../src/common/index.ts', import.meta.url).href, shortCircuit: true }
  }
  if (specifier.startsWith('@common/')) {
    return {
      url: new URL(`../src/common/${specifier.slice('@common/'.length)}`, import.meta.url).href,
      shortCircuit: true
    }
  }
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (!specifier.startsWith('.') || !context.parentURL) throw error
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
  if (url === 'mock:electron-playlist') {
    return {
      format: 'module',
      shortCircuit: true,
      source: `export const app = { getPath: () => process.env.KUNYIN_TEST_USER_DATA }`
    }
  }
  return nextLoad(url, context)
}
