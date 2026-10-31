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
const outputDir = path.join(root, 'dist')
const cargoToml = fs.readFileSync(manifest, 'utf8')
const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1]
const packageVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version

if (process.platform !== 'win32') {
  throw new Error('Rust NSIS packaging is supported only on Windows.')
}
if (!cargoVersion || cargoVersion !== packageVersion) {
  throw new Error(`Version mismatch: package.json=${packageVersion ?? 'missing'}, Cargo.toml=${cargoVersion ?? 'missing'}`)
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
const makensis = findMakensis()
if (!makensis) throw new Error('makensis.exe not found. Install NSIS or set MAKENSIS to makensis.exe.')

fs.mkdirSync(outputDir, { recursive: true })
run(cargo, ['build', '--locked', '--manifest-path', manifest, '--release'], root)

const appExe = path.join(appDir, 'target', 'release', 'aurora-app.exe')
if (!fs.existsSync(appExe)) throw new Error(`Rust release executable not found: ${appExe}`)
const versionCheck = spawnSync(appExe, ['--version'], { encoding: 'utf8', windowsHide: true })
if (versionCheck.error || versionCheck.status !== 0 || !versionCheck.stdout.includes(`v${cargoVersion}`)) {
  throw new Error(`Rust executable version check failed: ${versionCheck.stderr || versionCheck.stdout}`)
}
run(appExe, ['--self-check'], root)

run(makensis, [`/DPRODUCT_VERSION=${cargoVersion}`, path.basename(nsi)], installerDir)

const installer = path.join(outputDir, `kunyin-rust-${cargoVersion}-setup.exe`)
if (!fs.existsSync(installer)) throw new Error(`NSIS output not found: ${installer}`)
const size = fs.statSync(installer).size
if (size === 0) throw new Error(`NSIS output is empty: ${installer}`)
const digest = crypto.createHash('sha256').update(fs.readFileSync(installer)).digest('hex')
process.stdout.write(`Rust installer: ${installer}\nSize: ${size} bytes\nSHA-256: ${digest}\n`)
