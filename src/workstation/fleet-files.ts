import { lstat, open, opendir, realpath, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest, ensure, Fault, remaining, type Context } from '../common.js'
import { id } from '../config.js'
import { decodeConfig, localPath, metadata, pathKey, type Attributes } from './vmx.js'

const illegal = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)|[<>:"|?*]|[. ]$/i
const mediaName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,155}\.iso$/i
const diskName = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,155}\.vmdk$/i
const unsafe = 'FLEET_PATH_UNSAFE'
const badDisk = 'DISK_UNSUPPORTED'
const diskPolicy = '只支持独立的单文件稀疏 VMDK，容量、描述符和区段必须一致'
const snapshots = 'SNAPSHOT_CONFLICT'
const snapshotPolicy = '存在快照、挂起或待合并状态，禁止修改'

export function paths(root: string, vmId: string) {
  ensure(localPath(root) && path.resolve(root) !== path.parse(root).root &&
    !root.split(/[\\/]/).includes('..'),
    unsafe, '必须使用专用本地绝对目录')
  root = path.resolve(root)
  ensure(id.safeParse(vmId).success && !illegal.test(vmId) && vmId.toLowerCase() !== '_fleet', 'INVALID_ARGUMENT', '机器标识不合法')
  const machines = path.join(root, 'machines')
  const dir = path.join(machines, vmId)
  return { root, machines, dir, vmId, vmx: path.join(dir, vmId + '.vmx') }
}

export type Location = ReturnType<typeof paths>
function regular(s: Awaited<ReturnType<typeof lstat>>) {
  ensure(s.isFile() && s.nlink === 1, unsafe, '不支持特殊文件、符号链接或硬链接')
}

// Check each component, including any junction leading to the administrator's root.
export async function checked(file: string, type: 'dir' | 'file') {
  const volume = path.parse(file).root
  const parts = file.slice(volume.length).split(path.sep)
  let current = volume
  for (const [i, part] of parts.entries()) {
    ensure(part && !illegal.test(part) && part !== '..', unsafe, '拒绝路径重定向和设备文件')
    current = path.join(current, part)
    const info = await lstat(current)
    if (type === 'file' && i === parts.length - 1) regular(info)
    else ensure(info.isDirectory() && !info.isSymbolicLink(), unsafe, '目录不能是链接或联接')
  }
  ensure(pathKey(await realpath(file)) === pathKey(file), unsafe, '路径与实际位置不一致')
}

export async function vacant(target: Location) {
  await checked(target.root, 'dir')
  try {
    await checked(target.machines, 'dir')
    await lstat(target.dir)
  } catch (e: any) {
    if (e.code === 'ENOENT') return
    throw e
  }
  throw new Fault('VM_EXISTS', '目标机器目录已存在，禁止合并或覆盖')
}

export async function media(root: string, name: string) {
  ensure(typeof name === 'string' && mediaName.test(name) && !illegal.test(name), unsafe, '只接受 media 目录下的 ISO 文件名')
  const file = path.join(root, 'media', name)
  await checked(file, 'file')
  const info = await lstat(file)
  ensure(info.size > 0, 'MEDIA_INVALID', 'ISO 文件为空')
  return { file, identity: digest([info.dev, info.ino, info.size, info.mtimeMs]) }
}

async function readAt(file: Awaited<ReturnType<typeof open>>, start: number, bytes: number) {
  const buf = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    const count = await file.read(buf, offset, bytes - offset, start + offset)
    ensure(count.bytesRead > 0, 'METADATA_CHANGED', '文件在检查过程中发生变化')
    offset += count.bytesRead
  }
  return buf
}

