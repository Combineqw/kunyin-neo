import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileStyle, parse } from '@vue/compiler-sfc'

const { getAuroraSeason, getSeasonalAuroraThemeId, SEASONAL_AURORA_AUTO_ID } =
  await import('../src/renderer/src/theme/seasons.ts')

assert.equal(getAuroraSeason(new Date(2026, 2, 1)), 'spring')
assert.equal(getAuroraSeason(new Date(2026, 5, 1)), 'summer')
assert.equal(getAuroraSeason(new Date(2026, 8, 1)), 'autumn')
assert.equal(getAuroraSeason(new Date(2026, 11, 1)), 'winter')
assert.equal(getAuroraSeason(new Date(2026, 0, 1)), 'winter')
assert.equal(getSeasonalAuroraThemeId(new Date(2026, 6, 1)), 'aurora_summer')
assert.equal(SEASONAL_AURORA_AUTO_ID, 'aurora_seasonal_auto')

const themes = readFileSync(join(process.cwd(), 'src/renderer/src/theme/themes.ts'), 'utf8')
for (const id of ['aurora_spring', 'aurora_summer', 'aurora_autumn', 'aurora_winter']) {
  assert.match(themes, new RegExp(`id: '${id}'`))
}
assert.doesNotMatch(themes, /id: 'aurora_deep_sea'/)
assert.match(themes, /id: 'aurora_spring'[\s\S]*?name: '花朝春色'/)
assert.match(themes, /id: 'aurora_summer'[\s\S]*?name: '江南清夏'/)
assert.match(themes, /id: 'aurora_autumn'[\s\S]*?name: '枫红秋韵'/)
assert.match(
  themes,
  /id: 'aurora_polar_night'[\s\S]*?--color-app-background': 'rgb\(34, 39, 47\)'[\s\S]*?--color-content-background': 'rgb\(34, 39, 47\)'/
)
const css = readFileSync(join(process.cwd(), 'src/renderer/src/assets/base.css'), 'utf8')
assert.match(css, /--anim-dur-theme:\s*calc\(var\(--anim-dur-base\) \* 0\.8\)/)
const layout = readFileSync(join(process.cwd(), 'src/renderer/src/layouts/MainLayout.vue'), 'utf8')
assert.match(layout, /\.aurora-backdrop \{[^}]+transition: opacity var\(--anim-dur-theme\)/)
assert.doesNotMatch(css, /html\.theme-transition/)

const flow = readFileSync(
  join(process.cwd(), 'src/renderer/src/components/AuroraCurrents.vue'),
  'utf8'
)
assert.match(layout, /<AuroraCurrents /)
for (const view of ['mini-player/MiniPlayer.vue', 'desktop-lyrics/DesktopLyrics.vue']) {
  const source = readFileSync(join(process.cwd(), 'src/renderer/src', view), 'utf8')
  assert.match(source, /<AuroraCurrents\s+[^>]*\bfloating\b/)
}

const scopedStyle = parse(flow).descriptor.styles.find((style) => style.scoped)
assert.ok(scopedStyle)
const scopeId = 'data-v-aurora-test'
const compiled = compileStyle({
  source: scopedStyle.content,
  filename: 'AuroraCurrents.vue',
  id: scopeId,
  scoped: true
})
assert.deepEqual(compiled.errors, [])
for (const layer of ['track', 'current']) {
  for (const [state, rule] of [
    ['window-hidden', 'animation-play-state: paused'],
    ['static-aurora', 'animation: none']
  ]) {
    const selector = `html.${state} .seasonal-aurora-${layer}[${scopeId}]`
    const scopedRule = compiled.code.split('}').find((block) => block.includes(selector))
    assert.ok(scopedRule?.includes(rule), `${selector} must apply ${rule}`)
  }
}
console.log('M4 四季映射检查通过：四季边界与自动主题 ID 正确')
