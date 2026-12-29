import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const exe = join(root, 'dist', 'vix-power.exe')
function invoke(args, expected) {
  const result = spawnSync(exe, args, { windowsHide: true, shell: false, encoding: 'utf8',
    timeout: 7000, maxBuffer: 8192 })
  assert.ifError(result.error)
  assert.equal(result.status, expected)
  assert.equal(result.stderr, '')
  if (expected !== 0) assert.equal(result.stdout, '')
  else return JSON.parse(result.stdout)
}

function fixture(t) {
  const temp = resolve(root, 'tmp')
  mkdirSync(temp, { recursive: true })
  const dir = mkdtempSync(join(temp, 'vix-fixture-'))
  t.after(() => {
    assert.equal(dirname(dir), temp)
    rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
  })
  const cli = join(dir, 'vmcli.exe')
  writeFileSync(cli, 'unsigned test data')
  return { cli, dir }
}

test('VIX x64 PE is timestamp-free and needs only system runtime imports', () => {
  const image = readFileSync(exe)
  const pe = image.readUInt32LE(0x3c)
  assert.equal(image.readUInt32LE(pe), 0x4550)
  assert.equal(image.readUInt16LE(pe + 4), 0x8664)
  assert.equal(image.readUInt32LE(pe + 8), 0)
  const optional = pe + 24
  assert.equal(image.readUInt16LE(optional), 0x20b)
  const sections = optional + image.readUInt16LE(pe + 20)
  function fileOffset(rva) {
    for (let i = 0; i < image.readUInt16LE(pe + 6); i++) {
      const section = sections + i * 40
      const delta = rva - image.readUInt32LE(section + 12)
      if (delta >= 0 && delta < image.readUInt32LE(section + 16)) return image.readUInt32LE(section + 20) + delta
    }
    assert.fail('Missing PE section for import')
  }
  const imports = []
  const table = fileOffset(image.readUInt32LE(optional + 120))
  for (let offset = table; image.readUInt32LE(offset + 12); offset += 20) {
    const start = fileOffset(image.readUInt32LE(offset + 12))
    const name = image.toString('ascii', start, image.indexOf(0, start)).toLowerCase()
    assert.match(name, /^(kernel32|crypt32|wintrust|msvcrt|ucrtbase|api-ms-win-crt-[a-z0-9-]+)\.dll$/)
    imports.push(name)
  }
  assert.ok(imports.includes('wintrust.dll') && imports.includes('crypt32.dll'))
  const procedures = new Set(image.toString('latin1').match(/Vix(?:Host|Job|VM)?_[a-zA-Z_]+/g))
  assert.deepEqual(procedures, new Set(['VixHost_Connect', 'VixHost_OpenVM', 'VixJob_Wait', 'Vix_GetProperties',
    'Vix_FreeBuffer', 'Vix_ReleaseHandle', 'VixHost_Disconnect']))
})

test('VIX flags distinguish 520 paused from 8 running and reject ambiguous combinations', () => {
  assert.deepEqual(invoke(['--self-test'], 0), { tested: 4097 })
})

test('VIX rejects missing, extra, nonlocal and noncanonical inputs before any VIX call', t => {
  const { cli } = fixture(t)
  for (const args of [
    [], ['--self-test', 'extra'], ['--query-local', cli], ['--verify-library'], ['--verify-library', cli, 'extra'],
    ['--query-local', cli, 'relative.vmx'], ['--query-local', cli, 'relative.vmx', 'extra'],
    ['--query-local', cli, cli], ['--query-local', cli, '\\\\server\\share\\test.vmx'],
    ['--query-local', cli, cli + ':stream.vmx'], ['--query-local', cli, cli + '\\..\\test.vmx'],
    ['--verify-library', 'vmcli.exe'], ['--verify-library', exe],
    ['--verify-library', '\\\\?\\C:\\vmcli.exe'], ['--verify-library', '\\\\server\\share\\vmcli.exe'],
    ['--power-on', cli], ['--query-local', cli, 'invalid\n.vmx']
  ]) invoke(args, 2)
})

test('VIX offline trust check rejects unsigned data, other publishers and redirected directories', t => {
  const { cli, dir } = fixture(t)
  invoke(['--verify-library', cli], 5)
  copyFileSync(join(process.env.SystemRoot, 'System32', 'whoami.exe'), cli)
  invoke(['--verify-library', cli], 5)
  const other = fixture(t)
  const redirected = join(other.dir, 'junction')
  symlinkSync(dir, redirected, 'junction')
  invoke(['--verify-library', join(redirected, 'vmcli.exe')], 2)
})
