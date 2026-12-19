import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { MAX_TTML_BYTES, ttmlToElrc } from '../src/main/lyric/ttmlElrc.ts'

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../../lyric/ttmlElrc') return nextResolve(specifier + '.ts', context)
    return nextResolve(specifier, context)
  }
})
const { buildLyrics } = await import('../src/main/modules/download/lyric.ts')
hook.deregister()

const ttml = String.raw`
  <tt xmlns="http://www.w3.org/ns/ttml" xmlns:m="http://www.w3.org/ns/ttml#metadata">
    <head><metadata><p begin="8s">hidden</p></metadata></head>
    <body><div>
      <p begin="00:01.125" end="3s">
        <span begin="1125ms" end="1.5s">Hello</span>
        <span begin="1.5s" dur="250ms">beau</span><span begin="1.75s" end="2s">ti</span><span begin="2s" end="2.5s">ful</span>
        <span m:role="x-bg"><span begin="2.5s">ignored</span></span>
        <span begin="2.5s" end="3s">&amp; &#x1F3B5;</span>
      </p>
      <p begin="3s">
        <span begin="3s" end="3.5s">你</span> <span begin="3.5s" end="4s">好</span>
        <span begin="4s" end="4.5s">か</span> <span begin="4.5s" end="5s">な</span>
      </p>
      <p begin="6s"><span>line <span>only</span></span><br/>tail</p>
      <div m:role="x-translation"><p begin="7s">filtered</p></div>
    </div></body>
  </tt>
`

test('retains word gaps, joined syllables and Unicode, while stripping annotations', () => {
  assert.equal(
    ttmlToElrc(ttml),
    [
      '[00:01.125]<00:01.125>Hello <00:01.500>beau<00:01.750>ti<00:02.000>ful <00:02.500>& 🎵<00:03.000>',
      '[00:03.000]<00:03.000>你<00:03.500>好<00:04.000>か<00:04.500>な<00:05.000>',
      '[00:06.000]line only tail'
    ].join('\n')
  )
})

test('download settings select word timing and align translated lyrics', () => {
  const data = {
    ttml,
    lrc: '[00:01.125]Fallback',
    char: 'old char',
    roma: '[00:03.000]ni hao',
    trans: '[00:01.125]你好\n[00:08.000]extra',
    chroma: '',
    phonetic: ''
  }
  const rendered = buildLyrics(data, true, true, true)
  assert.match(rendered, /<00:01.125>Hello/)
  assert.match(rendered, /\[00:01.125\]你好/)
  assert.match(rendered, /\[00:03.000\]ni hao/)
  assert.doesNotMatch(rendered, /extra|old char|awlrc/)
  const lineOnly = buildLyrics(data, false, false, false)
  assert.match(lineOnly, /\[00:01.125\]Hello beautiful & 🎵/)
  assert.doesNotMatch(lineOnly, /<00:/)
  assert.equal(buildLyrics({ ...data, ttml: '<invalid' }, false, false, false), data.lrc)
})

test('rejects malformed XML, DTDs and overlong input', () => {
  assert.equal(ttmlToElrc('<tt><body><p begin="1s">&#x110000;</p></body></tt>'), '')
  assert.equal(ttmlToElrc('<!DOCTYPE tt SYSTEM "https://invalid.example/x"><tt/>'), '')
  assert.equal(ttmlToElrc('x'.repeat(MAX_TTML_BYTES + 1)), '')
})
