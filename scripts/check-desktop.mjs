// Use the installed DSH code without starting the desktop UI or opening a profile.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const install = process.argv[2] || process.env.DSH_INSTALL_DIR
if (!install) throw new Error('请指定 DeepSeek Harness 安装目录，或设置 DSH_INSTALL_DIR。')
const electron = join(install, 'DeepSeek Harness.exe')
const runtime = existsSync(electron) ? electron : process.execPath
const bundle = resolve(process.argv[3] || join(here, '..'))

for (const name of ['verify-dsh.cjs', 'verify-api.cjs']) {
  const result = spawnSync(runtime, [join(here, name), bundle, resolve(install)], {
    windowsHide: true, stdio: 'inherit', timeout: 30000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
