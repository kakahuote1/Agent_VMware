import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { digest, ensure, execFileBounded, failure, Fault, remaining, type Context } from '../common.js'
import { id, type Config, type Machine } from '../config.js'
import { Workstation } from './index.js'
import { snapshotList } from './snapshot.js'
import { pathKey, type Attributes } from './vmx.js'
import { checked, diskInfo, media, paths, render, replace, source, vacant, type Location } from './fleet-files.js'

type Args = Record<string, any>
const sectorsPerGB = 2 ** 21
const invalid = 'INVALID_ARGUMENT'
const actions = ['vm.create', 'vm.clone', 'vm.configure', 'vm.expand', 'vm.network', 'iso.mount', 'iso.eject']

function integer(n: number, min: number, max: number) {
  ensure(Number.isInteger(n) && n >= min && n <= max, invalid, '参数超出支持范围')
  return n
}

function vmwareId(hex: string) {
  const bytes = hex.match(/../g)!
  return bytes.slice(0, 8).join(' ') + '-' + bytes.slice(8).join(' ')
}

function remove(attrs: Attributes, prefix: string) {
  for (const key of attrs.keys()) if (key.startsWith(prefix)) attrs.delete(key)
}

function configure(attrs: Attributes, a: Args) {
  ensure(a.cpus !== undefined || a.memoryMB !== undefined, invalid, '须指定 CPU 或内存')
  if (a.cpus !== undefined) {
    attrs.set('numvcpus', String(integer(a.cpus, 1, 32)))
    attrs.set('cpuid.corespersocket', String(a.cpus))
  }
  if (a.memoryMB !== undefined) {
    ensure(integer(a.memoryMB, 256, 131072) % 4 === 0, invalid, '内存须为 4 MiB 的整数倍')
    attrs.set('memsize', String(a.memoryMB))
  }
}

function network(attrs: Attributes, root: string, a: Args) {
  const prefix = 'ethernet' + integer(a.index ?? 0, 0, 9) + '.'
  ensure(['disabled', 'hostonly', 'nat', 'lan'].includes(a.network), invalid, '不支持该网络模式')
  ensure(a.network === 'lan' ? id.safeParse(a.segment).success : a.segment === undefined, invalid, '隔离网段必须指定 segment')
  // Rebuild just this NIC. Do not retain a stale custom VMnet, bridge or static MAC.
  remove(attrs, prefix)
  attrs.set(prefix + 'present', a.network === 'disabled' ? 'FALSE' : 'TRUE')
  if (a.network === 'disabled') return
  attrs.set(prefix + 'startconnected', 'TRUE')
  attrs.set(prefix + 'virtualdev', 'e1000e')
  attrs.set(prefix + 'addresstype', 'generated')
  attrs.set(prefix + 'connectiontype', a.network === 'lan' ? 'pvn' : a.network)
  if (a.network === 'lan') {
    const segment = digest([pathKey(root), a.segment])
    attrs.set(prefix + 'pvnid', vmwareId('52' + segment.slice(0, 30)))
  }
}

function optical(attrs: Attributes, slot: number, iso?: string) {
  const prefix = 'sata0:' + integer(slot, 0, 1) + '.'
  remove(attrs, prefix)
  if (iso) {
    attrs.set('sata0.present', 'TRUE')
    attrs.set(prefix + 'present', 'TRUE')
    attrs.set(prefix + 'devicetype', 'cdrom-image')
    attrs.set(prefix + 'filename', iso)
    attrs.set(prefix + 'startconnected', 'TRUE')
  }
  attrs.set('bios.bootorder', attrs.has('sata0:0.filename') ? 'cdrom,hdd' : 'hdd,cdrom')
}

function template(a: Args, root: string, iso?: string, seed?: string) {
  ensure(typeof a.guestOS === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(a.guestOS), invalid, '客户机类型不合法')
  ensure(['bios', 'efi'].includes(a.firmware ?? 'bios') && (a.serial === undefined || typeof a.serial === 'boolean') &&
    (!seed || iso && seed !== iso), invalid, '固件、串口或安装介质组合不合法')
  const attrs: Attributes = new Map(Object.entries({
    '.encoding': 'UTF-8', 'config.version': '8', 'virtualhw.version': '20',
    'virtualhw.productcompatibility': 'hosted', guestos: a.guestOS, firmware: a.firmware ?? 'bios',
    'scsi0.present': 'TRUE', 'scsi0.virtualdev': 'lsilogic', 'scsi0:0.present': 'TRUE',
    'scsi0:0.filename': 'disk.vmdk', 'floppy0.present': 'FALSE', 'sata0.present': 'TRUE'
  }))
  // Workstation requires PCIe root ports before registering E1000E or SATA.
  attrs.set('pcibridge0.present', 'TRUE')
  for (const index of [4, 5, 6, 7]) {
    const bridge = 'pcibridge' + index + '.'
    attrs.set(bridge + 'present', 'TRUE')
    attrs.set(bridge + 'virtualdev', 'pcieRootPort')
    attrs.set(bridge + 'functions', '8')
  }
  configure(attrs, { cpus: a.cpus ?? 2, memoryMB: a.memoryMB ?? 2048 })
  network(attrs, root, { network: a.network ?? 'disabled', segment: a.segment })
  optical(attrs, 0, iso)
  optical(attrs, 1, seed)
  if (a.serial) {
    attrs.set('serial0.present', 'TRUE')
    attrs.set('serial0.startconnected', 'TRUE')
    attrs.set('serial0.filetype', 'file')
    attrs.set('serial0.filename', 'serial.log')
  }
  return attrs
}