// A single .vmdk file may still refer to a parent or a raw device. Check both
// the sparse extent header and its embedded descriptor before invoking VMware.
export async function diskInfo(file: string) {
  await checked(file, 'file')
  const fd = await open(file, 'r')
  try {
    const before = await fd.stat()
    regular(before)
    ensure(before.size >= 1024, badDisk, diskPolicy)
    const header = await readAt(fd, 0, 512)
    const sectors = Number(header.readBigUInt64LE(12))
    const offset = Number(header.readBigUInt64LE(28)) * 512
    const length = Number(header.readBigUInt64LE(36)) * 512
    ensure(header.toString('latin1', 0, 4) === 'KDMV' && sectors > 0 && sectors <= 2048 * 2 ** 21 &&
      offset >= 512 && offset <= 1024 * 1024 && length >= 512 && length <= 1024 * 1024 &&
      offset + length <= before.size, badDisk, diskPolicy)
    const bytes = await readAt(fd, offset, length)
    const text = bytes.toString('latin1').replace(/\x00+$/, '')
    const lines = text.split(/\r?\n/).map(x => x.trim()).filter(x => x && !x.startsWith('#'))
    const entries = new Map<string, string>()
    let extent = false
    for (const line of lines) {
      const kv = /^([\w.]+)\s*=\s*(?:"([^"\x00]*)"|([a-z\d]+))$/i.exec(line)
      if (kv) {
        const key = kv[1].toLowerCase()
        ensure(!entries.has(key) && !key.startsWith('parentfilename'), badDisk, diskPolicy)
        entries.set(key, kv[2] ?? kv[3])
        continue
      }
      const rw = /^RW\s+(\d+)\s+SPARSE\s+"([^"]+)"$/i.exec(line)
      ensure(rw && !extent && Number(rw[1]) === sectors && rw[2] === path.basename(file), badDisk, diskPolicy)
      extent = true
    }
    ensure(extent && entries.get('createtype') === 'monolithicSparse' &&
      entries.get('parentcid')?.toLowerCase() === 'ffffffff', badDisk, diskPolicy)
    const end = await lstat(file)
    regular(end)
    ensure(before.ino === end.ino && before.size === end.size && before.mtimeMs === end.mtimeMs,
      'METADATA_CHANGED', '虚拟磁盘已变更')
    return { file, sectors, identity: digest([before.dev, before.ino, before.size, before.mtimeMs, text]) }
  } finally { await fd.close() }
}

async function directory(target: Location, ctx: Context) {
  await checked(target.dir, 'dir')
  const contents = await opendir(target.dir)
  let count = 0, disks = 0
  for await (const entry of contents) {
    remaining(ctx)
    ensure(++count <= 1024, 'METADATA_LIMIT', '虚拟机目录项目过多')
    const file = path.join(target.dir, entry.name)
    ensure(!/\.(?:lck|lock)$/i.test(entry.name), 'VM_LOCKED', '虚拟机目录仍有锁')
    ensure(!/\.(?:vmss|vmsn|vmem)$|-\d{6}\.vmdk$/i.test(entry.name), snapshots, snapshotPolicy)
    regular(await lstat(file))
    if (/\.vmx$/i.test(file)) ensure(pathKey(file) === pathKey(target.vmx), unsafe, '机器目录含有其他 VMX')
    if (/\.vmdk$/i.test(file)) disks++
    if (/\.vmsd$/i.test(file)) {
      const sd = await metadata(file)
      ensure(![...sd.keys()].some(k => /^snapshot\d+\./.test(k)) &&
        (sd.get('snapshot.numsnapshots') ?? '0') === '0' &&
        ['0', '-1'].includes(sd.get('snapshot.current') ?? '0') &&
        /^false$/i.test(sd.get('snapshot.needconsolidate') ?? 'false'), snapshots, snapshotPolicy)
    }
  }
  ensure(disks === 1, badDisk, diskPolicy)
}

