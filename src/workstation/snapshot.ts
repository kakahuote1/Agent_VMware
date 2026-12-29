import { createHash } from 'node:crypto'
import { Fault } from '../common.js'
import { metadata, type Attributes } from './vmx.js'

/** vmrun's flat list is an independent witness. The hierarchy and UIDs come from VMSD. */
export function snapshotList(text: string) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const header = lines.shift()?.match(/^\s*(?:Total snapshots|快照总数|快照总计)\s*[:：]\s*(\d+)\s*$/i)
  while (lines.length && lines.at(-1) === '') lines.pop()
  if (!header || lines.length !== Number(header[1]) || lines.some(line => !line || line.includes('\uFFFD')))
    throw new Fault('SNAPSHOT_LIST_INCOMPLETE', 'Unrecognized or partial snapshot list.')
  return lines
}

const fold = (name: string) => name.trim().normalize('NFKC').toLowerCase()
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const purposes = new Set(['before_risky_change', 'before_untrusted_execution', 'before_toolchain_change',
  'recovery_checkpoint', 'rollback_recovery'])
const validUid = (id: string) => /^[1-9]\d{0,15}$/.test(id)

export interface Snapshot {
  id: string
  name: string
  parentId: string | null
  path: string[]
  protected: boolean
  identity: string
}

