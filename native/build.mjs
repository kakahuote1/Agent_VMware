import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('vix-power requires Windows x64 and a native x64 MinGW-w64 GCC toolchain.')

const run = (exe, args, cwd, timeout = 5000) => spawnSync(exe, args, {
  cwd, timeout, shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024,
  env: { ...process.env, TMPDIR: cwd, TEMP: cwd, TMP: cwd, SOURCE_DATE_EPOCH: '0' }
})

function compiler(cwd) {
  for (const directory of (process.env.PATH ?? '').split(';')) {
    const folder = directory.replace(/^"|"$/g, '')
    if (!isAbsolute(folder) || !/^[a-z]:[\\/]/i.test(folder)) continue
    for (const name of ['x86_64-w64-mingw32-gcc.exe', 'gcc.exe']) {
      const exe = join(folder, name)
      if (!existsSync(exe)) continue
      const target = run(exe, ['-dumpmachine'], cwd)
      if (target.status === 0 && target.stdout.trim() === 'x86_64-w64-mingw32') return exe
    }
  }
  throw new Error('Install x64 MinGW-w64 GCC and add its bin directory to PATH.')
}

const tmp = join(root, 'tmp')
const dist = join(root, 'dist')
mkdirSync(tmp, { recursive: true })
mkdirSync(dist, { recursive: true })
const work = mkdtempSync(join(tmp, 'vix-build-'))
try {
  const output = join(work, 'vix-power.exe')
  const source = join(root, 'native', 'vix-power.c')
  const built = run(compiler(work), [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-municode', '-O2', '-s', '-static',
    '-Wl,--no-insert-timestamp', '-frandom-seed=agent-vmware-vix', '-fno-ident',
    '-ffile-prefix-map=' + root + '=.', '-o', output, source, '-lwintrust', '-lcrypt32'
  ], work, 30000)
  if (built.status !== 0) throw new Error(built.error?.message ?? built.stderr ?? 'GCC failed')
  const image = readFileSync(output)
  const pe = image.readUInt32LE(0x3c)
  if (image.readUInt32LE(pe) !== 0x4550 || image.readUInt16LE(pe + 4) !== 0x8664 || image.readUInt32LE(pe + 8))
    throw new Error('Expected a timestamp-free x64 Windows PE executable.')
  const check = run(output, ['--self-test'], work)
  if (check.status !== 0 || JSON.parse(check.stdout).tested !== 4097) throw new Error('VIX helper self-test failed.')
  renameSync(output, join(dist, 'vix-power.exe'))
  console.log('Built and checked dist/vix-power.exe')
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 2 })
}
