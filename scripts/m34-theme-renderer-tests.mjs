import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(
  new URL('../src/renderer/src/components/AmllBackground.vue', import.meta.url),
  'utf8'
)

assert.match(
  source,
  /theme\s*\.\s*motionProfile\(/,
  'renderer must request the Rust motion profile'
)
assert.match(
  source,
  /if \(!profile\?\.enabled\) \{\s*stopMesh\(\)/,
  'missing and disabled native profiles must use the static cover background'
)
assert.match(source, /onGpuStatus/, 'renderer must subscribe to GPU health changes')
assert.match(source, /gpuStatus\?\.\(\)/, 'renderer must read initial GPU health when available')
assert.match(
  source,
  /!settingsStore\.settings\.behavior\.showAnimation \|\|\s*reducedMotion \|\|\s*requestedFps === 0 \|\|\s*gpuHealthy === 'degraded' \|\|\s*gpuHealthy === 'failed'/,
  'explicit static preferences and GPU failure must take effect before the native request'
)
assert.match(source, /renderer\?\.pause\(\)/, 'static preferences must stop WebGL scheduling')
assert.match(
  source,
  /v-show="showMesh"/,
  'the paused canvas must reveal the static cover background'
)
assert.match(source, /setFPS\(profile\.targetFps\)/, 'native target FPS must control renderer FPS')
assert.match(
  source,
  /detectDisplayRefreshHz/,
  'renderer must provide a finite display refresh hint'
)
assert.match(source, /displayRefreshHz/, 'display refresh hint must reach the native profile')
assert.match(source, /MutationObserver/, 'theme changes must refresh the motion profile')
assert.match(source, /prefers-reduced-motion/, 'reduced-motion changes must refresh the profile')
assert.doesNotMatch(
  source,
  /r\.setFPS\(30\)/,
  'renderer must not use a fixed FPS before the profile resolves'
)
assert.doesNotMatch(
  source,
  /FALLBACK_FPS/,
  'compatibility layer must not define a fixed FPS fallback'
)

const mesh = readFileSync(
  new URL('../src/renderer/src/bg-render/mesh-renderer/index.ts', import.meta.url),
  'utf8'
)
assert.match(
  mesh,
  /private requestTick\(\) \{\s*if \(this\._disposed \|\| this\.paused\) return/,
  'a resize or late texture must not schedule WebGL work while paused'
)

console.log('M34 theme renderer wiring tests passed')
