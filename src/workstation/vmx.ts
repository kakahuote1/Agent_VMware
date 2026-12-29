import { lstat, open } from 'node:fs/promises'
import path from 'node:path'
import { Fault } from '../common.js'

const MAX_METADATA_BYTES = 8 * 1024 * 1024
export type Attributes = Map<string, string>

export function localPath(value: string) {
  if (typeof value !== 'string' || /[\0-\x1f]/.test(value)) return false
  if (process.platform === 'win32') return /^[A-Za-z]:[\\/][^:]+$/.test(value)
  return path.isAbsolute(value) && !value.startsWith('//')
}

export function pathKey(value: string) {
  const normalized = path.normalize(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function checkVmx(value: string): void {
  if (!localPath(value) || !/\.vmx$/i.test(value))
    throw new Fault('VM_TARGET_REQUIRED', 'An explicit local absolute VMX path is required.')
}

/** VMware stores the text codec in the file, independently for VMX, inventory and VMSD. */
export function decodeConfig(bytes: Buffer): Attributes {
  const codec = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : /^\s*\.encoding\s*=\s*"([^"]+)"/im.exec(bytes.subarray(0, 1024).toString('latin1'))?.[1] ?? 'utf-8'
  let text: string
  try {
    text = new TextDecoder(codec, { fatal: true }).decode(bytes)
    if (text.includes('\0') || text.includes('\uFFFD')) throw Error()
  } catch {
    throw new Fault('METADATA_ENCODING', 'Cannot decode VMware metadata without loss.')
  }
  const entries = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const assignment = /^\s*([^\s=]+)\s*=\s*"(.*)"\s*(?:#.*)?$/.exec(line)
    if (!assignment) throw new Fault('METADATA_INVALID', 'Malformed VMware metadata entry.')
    const key = assignment[1].toLowerCase()
    if (entries.has(key)) throw new Fault('METADATA_INVALID', 'Duplicate VMware metadata key.')
    // VMware pipe escapes include |22, |0A and |7C. Never recursively decode a literal pipe.
    entries.set(key, assignment[2].replace(/\|([0-7][\da-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))))
  }
  return entries
}

export async function metadata(file: string) {
  if (!localPath(file)) throw new Fault('METADATA_PATH', 'Expected a local metadata path.')
  const entry = await lstat(file)
  if (entry.isSymbolicLink()) throw new Fault('METADATA_LINK', 'Linked metadata is not an authoritative source.')
  if (!entry.isFile()) throw new Fault('METADATA_INVALID', 'Only regular metadata files may be read.')
  const fd = await open(file, 'r')
  try {
    const initial = await fd.stat()
    if (!initial.isFile() || initial.ino !== entry.ino || initial.size > MAX_METADATA_BYTES)
      throw new Fault('METADATA_LIMIT', 'Expected a bounded, regular metadata file.')
    const data = Buffer.alloc(initial.size)
    let n = 0
    while (n < data.length) {
      const { bytesRead } = await fd.read(data, n, data.length - n, n)
      if (!bytesRead) break
      n += bytesRead
    }
    const latest = await lstat(file)
    if (n !== initial.size || latest.ino !== initial.ino || latest.mtimeMs !== initial.mtimeMs || latest.size !== initial.size)
      throw new Fault('METADATA_CHANGED', 'Metadata changed during inspection. Refresh before proceeding.')
    return decodeConfig(data)
  } finally {
    await fd.close()
  }
}

export async function inventory(file?: string): Promise<string[]> {
  const base = process.env.APPDATA
  if (!file && !base) return []
  let config: Attributes
  try {
    config = await metadata(file ?? path.join(base!, 'VMware', 'inventory.vmls'))
  } catch (error: any) {
    if (error.code === 'ENOENT') return []
    throw new Fault('INVENTORY_UNREADABLE', 'VMware inventory unavailable. Use explicit registrations or the live list.')
  }
  const paths = new Map<string, string>()
  for (const [key, value] of config) {
    if (/^vmlist\d+\.config$/.test(key) && localPath(value) && /\.vmx$/i.test(value))
      paths.set(pathKey(value), path.normalize(value))
  }
  return [...paths.values()]
}

const numberValue = (v?: string) => v && /^\d{1,12}$/.test(v) ? Number(v) : null
const disabled = (v?: string) => /^(false|no|0)$/i.test(v ?? '')

