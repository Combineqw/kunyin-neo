import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const appDir = path.join(root, 'crates', 'aurora-app')
const installerDir = path.join(appDir, 'installer')
const manifest = path.join(appDir, 'Cargo.toml')
const nsi = path.join(installerDir, 'kunyin-rust-setup.nsi')
const outputDir = path.join(root, 'dist', 'rust-native')
const targetDir = path.join(appDir, 'target')
const target = 'x86_64-pc-windows-msvc'
const appExe = path.join(targetDir, target, 'release', 'aurora-app.exe')
const buildOnly = process.argv.includes('--build-only')
const cargoToml = fs.readFileSync(manifest, 'utf8')
const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1]

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('The native desktop preview requires Windows x64.')
}
if (!cargoVersion) {
  throw new Error('Version missing from aurora-app/Cargo.toml.')
}

function commandWorks(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true })
  return result.error == null && result.status === 0
}

function findCargo() {
  const candidates = [
    process.env.CARGO,
    'cargo.exe',
    path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe'),
  ].filter(Boolean)
  return candidates.find(candidate => commandWorks(candidate, ['--version']))
}

function findMakensis() {
  const localAppData = process.env.LOCALAPPDATA
  const candidates = [
    process.env.MAKENSIS,
    'makensis.exe',
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'NSIS', 'makensis.exe'),
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'NSIS', 'makensis.exe'),
  ].filter(Boolean)

  if (localAppData) {
    const cache = path.join(localAppData, 'electron-builder', 'Cache')
    if (fs.existsSync(cache)) {
      for (const cacheEntry of fs.readdirSync(cache, { withFileTypes: true })) {
        if (!cacheEntry.isDirectory() || !cacheEntry.name.toLowerCase().startsWith('nsis')) continue
        const nsisCache = path.join(cache, cacheEntry.name)
        candidates.push(path.join(nsisCache, 'makensis.exe'))
        for (const versionEntry of fs.readdirSync(nsisCache, { withFileTypes: true })) {
          if (versionEntry.isDirectory()) candidates.push(path.join(nsisCache, versionEntry.name, 'makensis.exe'))
        }
      }
    }
  }
  return candidates.find(candidate => commandWorks(candidate, ['/VERSION']))
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${path.basename(command)} exited with ${result.status ?? 'no status'}`)
}

const cargo = findCargo()
if (!cargo) throw new Error('cargo.exe not found. Install Rust or set CARGO to cargo.exe.')
const makensis = buildOnly ? undefined : findMakensis()
if (!buildOnly && !makensis) {
  throw new Error('makensis.exe not found. Install NSIS or set MAKENSIS to makensis.exe.')
}

run(cargo, ['build', '--locked', '--manifest-path', manifest, '--target-dir', targetDir, '--target', target, '--release'], root)

if (!fs.existsSync(appExe)) throw new Error(`Rust release executable not found: ${appExe}`)
const versionCheck = spawnSync(appExe, ['--version'], { encoding: 'utf8', windowsHide: true })
if (versionCheck.error || versionCheck.status !== 0 || !versionCheck.stdout.includes(`v${cargoVersion}`)) {
  throw new Error(`Rust executable version check failed: ${versionCheck.stderr || versionCheck.stdout}`)
}
run(appExe, ['--self-check'], root)
process.stdout.write(`Rust desktop executable: ${appExe}\n`)
if (buildOnly) process.exit(0)

fs.mkdirSync(outputDir, { recursive: true })
const installer = path.join(outputDir, `kunyin-rust-${cargoVersion}-setup.exe`)
run(makensis, [
  `/DPRODUCT_VERSION=${cargoVersion}`,
  `/DAPP_EXE=${appExe}`,
  `/DOUTPUT_EXE=${installer}`,
  path.basename(nsi)
], installerDir)

if (!fs.existsSync(installer)) throw new Error(`NSIS output not found: ${installer}`)
const size = fs.statSync(installer).size
if (size === 0) throw new Error(`NSIS output is empty: ${installer}`)
const digest = crypto.createHash('sha256').update(fs.readFileSync(installer)).digest('hex')
process.stdout.write(`Rust installer: ${installer}\nSize: ${size} bytes\nSHA-256: ${digest}\n`)
