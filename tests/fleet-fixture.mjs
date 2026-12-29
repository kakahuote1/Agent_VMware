import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fleet } from '../dist/workstation/fleet.js'
import { Fault } from '../dist/common.js'

delete process.env.AGENT_VMWARE_REST_URL
delete process.env.AGENT_VMWARE_REST_AUTH
export const fault = code => e => e.code === code
export const args = { newId: 'lab', guestOS: 'other6xlinux-64', cpus: 2, memoryMB: 2048, diskGB: 8 }

// Only the bounded sparse header and descriptor are read. Never allocate a guest-sized file.
export function disk(file, gb, changes = {}) {
  const bytes = Buffer.alloc(4096)
  const sectors = gb * 2 ** 21
  bytes.write('KDMV')
  bytes.writeBigUInt64LE(BigInt(sectors), 12)
  bytes.writeBigUInt64LE(1n, 28)
  bytes.writeBigUInt64LE(7n, 36)
  bytes.write(['# Disk DescriptorFile', 'version=1', 'CID=435612fe', 'parentCID=' + (changes.parent ?? 'ffffffff'),
    'createType="monolithicSparse"', 'RW ' + sectors + ' SPARSE "' + (changes.name ?? basename(file)) + '"',
    changes.extra ?? '', 'ddb.adapterType = "lsilogic"', ''].join('\n'), 512)
  writeFileSync(file, bytes)
}

export function fixture(t) {
  const tmp = resolve('tmp')
  mkdirSync(tmp, { recursive: true })
  const root = mkdtempSync(join(tmp, 'fleet 测试-'))
  t.after(() => {
    assert.equal(dirname(root), tmp)
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const config = { machines: [], profiles: {}, schemaVersion: 1, vmrun: join(root, 'vmrun.exe'), vmcli: join(root, 'vmcli.exe') }
  const dir = join(root, 'machines', 'lab')
  const vmx = join(dir, 'lab.vmx')
  const vmdk = join(dir, 'disk.vmdk')
  const media = join(root, 'media')
  mkdirSync(media)
  for (const name of ['install.iso', 'seed.iso']) writeFileSync(join(media, name), 'offline ' + name)
  const f = { root, config, dir, vmx, vmdk, media, calls: [], state: 'off', snapshots: [], dispatches: 0 }
  const runner = async (exe, argv, ctx) => {
    f.calls.push([basename(exe), ...argv])
    assert.ok(ctx.deadline >= Date.now())
    let stdout = ''
    if (exe === config.vmrun) {
      assert.deepEqual(argv.slice(0, 2), ['-T', 'ws'])
      if (argv[2] === 'list') stdout = f.list ?? 'Total running VMs: 0\n'
      else if (argv[2] === 'listSnapshots') stdout = ['Total snapshots: ' + f.snapshots.length, ...f.snapshots, ''].join('\r\n')
      else if (argv[2] === 'clone') {
        assert.equal(argv[5], 'full')
        assert.equal(argv[6], '-cloneName=copy')
        copyFileSync(argv[3], argv[4])
        copyFileSync(vmdk, join(dirname(argv[4]), 'disk.vmdk'))
      } else assert.fail('unsupported vmrun verb')
    } else if (exe === config.vmcli) {
      assert.deepEqual(argv.slice(1), ['Power', 'query', '-f', 'json'])
      stdout = JSON.stringify({ PowerState: f.state })
    } else {
      assert.equal(exe, join(root, 'vmware-vdiskmanager.exe'))
      if (argv[0] === '-c') {
        assert.deepEqual(argv.slice(0, -1), ['-c', '-s', '8GB', '-a', 'lsilogic', '-t', '0'])
        disk(argv.at(-1), 8)
      } else {
        assert.equal(argv[0], '-x')
        if (f.failExpansion) throw new Fault('TIMEOUT', 'injected')
        if (!f.skipExpansion) disk(argv[2], parseInt(argv[1], 10))
      }
    }
    return { stdout, stderr: '', code: 0, truncated: false, stdoutBytes: stdout.length, stderrBytes: 0 }
  }
  f.runner = runner
  f.call = (op, a, override = {}) => fleet(config, op === 'vm.create' ? undefined : config.machines[0], op, a,
    { deadline: Date.now() + 8000, beforeDispatch() { f.dispatches++ }, ...override }, root, runner)
  f.setup = async (extra = {}) => {
    const result = await f.call('vm.create', { ...args, ...extra })
    config.machines.push({ vmId: 'lab', alias: 'Lab', uuid: result.uuid, vmx, protected: [], grants: {} })
    f.dispatches = 0
    f.calls.length = 0
    return result
  }
  return f
}
