import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const nativeDir = join(root, 'native')
const targetDir = resolve(nativeDir, process.env.CARGO_TARGET_DIR || 'target')
const build = spawnSync('cargo', ['build', '--release', '--locked', '--target-dir', targetDir], {
  cwd: nativeDir,
  stdio: 'inherit',
})
if (build.status !== 0) process.exit(build.status ?? 1)

const library = {
  win32: 'dsh_reasoning_leak_guard_native.dll',
  linux: 'libdsh_reasoning_leak_guard_native.so',
  darwin: 'libdsh_reasoning_leak_guard_native.dylib',
}[process.platform]
if (!library) throw new Error(`Unsupported native build platform: ${process.platform}`)

const destination = join(root, 'prebuilds', `${process.platform}-${process.arch}`)
mkdirSync(destination, { recursive: true })
copyFileSync(
  join(targetDir, 'release', library),
  join(destination, 'reasoning-guard.node'),
)
console.log(`Native scanner built for ${process.platform}-${process.arch}`)