function buildTree(data: Attributes, protectedNames: Set<string>) {
  const blockers: string[] = []
  const count = data.get('snapshot.numsnapshots') ?? ''
  if (!/^\d+$/.test(count)) blockers.push('SNAPSHOT_COUNT_UNKNOWN')
  const consolidate = data.get('snapshot.needconsolidate')
  if (consolidate !== undefined && !/^false$/i.test(consolidate)) blockers.push('SNAPSHOT_NEEDS_CONSOLIDATION')
  const nodes = new Map<string, Snapshot>()
  const indices = new Set<string>()
  for (const key of data.keys()) {
    const index = /^(snapshot\d+)\./.exec(key)
    if (index) indices.add(index[1])
  }
  if (indices.size > 4096) throw new Fault('SNAPSHOT_TREE_LIMIT', 'Snapshot tree exceeds the safety limit.')
  for (const index of indices) {
    const get = (key: string) => data.get(index + '.' + key)
    const id = get('uid') ?? ''
    const parent = get('parent')
    const parentId = !parent || parent === '0' || parent === '-1' ? null : parent
    const name = get('displayname')
    if (!name || !validUid(id) || nodes.has(id) || /[\x00-\x1f]/.test(name)) {
      blockers.push('SNAPSHOT_NODE_INVALID')
      continue
    }
    const identity = digest([id, name, get('filename'), get('createtimehigh'), get('createtimelow')])
    nodes.set(id, { id, name, parentId, identity, path: [], protected: protectedNames.has(fold(name)) })
  }
  if (Number(count) !== nodes.size || indices.size !== nodes.size) blockers.push('SNAPSHOT_TREE_METADATA_MISMATCH')
  const pointer = data.get('snapshot.current')
  const currentId = !pointer || pointer === '0' || pointer === '-1' ? null : pointer
  if (currentId ? !nodes.has(currentId) : nodes.size > 0) blockers.push('SNAPSHOT_CURRENT_UNKNOWN')
  let pathBytes = 0
  for (const node of nodes.values()) {
    let cursor: Snapshot | undefined = node
    const seen = new Set<string>()
    while (cursor) {
      if (seen.has(cursor.id) || seen.size >= 128) {
        blockers.push('SNAPSHOT_INVALID_ANCESTRY')
        break
      }
      seen.add(cursor.id)
      pathBytes += Buffer.byteLength(cursor.name)
      if (pathBytes > 1024 * 1024)
        throw new Fault('SNAPSHOT_TREE_LIMIT', 'Expanded snapshot paths exceed the safety limit.')
      node.path.unshift(cursor.name)
      if (!cursor.parentId) break
      cursor = nodes.get(cursor.parentId)
      if (!cursor) blockers.push('SNAPSHOT_PARENT_MISSING')
    }
  }
  const ordered = [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'))
  return { nodes: ordered, currentId, treeVersion: digest([currentId, ordered]), blockers }
}

/** VMware UI and older clients do not participate in the MCP lease. Inspect the on-disk
 * tree once more after the final power check, before consuming any approval. */
export async function assertTreeUnchanged(vmx: string, version: string, extraProtected: string[]) {
  try {
    const data = await metadata(vmx.replace(/\.vmx$/i, '.vmsd'))
    const latest = buildTree(data, new Set(['REcomplete', ...extraProtected].map(fold)))
    if (!latest.blockers.length && latest.treeVersion === version) return
  } catch { /* Disappearing or unreadable metadata also invalidates the proof. */ }
  throw new Fault('SNAPSHOT_STALE', 'Snapshot metadata changed during final power verification.')
}

export type SnapshotPower = {
  powerState: string
  running: boolean | null
  evidence: Record<string, unknown>
}

export async function inspectTree(
  vmx: string,
  power: SnapshotPower,
  flatList: () => Promise<string[]>,
  extraProtected: string[]
) {
  const blockers: string[] = []
  const protectedNames = new Set(['REcomplete', ...extraProtected].map(fold))
  let flat: string[] | null = null
  try { flat = await flatList() } catch (err) {
    blockers.push(err instanceof Fault ? err.code : 'SNAPSHOT_LIST_FAILED')
  }
  let tree
  try {
    const attrs = await metadata(vmx.replace(/\.vmx$/i, '.vmsd'))
    if (!attrs.size) blockers.push('SNAPSHOT_METADATA_MISSING')
    tree = buildTree(attrs, protectedNames)
    blockers.push(...tree.blockers)
  } catch (err: any) {
    blockers.push(err.code === 'ENOENT' ? 'SNAPSHOT_METADATA_MISSING' : 'SNAPSHOT_METADATA_UNREADABLE')
  }
  if (flat && tree) {
    const names = tree.nodes.map(n => n.name).sort()
    const reported = flat.slice().sort()
    if (names.length !== reported.length || names.some((s, i) => s !== reported[i])) {
      blockers.push('SNAPSHOT_LIST_MISMATCH')
    }
  }
  const chainConsistent = blockers.length === 0
  if (power.powerState === 'suspended') blockers.push('VM_SUSPENDED')
  else if (power.powerState === 'paused') blockers.push('VM_PAUSED')
  else if (!['running', 'powered_off'].includes(power.powerState)) blockers.push('SNAPSHOT_POWER_UNVERIFIED')
  const deleteBlockers = [...blockers]
  if (power.powerState !== 'powered_off') deleteBlockers.push('POWERED_OFF_PROOF_REQUIRED')
  return {
    ...power, state: blockers.length ? 'blocked' : 'stable', chainConsistent,
    blockers: [...new Set(blockers)], deleteBlockers: [...new Set(deleteBlockers)],
    capabilities: { create: !blockers.length, revert: !blockers.length && !!tree?.nodes.length,
      delete: !deleteBlockers.length && !!tree?.nodes.some(n => !n.protected) },
    nodes: tree?.nodes ?? [], currentId: tree?.currentId ?? null, treeVersion: tree?.treeVersion ?? null,
    flatNames: flat,
    guidance: blockers.includes('SNAPSHOT_METADATA_MISSING')
      ? 'Metadata unavailable. Confirm the VM has no existing snapshots or consolidation work in Workstation. Establish the initial chain manually and refresh. Never fabricate VMSD.'
      : undefined
  }
}

type Tree = Awaited<ReturnType<typeof inspectTree>>
type Args = Record<string, any>
type Plan = { name: string; nodeId: string | null; treeVersion: string; path: string[]; protected: boolean }

export function planSnapshot(op: string, args: Args, tree: Tree, extraProtected: string[]): Plan {
  const deletion = op === 'snapshot.delete' || op === 'snapshot.prepare_delete'
  const name = args.name
  if (typeof name !== 'string' || !name || name.trim() !== name || name.length > 96 ||
      !/^[\p{L}\p{N}\p{M}_. -]+$/u.test(name) || name === '.' || name === '..')
    throw new Fault('SNAPSHOT_NAME_INVALID', 'A single exact, unambiguous snapshot name is required.')
  if (args.recursive !== undefined || args.andDeleteChildren !== undefined || args.mode !== undefined)
    throw new Fault('SNAPSHOT_OPTION_DENIED', 'Recursive or alternate snapshot modes are not supported.')
  const protectedName = ['REcomplete', ...extraProtected].some(p => fold(name) === fold(p))
  if (protectedName && op !== 'snapshot.revert')
    throw new Fault('SNAPSHOT_PROTECTED', 'Protected baselines cannot be created or deleted.')
  if (!deletion && (!purposes.has(args.purpose) ||
      [args.necessity, args.changeTarget, args.recoveryTarget].some(value =>
        typeof value !== 'string' || !value.trim() || value.length > 1024))) {
    throw new Fault('SNAPSHOT_NECESSITY_REQUIRED', 'Specify a supported purpose, necessity, changeTarget and recoveryTarget.')
  }
  const blockers = deletion ? tree.deleteBlockers : tree.blockers
  if (blockers.length || !tree.treeVersion) {
    throw new Fault('SNAPSHOT_BLOCKED', 'Snapshot preconditions are not verified.', { blockers, guidance: tree.guidance })
  }
  const matches = tree.nodes.filter(n => fold(n.name) === fold(name))
  if (op === 'snapshot.create') {
    if (matches.length) throw new Fault('SNAPSHOT_NAME_CONFLICT', 'This snapshot name already exists.')
    return { name, nodeId: null, treeVersion: tree.treeVersion, path: [name], protected: false }
  }
  if (matches.length !== 1 || matches[0].name !== name)
    throw new Fault('SNAPSHOT_AMBIGUOUS', 'vmrun must resolve a single exact snapshot name.')
  const node = matches[0]
  if (op !== 'snapshot.prepare_delete' && (args.nodeId !== node.id || args.treeVersion !== tree.treeVersion))
    throw new Fault('SNAPSHOT_STALE', 'Snapshot identity or tree version changed. Obtain a new preview.')
  return { name, nodeId: node.id, treeVersion: tree.treeVersion, path: node.path, protected: node.protected }
}

/** Never infer success from exit code, unchanged counts or a snapshot with the same label. */
export function verifiedTransition(op: string, plan: Plan, before: Tree, after: Tree) {
  if (!after.chainConsistent || !after.treeVersion ||
      ['unknown', 'missing', 'inaccessible', 'not_listed'].includes(after.powerState)) return false
  const old = new Map(before.nodes.map(n => [n.id, n]))
  const current = new Map(after.nodes.map(n => [n.id, n]))
  const created = after.nodes.filter(n => !old.has(n.id))
  const deleting = op === 'snapshot.delete'
  const target = plan.nodeId ? old.get(plan.nodeId) : undefined
  for (const [id, prior] of old) {
    const result = current.get(id)
    if (deleting && id === plan.nodeId) {
      if (result) return false
      continue
    }
    const expectedParent = deleting && prior.parentId === plan.nodeId ? target?.parentId : prior.parentId
    if (result?.identity !== prior.identity || result?.parentId !== expectedParent) return false
  }
  if (op === 'snapshot.create') return created.length === 1 && created[0].name === plan.name &&
    created[0].parentId === before.currentId && after.currentId === created[0].id &&
    before.powerState === after.powerState
  if (created.length !== 0 || !target) return false
  if (deleting) return after.powerState === 'powered_off' && after.currentId ===
    (before.currentId === plan.nodeId ? target.parentId : before.currentId)
  // Unchanged pointer cannot prove restoration; never auto-boot to test it.
  return op === 'snapshot.revert' && after.currentId === plan.nodeId && before.currentId !== after.currentId
}
