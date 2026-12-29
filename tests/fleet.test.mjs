import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, linkSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { metadata } from '../dist/workstation/vmx.js'
import { Fault } from '../dist/common.js'
import { fixture, args, disk, fault } from './fleet-fixture.mjs'

test('fleet create boots the installer first, supports a second ISO and fixed serial log, then ejects both', async t => {
  const f = fixture(t)
  const created = await f.setup({ serial: true, iso: 'install.iso', seedIso: 'seed.iso', firmware: 'efi' })
  assert.match(created.uuid, /^564d[a-f0-9]{28}$/)
  assert.equal(created.powerState, 'powered_off')
  assert.deepEqual(created.opticalSlots, [0, 1])
  const before = await metadata(f.vmx)
  assert.equal(before.get('extendedconfigfile'), 'lab.vmxf')
  assert.equal(before.get('ethernet0.present'), 'FALSE')
  assert.equal(before.get('serial0.filename'), 'serial.log')
  assert.equal(before.get('firmware'), 'efi')
  assert.equal(before.get('bios.bootorder'), 'cdrom,hdd')
  assert.equal(before.get('sata0:1.filename'), join(f.media, 'seed.iso'))
  const ejected = await f.call('iso.eject', { slot: 'all' })
  assert.deepEqual(ejected.opticalSlots, [])
  assert.equal((await metadata(f.vmx)).get('bios.bootorder'), 'hdd,cdrom')
  assert.equal(existsSync(join(f.media, 'seed.iso')), true)
  assert.equal((await metadata(join(f.dir, ejected.backup))).get('bios.bootorder'), 'cdrom,hdd')
  const mounted = await f.call('iso.mount', { iso: 'install.iso' })
  assert.deepEqual(mounted.opticalSlots, [0])
  assert.equal(f.dispatches, 2)
  await assert.rejects(f.call('vm.create', args), fault('VM_EXISTS'))
})