function freshIdentity(attrs: Attributes, target: Location, config: Config) {
  const uuid = '564d' + randomBytes(14).toString('hex')
  ensure(!config.machines.some(m => m.uuid === uuid), 'VM_AMBIGUOUS', '新机器身份冲突')
  attrs.set('displayname', target.vmId)
  // Otherwise the first vmrun inventory query adds this key to the freshly written VMX.
  attrs.set('extendedconfigfile', target.vmId + '.vmxf')
  attrs.set('uuid.bios', vmwareId(uuid))
  attrs.set('uuid.action', 'keep')
  attrs.delete('uuid.location')
  return uuid
}

async function reserve(target: Location) {
  await vacant(target)
  try { await mkdir(target.machines, { mode: 0o700 }) }
  catch (e: any) { if (e.code !== 'EEXIST') throw e }
  await checked(target.machines, 'dir')
  await mkdir(target.dir, { mode: 0o700 })
  await checked(target.dir, 'dir')
}

/** Internal adapter. Authorization, exclusive leases and one-use receipts belong to Engine. */
export async function fleet(config: Config, machine: Machine | undefined, op: string, a: Args, ctx: Context,
  root: string, runner: typeof execFileBounded = execFileBounded) {
  remaining(ctx)
  ensure(actions.includes(op), 'UNKNOWN_ACTION', '未知虚拟机管理操作')
  ensure(ctx.beforeDispatch, 'DISPATCH_GUARD_MISSING', '操作必须经过本机授权和写租约检查')
  ensure(config.vmcli || process.env.AGENT_VMWARE_REST_URL, 'POWER_PROBE_REQUIRED', '需要独立电源探针')
  const workstation = new Workstation(config.vmrun, runner, { vmcli: config.vmcli })
  const manager = path.join(path.dirname(config.vmrun), 'vmware-vdiskmanager.exe')
  async function run(exe: string, argv: string[]) {
    remaining(ctx)
    const result = await runner(exe, argv, ctx, { maxBytes: 1024 * 1024, decodeVmrun: true })
    remaining(ctx)
    ensure(result.code === 0 && !result.truncated, 'FLEET_PROVIDER_FAILED', 'VMware 操作失败或返回不完整', { exitCode: result.code })
    return result.stdout
  }
  async function offline(target: Location, expected: string) {
    const original = await source(target, ctx)
    ensure(original.uuid === expected && /^[a-f0-9]{32}$/.test(expected), 'IDENTITY_CHANGED', '登记与机器 UUID 不匹配')
    const state = await workstation.call(target.vmx, 'status', {}, ctx)
    ensure(state.powerState === 'powered_off', 'POWER_PRECONDITION', '未能独立确认关机', { powerState: state.powerState })
    const snapshots = await run(config.vmrun, ['-T', 'ws', 'listSnapshots', target.vmx])
    ensure(snapshotList(snapshots).length === 0, 'SNAPSHOT_CONFLICT', '存在快照，禁止修改')
    ensure((await source(target, ctx)).version === original.version, 'METADATA_CHANGED', '检查时配置或磁盘已变化')
    return original
  }

  const creating = op === 'vm.create', cloning = op === 'vm.clone', expanding = op === 'vm.expand'
  ensure(creating ? !machine : !!machine, 'VM_TARGET_REQUIRED', '操作与源机器不匹配')
  const target = paths(root, creating || cloning ? a.newId : machine!.vmId)
  if (creating || cloning) {
    ensure(!config.machines.some(m => m.vmId.toLowerCase() === target.vmId.toLowerCase() ||
      m.alias.toLowerCase() === target.vmId.toLowerCase() || pathKey(m.vmx) === pathKey(target.vmx)),
    'VM_EXISTS', '目标标识、别名或路径与登记冲突')
    await vacant(target)
  }
  const origin = machine && paths(root, machine.vmId)
  if (machine && origin) {
    ensure(pathKey(machine.vmx) === pathKey(origin.vmx) && config.machines.filter(m =>
      m.uuid === machine.uuid || pathKey(m.vmx) === pathKey(origin.vmx)).length === 1 &&
      config.machines.some(m => m.vmId === machine.vmId && m.uuid === machine.uuid && pathKey(m.vmx) === pathKey(origin.vmx)),
    'FLEET_PATH_UNSAFE', '源机器必须唯一登记在专用机器目录下')
  }
  const diskGB = creating || expanding ? integer(a.diskGB, 1, 2048) : undefined
  const iso = op === 'iso.mount' || creating && a.iso !== undefined ? await media(root, a.iso) : undefined
  const seed = creating && a.seedIso !== undefined ? await media(root, a.seedIso) : undefined
  const before = origin && await offline(origin, machine!.uuid)
  const attrs = creating ? template(a, root, iso?.file, seed?.file) : new Map(before!.attrs)
  if (op === 'vm.configure') configure(attrs, a)
  if (op === 'vm.network') network(attrs, root, a)
  if (op === 'iso.mount') optical(attrs, a.slot ?? 0, iso!.file)
  if (op === 'iso.eject') {
    if (a.slot === 'all') { optical(attrs, 0); optical(attrs, 1) }
    else optical(attrs, a.slot ?? 0)
  }
  if (expanding) ensure(diskGB! * sectorsPerGB > before!.disk.sectors, 'DISK_NOT_LARGER', '只能增加容量')
  const edit = !creating && !cloning && !expanding
  const backup = edit ? 'before-' + randomUUID() + '.vmx.bak' : undefined
  const rollback = expanding ? 'restore_offline_disk_backup' : edit ? 'restore_offline_vmx_backup' : 'review_new_directory'
  let expected = creating ? freshIdentity(attrs, target, config) : machine!.uuid
  let expectedText = render(attrs, before)
  if (edit && before!.text === expectedText) {
    return { unchanged: true, dispatched: false, phase: 'verified', effect: 'none', powerState: 'powered_off', uuid: undefined }
  }
  remaining(ctx)
  await ctx.beforeDispatch()
  try {
    remaining(ctx)
    if (before && origin) ensure((await source(origin, ctx)).version === before.version, 'METADATA_CHANGED', '派发时源机器已变化')
    for (const entry of [iso, seed]) if (entry) {
      ensure((await media(root, path.basename(entry.file))).identity === entry.identity, 'MEDIA_CHANGED', '安装介质已变化')
    }
    if (creating || cloning) await reserve(target)
    if (creating) {
      const disk = path.join(target.dir, 'disk.vmdk')
      await run(manager, ['-c', '-s', diskGB + 'GB', '-a', 'lsilogic', '-t', '0', disk])
      ensure((await diskInfo(disk)).sectors === diskGB! * sectorsPerGB, 'DISK_UNVERIFIED', '新盘容量不匹配')
      remaining(ctx)
      await writeFile(target.vmx, expectedText, { flag: 'wx', mode: 0o600, flush: true })
    } else if (cloning) {
      await run(config.vmrun, ['-T', 'ws', 'clone', origin!.vmx, target.vmx, 'full', '-cloneName=' + target.vmId])
      const clone = await source(target, ctx)
      ensure(clone.disk.sectors === before!.disk.sectors, 'DISK_UNVERIFIED', '克隆容量不匹配')
      const clean = new Map(clone.attrs)
      for (const key of clean.keys()) if (/^ethernet\d+\./.test(key)) clean.delete(key)
      optical(clean, 0)
      optical(clean, 1)
      expected = freshIdentity(clean, target, config)
      expectedText = render(clean, clone)
      await replace(target, clone, expectedText, ctx)
      ensure((await offline(origin!, machine!.uuid)).version === before!.version, 'METADATA_CHANGED', '克隆期间源机器已变化')
    } else if (expanding) {
      await run(manager, ['-x', diskGB + 'GB', before!.disk.file])
    } else {
      await replace(target, before!, expectedText, ctx, backup)
    }
    const after = await offline(target, expected)
    ensure(after.text === (expanding ? before!.text : expectedText) &&
      after.disk.sectors === (diskGB === undefined ? before!.disk.sectors : diskGB * sectorsPerGB) &&
      (!edit || after.disk.identity === before!.disk.identity), 'FLEET_UNVERIFIED', '后检未能核实预期配置或磁盘')
    remaining(ctx)
    return {
      phase: 'verified', effect: 'verified', dispatched: true, powerState: 'powered_off', rollback, backup,
      ...(creating || cloning ? { newId: target.vmId, uuid: expected } : {}),
      cpus: Number(after.attrs.get('numvcpus') ?? 1), memoryMB: Number(after.attrs.get('memsize')),
      diskGB: after.disk.sectors / sectorsPerGB,
      ...(expanding ? { previousDiskGB: before!.disk.sectors / sectorsPerGB, guestPartitionChanged: false } : {}),
      ...(op === 'vm.network' ? { network: a.network, index: a.index ?? 0, segment: a.segment } : {}),
      opticalSlots: [0, 1].filter(i => after.attrs.has('sata0:' + i + '.filename'))
    }
  } catch (error) {
    const cause = failure(error)
    throw new Fault('EFFECT_UNVERIFIED', '操作已经派发，须核对机器、磁盘和回执，禁止自动重放',
      { phase: 'dispatched', effect: 'unknown', retryable: false, rollback, backup, cause: cause.code, exitCode: cause.details.exitCode })
  }
}