function devices(attrs: Attributes) {
  const units = new Set<string>()
  const network: {index: number; connection: string}[] = []
  let sharedFolders = 0
  for (const [key, value] of attrs) {
    const slot = /^((?:nvme|scsi|sata|ide)\d+:\d+)\./.exec(key)
    if (slot) units.add(slot[1])
    const nic = /^ethernet(\d+)\.present$/.exec(key)
    if (nic && !disabled(value)) {
      network.push({ index: Number(nic[1]), connection: attrs.get('ethernet' + nic[1] + '.connectiontype') ?? 'unknown' })
    }
    if (/^sharedfolder\d+\.present$/.test(key) && !disabled(value)) sharedFolders++
  }
  const devices = []
  for (const slot of units) {
    const controller = slot.split(':')[0]
    if (disabled(attrs.get(slot + '.present')) || disabled(attrs.get(controller + '.present'))) continue
    const type = attrs.get(slot + '.devicetype')?.toLowerCase()
    const file = attrs.get(slot + '.filename') ?? ''
    const kind = /cdrom|atapi|dvd/.test(type ?? '') || /\.iso$/i.test(file) ? 'optical'
      : (type ? /^(?:(?:nvme|scsi|sata|ide)-?)?(?:disk|harddisk)$/.test(type) : /\.vmdk$/i.test(file))
        ? 'disk' : 'unknown'
    devices.push({ slot, controller, kind, type: type ?? 'unspecified' })
  }
  return { devices, disks: devices.filter(d => d.kind === 'disk'), network, sharedFolders }
}

export async function readVmx(file: string) {
  checkVmx(file)
  let attrs: Attributes
  try {
    attrs = await metadata(file)
  } catch (error: any) {
    if (error instanceof Fault) throw error
    if (error.code === 'ENOENT') throw new Fault('VM_MISSING', 'VMX file does not exist.')
    throw new Fault('VM_INACCESSIBLE', 'VMX file is inaccessible.')
  }
  if (!attrs.size) throw new Fault('VM_INVALID', 'Empty VMX file.')
  const raw = attrs.get('uuid.bios') ?? ''
  const uuid = raw.replace(/[\s-]/g, '').toLowerCase()
  if (raw && !/^[a-f0-9]{32}$/.test(uuid)) throw new Fault('VM_INVALID', 'Malformed VM UUID.')
  const checkpoint = attrs.get('checkpoint.vmstate')
  let suspend: 'none' | 'present' | 'unverified' = 'none'
  if (checkpoint) {
    suspend = 'unverified'
    if (/^[^/\\:\x00-\x1f]+\.vmss$/i.test(checkpoint)) {
      try {
        const s = await lstat(path.join(path.dirname(file), checkpoint))
        if (s.isFile() && s.size > 0) suspend = 'present'
      } catch { /* A broken reference is a blocker, never evidence of shutdown. */ }
    } else if (/^[^/\\:\x00-\x1f]+\.vmsn$/i.test(checkpoint) &&
               /^true$/i.test(attrs.get('checkpoint.vmstate.readonly') ?? '')) {
      // Reverting a live snapshot may leave a read-only memory checkpoint until explicit resume.
      // A VMSN alone does not identify the current node. Bind it to the VMSD current UID.
      try {
        const sd = await metadata(file.replace(/\.vmx$/i, '.vmsd'))
        const uid = sd.get('snapshot.current')
        const nodes = Array.from(sd.keys()).filter(k => /^snapshot\d+\.uid$/.test(k))
        const current = nodes.filter(k => sd.get(k) === uid)
        const refs = nodes.filter(k => sd.get(k.replace(/\.uid$/, '.filename')) === checkpoint)
        const s = await lstat(path.join(path.dirname(file), checkpoint))
        if (uid && /^[1-9]\d*$/.test(uid) && current.length === 1 && refs.length === 1 && refs[0] === current[0]
            && Number(sd.get('snapshot.numsnapshots')) === nodes.length && s.isFile() && s.size > 0
            && /^false$/i.test(sd.get('snapshot.needconsolidate') ?? 'false')) suspend = 'present'
      } catch { /* Missing, stale or ambiguous snapshot pointer. Keep blocked. */ }
    }
  }
  return {
    uuid, name: attrs.get('displayname') || path.basename(file, path.extname(file)), suspend,
    guestOS: attrs.get('guestos') ?? null, firmware: attrs.get('firmware') ?? null,
    memoryMB: numberValue(attrs.get('memsize')), cpus: numberValue(attrs.get('numvcpus')),
    ...devices(attrs)
  }
}