export async function source(target: Location, ctx: Context) {
  await directory(target, ctx)
  await checked(target.vmx, 'file')
  const fd = await open(target.vmx, 'r')
  let raw: Buffer
  try {
    const info = await fd.stat()
    regular(info)
    ensure(info.size > 0 && info.size <= 8 * 1024 * 1024, 'METADATA_LIMIT', 'VMX 文件大小超出限制')
    raw = await readAt(fd, 0, info.size)
    const after = await lstat(target.vmx)
    ensure(info.ino === after.ino && info.mtimeMs === after.mtimeMs && info.size === after.size,
      'METADATA_CHANGED', 'VMX 文件已更改')
  } finally { await fd.close() }
  const attrs = decodeConfig(raw)
  ensure(/^utf-?8$/i.test(attrs.get('.encoding') ?? 'UTF-8') && !raw.includes(0), 'METADATA_ENCODING', '只修改 UTF-8 格式的 VMX')
  ensure(!attrs.get('checkpoint.vmstate'), snapshots, snapshotPolicy)
  const uuid = (attrs.get('uuid.bios') ?? '').replace(/[\s-]/g, '').toLowerCase()
  const name = attrs.get('scsi0:0.filename')
  ensure(name && diskName.test(name) && !illegal.test(name) && /^true$/i.test(attrs.get('scsi0:0.present') ?? '') &&
    /^true$/i.test(attrs.get('scsi0.present') ?? '') && /^(?:scsi-?)?(?:hard)?disk$/i.test(attrs.get('scsi0:0.devicetype') ?? 'disk'),
    badDisk, diskPolicy)
  const mounted: Record<string, string> = {}
  for (const [key, value] of attrs) {
    ensure(!/^(?:workingdir|snapshotdir|suspend\.directory|checkpoint\.directory|sched\.swap\.dir|encryption\..+|sharedfolder\d+\.hostpath)$/i.test(key)
      && !(/\.redo$/.test(key) && value), unsafe, '机器包含外部资源、加密配置或重做日志')
    if (/^(?:scsi|sata|ide|nvme)\d+:\d+\.(?:filename|present)$/.test(key) &&
      !/^(?:scsi0:0|sata0:[01])\./.test(key)) {
      ensure(key.endsWith('.present') && /^false$/i.test(value), badDisk, diskPolicy)
    }
    if (/^sata0:[01]\.filename$/.test(key)) {
      const iso = await media(target.root, path.basename(value))
      ensure(value === iso.file && attrs.get(key.replace('filename', 'devicetype'))?.toLowerCase() === 'cdrom-image',
        unsafe, '只允许挂载专用 media 目录中的 ISO')
      mounted[key] = iso.identity
    } else if (key === 'serial0.filename') {
      ensure(value === 'serial.log' && attrs.get('serial0.filetype') === 'file', unsafe, '仅支持本地串口日志')
    } else if (key === 'vmxstats.filename') {
      const scoreboard = target.vmId + '.scoreboard'
      ensure(value === scoreboard || value === path.join(target.dir, scoreboard), unsafe, '统计文件必须属于本机目录')
    } else if (key.endsWith('.filename') && key !== 'scsi0:0.filename' && key !== 'log.filename' && value) {
      throw new Fault(unsafe, '拒绝未受控的设备文件')
    }
    if (['nvram', 'extendedconfigfile', 'log.filename', 'sched.swap.derivedname'].includes(key) && value) {
      // After first boot Workstation may emit an absolute swap filename in this VM's own directory.
      const leaf = path.basename(value)
      const suffix = key === 'nvram' ? '.nvram' : key === 'extendedconfigfile' ? '.vmxf' : key === 'log.filename' ? '.log' : '.vmem'
      ensure((value === leaf || value === path.join(target.dir, leaf)) && !illegal.test(leaf) &&
        (leaf.toLowerCase().endsWith(suffix) || key === 'nvram' && leaf === 'nvram'), unsafe, '拒绝外部状态文件')
    }
  }
  const disk = await diskInfo(path.join(target.dir, name))
  const text = raw.toString('utf8')
  return { attrs, text, disk, uuid, version: digest([text, disk.identity, mounted]) }
}

export type Source = Awaited<ReturnType<typeof source>>

// Keep comments, vendor-specific fields, key casing and escapes intact.
export function render(changes: Attributes, previous?: Source) {
  const lines: string[] = []
  if (previous) {
    for (const line of previous.text.split(/\r?\n/)) {
      const key = /^\s*([^\s=]+)\s*=/.exec(line)?.[1].toLowerCase()
      if (!key || changes.has(key) && changes.get(key) === previous.attrs.get(key)) lines.push(line)
    }
    while (lines.at(-1) === '') lines.pop()
  }
  for (const [key, value] of changes) {
    if (previous?.attrs.get(key) === value) continue
    ensure(!/[\x00-\x1f]/.test(value), 'INVALID_ARGUMENT', '配置值包含非法字符')
    lines.push(key + ' = "' + value.replace(/\|/g, '|7C').replace(/"/g, '|22') + '"')
  }
  return lines.join('\r\n') + '\r\n'
}

export async function replace(target: Location, original: Source, updated: string, ctx: Context, backup?: string) {
  const tmp = target.vmx + '.' + randomUUID() + '.tmp'
  const opts = { flag: 'wx', mode: 0o600, flush: true }
  if (backup) await writeFile(path.join(target.dir, backup), original.text, opts)
  await writeFile(tmp, updated, opts)
  ensure((await source(target, ctx)).version === original.version, 'METADATA_CHANGED', '写入前配置或磁盘已变化')
  remaining(ctx)
  await rename(tmp, target.vmx)
}