test('fleet offline edits preserve unrelated lines and create an exact backup', async t => {
  const f = fixture(t)
  await f.setup()
  appendFileSync(f.vmx, '# untouched\r\nvendor.Preference = "a|7Cb"\r\n')
  const prior = readFileSync(f.vmx)
  const result = await f.call('vm.configure', { memoryMB: 4096, cpus: 4 })
  assert.deepEqual(readFileSync(join(f.dir, result.backup)), prior)
  assert.equal(result.memoryMB, 4096)
  assert.equal(result.cpus, 4)
  assert.match(readFileSync(f.vmx, 'utf8'), /# untouched\r\nvendor\.Preference = "a\|7Cb"/)
  assert.equal((await f.call('vm.configure', { cpus: 4 })).unchanged, true)
  assert.equal(f.dispatches, 1)
  for (const network of ['nat', 'hostonly', 'lan', 'disabled']) {
    await f.call('vm.network', { network, index: 1, segment: network === 'lan' ? 'isolated' : undefined })
    const attrs = await metadata(f.vmx)
    assert.equal(attrs.get('ethernet1.connectiontype'), network === 'lan' ? 'pvn' : network === 'disabled' ? undefined : network)
    assert.equal(attrs.has('ethernet1.pvnid'), network === 'lan')
    assert.equal(attrs.get('ethernet0.present'), 'FALSE')
  }
  assert.equal(f.calls.some(call => /netcfg|vmnet/i.test(call[0])), false)
})

test('host-only E1000E and SATA get PCIe root ports, and local first-boot state can be edited offline', async t => {
  const f = fixture(t)
  await f.setup({ network: 'hostonly', iso: 'install.iso' })
  const initial = await metadata(f.vmx)
  assert.equal(initial.get('ethernet0.virtualdev'), 'e1000e')
  assert.equal(initial.get('sata0.present'), 'TRUE')
  assert.equal(initial.get('pcibridge0.present'), 'TRUE')
  for (const i of [4, 5, 6, 7]) {
    assert.equal(initial.get('pcibridge' + i + '.present'), 'TRUE')
    assert.equal(initial.get('pcibridge' + i + '.functions'), '8')
    assert.equal(initial.get('pcibridge' + i + '.virtualdev'), 'pcieRootPort')
  }
  const original = readFileSync(f.vmx, 'utf8')
  const edit = () => f.call('vm.configure', { cpus: 4 })
  for (const [key, value] of [
    ['vmxstats.filename', '../lab.scoreboard'], ['vmxstats.filename', 'other.scoreboard'],
    ['vmxstats.filename', join(f.root, 'lab.scoreboard')], ['nvram', join(f.root, 'nvram')],
    ['nvram', '../lab.nvram'], ['nvram', 'disk.vmdk'], ['sched.swap.derivedName', join(f.root, 'other.vmem')]
  ]) {
    writeFileSync(f.vmx, original + key + ' = "' + value + '"\r\n')
    await assert.rejects(edit(), fault('FLEET_PATH_UNSAFE'))
  }
  assert.equal(f.dispatches, 0)
  writeFileSync(f.vmx, original + 'vmxstats.filename = "lab.scoreboard"\r\nnvram = "nvram"\r\n' +
    'sched.swap.derivedName = "' + join(f.dir, 'lab.vmem') + '"\r\n')
  writeFileSync(join(f.dir, 'nvram'), 'test')
  writeFileSync(join(f.dir, 'lab.scoreboard'), 'test')
  assert.equal((await edit()).cpus, 4)
  assert.equal(f.dispatches, 1)
})

test('fleet full clone has a distinct UUID, independent disk, no NIC or mounted ISO', async t => {
  const f = fixture(t)
  const original = await f.setup({ network: 'nat', iso: 'install.iso' })
  const prior = readFileSync(f.vmx)
  const result = await f.call('vm.clone', { newId: 'copy' })
  assert.notEqual(result.uuid, original.uuid)
  assert.equal(result.newId, 'copy')
  assert.deepEqual(result.opticalSlots, [])
  assert.equal(f.dispatches, 1)
  assert.deepEqual(readFileSync(f.vmx), prior)
  const copy = await metadata(join(f.root, 'machines', 'copy', 'copy.vmx'))
  assert.equal(copy.get('displayname'), 'copy')
  assert.equal([...copy.keys()].some(k => k.startsWith('ethernet')), false)
  assert.equal(f.calls.filter(call => call.includes('clone')).length, 1)
})

test('fleet expansion proves capacity and cannot shrink or mutate guest partitions', async t => {
  const f = fixture(t)
  await f.setup()
  await assert.rejects(f.call('vm.expand', { diskGB: 7 }), fault('DISK_NOT_LARGER'))
  const result = await f.call('vm.expand', { diskGB: 16 })
  assert.equal(result.diskGB, 16)
  assert.equal(result.previousDiskGB, 8)
  assert.equal(result.guestPartitionChanged, false)
  assert.equal(f.dispatches, 1)
  assert.deepEqual(f.calls.filter(call => call[1] === '-x'), [['vmware-vdiskmanager.exe', '-x', '16GB', f.vmdk]])
})

test('fleet refuses partial power proof, list conflicts, snapshots, stale metadata and locks before dispatch', async t => {
  const f = fixture(t)
  await f.setup()
  const edit = () => f.call('vm.configure', { cpus: 8 })
  f.state = 'suspended'
  await assert.rejects(edit(), fault('POWER_PRECONDITION'))
  f.state = 'off'
  f.list = 'Total running VMs: 1\n' + f.vmx
  await assert.rejects(edit(), fault('POWER_PRECONDITION'))
  f.list = 'partial'
  await assert.rejects(edit(), fault('POWER_PRECONDITION'))
  f.list = undefined
  f.snapshots = ['baseline']
  await assert.rejects(edit(), fault('SNAPSHOT_CONFLICT'))
  f.snapshots = []
  for (const [name, code] of [['lab.vmsd', 'SNAPSHOT_CONFLICT'], ['lab.vmss', 'SNAPSHOT_CONFLICT'],
    ['disk.vmdk.lck', 'VM_LOCKED'], ['disk-000001.vmdk', 'SNAPSHOT_CONFLICT'], ['other.vmdk', 'DISK_UNSUPPORTED']]) {
    writeFileSync(join(f.dir, name), 'snapshot.needConsolidate = "TRUE"')
    await assert.rejects(edit(), fault(code))
    unlinkSync(join(f.dir, name))
  }
  f.config.machines[0].uuid = '0'.repeat(32)
  await assert.rejects(edit(), fault('IDENTITY_CHANGED'))
  assert.equal(f.dispatches, 0)
})

test('fleet rejects hard links and directory junctions', async t => {
  const f = fixture(t)
  await f.setup()
  const edit = () => f.call('vm.expand', { diskGB: 9 })
  const hardLink = join(f.root, 'other.vmdk')
  const junction = join(f.dir, 'link')
  try { linkSync(f.vmdk, hardLink) }
  catch (e) {
    if (e.code === 'EPERM' || e.code === 'ENOTSUP') return t.skip('Test filesystem disallows hard links')
    throw e
  }
  await assert.rejects(edit(), fault('FLEET_PATH_UNSAFE'))
  unlinkSync(hardLink)
  try { symlinkSync(f.media, junction, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (e) {
    if (e.code === 'EPERM' || e.code === 'ENOTSUP') return t.skip('Test filesystem disallows junctions')
    throw e
  }
  await assert.rejects(edit(), fault('FLEET_PATH_UNSAFE'))
  unlinkSync(junction)
  assert.equal(f.dispatches, 0)
})

test('fleet rejects external disks, chained descriptors and unsafe requests', async t => {
  const f = fixture(t)
  for (const newId of ['..', 'LPT1', 'dest\\outside', 'x:ads', 'other/name']) {
    await assert.rejects(f.call('vm.create', { ...args, newId }), fault('INVALID_ARGUMENT'))
  }
  for (const iso of ['../install.iso', 'C:\\temp\\image.iso', 'bad|22.iso', 'PRN.iso']) {
    await assert.rejects(f.call('vm.create', { ...args, iso }), fault('FLEET_PATH_UNSAFE'))
  }
  await f.setup()
  const edit = () => f.call('vm.expand', { diskGB: 9 })
  for (const changes of [{ name: '../foreign.vmdk' }, { parent: 'abcdefff' }, { extra: 'parentFileNameHint="disk.vmdk"' },
    { extra: 'RW 123 FLAT "other" 0' }]) {
    disk(f.vmdk, 8, changes)
    await assert.rejects(edit(), fault('DISK_UNSUPPORTED'))
  }
  disk(f.vmdk, 8)
  await assert.rejects(f.call('vm.network', { network: 'bridged' }), fault('INVALID_ARGUMENT'))
  await assert.rejects(f.call('vm.network', { network: 'lan' }), fault('INVALID_ARGUMENT'))
  await assert.rejects(f.call('vm.configure', { memoryMB: 259 }), fault('INVALID_ARGUMENT'))
  appendFileSync(f.vmx, 'scsi0:1.filename = "../external.vmdk"\n')
  await assert.rejects(edit(), fault('DISK_UNSUPPORTED'))
  assert.equal(f.dispatches, 0)
})

test('fleet rechecks metadata at dispatch and never repeats a failed or unverifiable mutation', async t => {
  const f = fixture(t)
  await f.setup()
  const change = () => f.call('vm.expand', { diskGB: 10 })
  await assert.rejects(f.call('vm.expand', { diskGB: 10 }, { beforeDispatch: undefined }), fault('DISPATCH_GUARD_MISSING'))
  await assert.rejects(f.call('vm.expand', { diskGB: 10 }, { beforeDispatch() { throw new Fault('LEASE_LOST', 'injected') } }), fault('LEASE_LOST'))
  await assert.rejects(f.call('vm.expand', { diskGB: 10 }, { beforeDispatch() { appendFileSync(f.vmx, '# changed\n') } }),
    e => e.code === 'EFFECT_UNVERIFIED' && e.details.cause === 'METADATA_CHANGED')
  assert.equal(f.calls.some(call => call[1] === '-x'), false)
  f.failExpansion = true
  await assert.rejects(change(), e => e.code === 'EFFECT_UNVERIFIED' && e.details.retryable === false && e.details.cause === 'TIMEOUT')
  assert.equal(f.calls.filter(call => call[1] === '-x').length, 1)
  f.failExpansion = false
  f.skipExpansion = true
  await assert.rejects(change(), e => e.code === 'EFFECT_UNVERIFIED' && e.details.cause === 'FLEET_UNVERIFIED')
  assert.equal(f.calls.filter(call => call[1] === '-x').length, 2)
})
