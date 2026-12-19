import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const [sourceArgument, outputArgument] = process.argv.slice(2)
if (!sourceArgument || !outputArgument) {
  throw new Error(
    'Usage: node scripts/extract-qishui-wasm.mjs <upstream-main-bundle> <output-wasm>'
  )
}

const sourcePath = resolve(sourceArgument)
const outputPath = resolve(outputArgument)
const source = readFileSync(sourcePath, 'utf8')
const match = /const\s+QISHUI_WASM_BASE64\s*=\s*\[([\s\S]*?)\]\s*\.join\(["']{2}\)/.exec(source)
if (!match) throw new Error(`QISHUI_WASM_BASE64 was not found in ${sourcePath}`)

const fragments = [...match[1].matchAll(/"((?:\\.|[^"\\])*)"/g)].map((entry) =>
  JSON.parse(`"${entry[1]}"`)
)
if (!fragments.length) throw new Error('QISHUI_WASM_BASE64 contains no string fragments')

const bytes = Buffer.from(fragments.join(''), 'base64')
if (bytes.length < 8 || bytes.subarray(0, 4).toString('hex') !== '0061736d') {
  throw new Error('Extracted content does not have the WebAssembly magic header')
}
if (!WebAssembly.validate(bytes)) throw new Error('Extracted WebAssembly module is invalid')

mkdirSync(dirname(outputPath), { recursive: true })
writeFileSync(outputPath, bytes)
const digest = createHash('sha256').update(bytes).digest('hex')
console.log(`Wrote ${bytes.length} bytes to ${outputPath}`)
console.log(`SHA-256 ${digest}`)
