import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Engine } from '../dist/engine.js'
import { State } from '../dist/state.js'
import { Fault } from '../dist/common.js'
import { validate } from '../dist/config.js'
import { extract, risky } from '../dist/contracts.js'
import { metadata } from '../dist/workstation/vmx.js'
import { parseSerial } from '../dist/workstation/alpine.js'
import { fixture, args, fault } from './fleet-fixture.mjs'

const entry = { vmId: '_fleet', kind: 'fleet' }
const clients = ['manager', 'peer']
const template = 'alpine-virt-3.23.4'
const create = { vmId: '_fleet', action: 'vm.create', requestId: 'new-vm', ...args }

function setup(t) {
  const f = fixture(t)
  f.current = validate({ ...f.config, fleet: { root: f.root, clients } })
  const db = new State(':memory:')
  const engines = []
  const services = {
    load: () => f.current,
    replace(expected, updated) {
      assert.deepEqual(expected, f.current)
      if (f.rejectWrite) throw new Fault('CONFLICT', 'test registration conflict')
      f.current = validate(updated)
    },
    fleetRunner: f.runner,
    paths: async () => [],
    host: async (_cfg, _machine, op) => {
      if (op === 'running') return []
      if (op === 'status') return { powerState: 'powered_off' }
      assert.fail('unexpected host operation ' + op)
    }
  }
  f.engine = owner => {
    const engine = new Engine(services, db, owner)
    engines.push(engine)
    return engine
  }
  f.db = db
  f.manager = f.engine('manager')
  f.run = input => f.manager.invoke('run', input)
  f.inspect = input => f.manager.invoke('inspect', input)
  f.request = async () => ({ ...create, generation: (await f.inspect(entry)).generation })
  f.preview = async input => {
    let approvalId
    await assert.rejects(f.run(input), e => {
      if (e.code !== 'APPROVAL_REQUIRED') return false
      approvalId = e.details.approvalId
      return typeof approvalId === 'string'
    })
    return approvalId
  }
  f.approved = async input => {
    const approvalId = await f.preview(input)
    db.grant(approvalId)
    return { ...input, approvalId }
  }
  f.create = async () => f.run(await f.approved(await f.request()))
  f.machine = async vmId => ({ vmId, generation: (await f.inspect({ kind: 'status', vmId })).generation })
  t.after(async () => {
    for (const engine of engines) await engine.shutdown()
    db.close()
  })
  return f
}

test('fleet entry is opt-in, scoped to approved clients and separate from source machines', async t => {
  const f = setup(t)
  const allowed = f.current
  f.current = validate(f.config)
  await assert.rejects(f.inspect(entry), fault('FLEET_DISABLED'))
  f.current = allowed
  const outside = f.engine('outsider')
  await assert.rejects(outside.invoke('inspect', entry), fault('PERMISSION_DENIED'))
  const request = await f.request()
  await assert.rejects(outside.invoke('run', request), fault('PERMISSION_DENIED'))
  await assert.rejects(f.run({ ...request, generation: request.generation + 1 }), fault('STALE_GENERATION'))
  await assert.rejects(f.run({ vmId: '_fleet', action: 'vm.clone', generation: 1, requestId: 'bad', newId: 'copy' }),
    fault('VM_TARGET_REQUIRED'))
  await assert.rejects(f.manager.invoke('workflow', { action: 'plan', vmId: '_fleet', generation: 1, requestId: 'p',
    sessionId: 'unused', steps: [{ id: 'one', op: 'vm.create', ...args }] }), fault('WORKFLOW_ACTION_BLOCKED'))
  assert.equal(f.calls.length, 0)
  const result = await f.manager.invoke('find', { kind: 'operations', vmId: '_fleet', op: 'vm.create' })
  assert.equal(result.operations[0].approval, 'local')
  assert.equal(result.operations[0].permission, 'manage')
  assert.equal(result.operations[0].deadlineMs, 600000)
  assert.equal(result.operations[0].input.additionalProperties, false)
  const blocked = await f.manager.invoke('find', { kind: 'operations', vmId: '_fleet', op: 'vm.clone' })
  assert.equal(blocked.operations[0].reason, 'VM_TARGET_REQUIRED')
  assert.equal(blocked.operations[0].allowed, false)
})

test('install and fetch previews are separate and cannot use one another’s approval or change a target', async t => {
  const f = setup(t)
  const info = await f.inspect(entry)
  assert.ok(info.templates.some(item => item.template === template))
  const fetch = { vmId: '_fleet', generation: info.generation, action: 'iso.fetch', requestId: 'get-media', template }
  const install = { ...fetch, requestId: 'install', action: 'vm.install', newId: 'provisioned' }
  const a = await f.approved(fetch)
  const b = await f.approved(install)
  assert.equal(f.db.approval(a.approvalId).preview.template, template)
  assert.equal(f.db.approval(b.approvalId).preview.newId, 'provisioned')
  await assert.rejects(f.run({ ...install, approvalId: a.approvalId }), fault('APPROVAL_INVALID'))
  await assert.rejects(f.run({ ...fetch, approvalId: b.approvalId }), fault('APPROVAL_INVALID'))
  await assert.rejects(f.run({ ...b, newId: 'unapproved' }), fault('APPROVAL_INVALID'))
  assert.equal(f.calls.length, 0)
  assert.equal(existsSync(join(f.root, 'machines')), false)
})

test('serial discovery binds the installation nonce and guest IPv4 address to the host-only adapter', () => {
  const nonce = 'e'.repeat(32)
  const interfaces = { 'VMware Network Adapter VMnet1': [{ family: 'IPv4', address: '192.168.56.1', netmask: '255.255.255.0' }] }
  const publicKey = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 3)])
  const key = 'ssh-ed25519 ' + publicKey.toString('base64')
  const line = host => 'booting\r\nAVM1 ' + nonce + ' ' + host + ' ' + key + '\r\n'
  assert.deepEqual(parseSerial(line('192.168.56.8'), nonce, interfaces), { host: '192.168.56.8', key })
  assert.equal(parseSerial('incomplete', nonce, interfaces), undefined)
  for (const host of ['127.0.0.1', '192.168.56.0', '192.168.56.255', '192.168.56.1', '192.168.57.8', '192.168.56.499'])
    assert.throws(() => parseSerial(line(host), nonce, interfaces), fault('PAIRING_REQUIRED'))
  assert.throws(() => parseSerial(line('192.168.56.8'), 'c'.repeat(32), interfaces), fault('PAIRING_REQUIRED'))
  assert.throws(() => parseSerial(line('192.168.56.8'), nonce, { VMnet8: Object.values(interfaces)[0] }), fault('PAIRING_REQUIRED'))
})

test('fleet contracts deny host paths, executable overrides, unknown templates, malformed hardware and network options', () => {
  const check = (action, extra = {}) => extract('run', { action, vmId: '_fleet', generation: 1, requestId: 'once', ...extra })
  for (const [op, extra] of [
    ['vm.create', { ...args, newId: '_Fleet' }], ['vm.create', { ...args, newId: '../outside' }],
    ['vm.create', { ...args, diskGB: 2049 }], ['vm.create', { ...args, guestOS: 'linux"\nkey' }],
    ['vm.create', { ...args, serial: 'log.txt' }], ['vm.create', { ...args, vmrun: 'external' }],
    ['vm.create', { ...args, seedIso: 'C:\\seed.iso' }], ['vm.create', { ...args, segment: 'test' }],
    ['vm.clone', { newId: 'copy', linked: true }], ['vm.configure', {}], ['vm.configure', { cpus: 0 }],
    ['vm.configure', { memoryMB: 1025 }], ['vm.expand', { diskGB: 12, path: 'different.vmdk' }],
    ['vm.network', { network: 'lan' }], ['vm.network', { network: 'bridged' }],
    ['vm.network', { network: 'hostonly', index: 10 }], ['vm.network', { network: 'nat', segment: 'internal' }],
    ['iso.mount', { iso: '../cd.iso' }], ['iso.mount', { iso: 'D:\\other.iso' }],
    ['iso.eject', { slot: 2 }], ['iso.fetch', { template, url: 'https://invalid.example/' }],
    ['iso.fetch', { template: 'external' }], ['vm.install', { template, newId: 'lab', script: 'user script' }]
  ]) assert.throws(() => check(op, extra), fault('INVALID_ARGUMENT'), op)
  for (const [op, extra] of [
    ['vm.create', args], ['vm.clone', { newId: 'copy' }], ['vm.configure', { cpus: 4 }], ['vm.expand', { diskGB: 16 }],
    ['vm.network', { network: 'lan', segment: 'group', index: 9 }], ['iso.mount', { iso: 'data.iso', slot: 1 }],
    ['iso.eject', { slot: 'all' }], ['iso.fetch', { template }], ['vm.install', { template, newId: 'new' }]
  ]) {
    const parsed = check(op, extra)
    assert.equal(parsed.def.permission, 'manage')
    assert.equal(parsed.def.session, false)
    assert.equal(risky(op, parsed.a), true)
  }
})

test('create grants bind the exact request and owner, auto-register safely, and replay only the receipt', async t => {
  const f = setup(t)
  const request = await f.request()
  const approvalId = await f.preview(request)
  const approval = f.db.approval(approvalId)
  assert.equal(approval.vmId, '_fleet')
  assert.equal(approval.preview.newId, args.newId)
  assert.equal(approval.preview.diskGB, args.diskGB)
  assert.deepEqual(approval.preview.clients, clients)
  const signed = { ...request, approvalId }
  await assert.rejects(f.run(signed), fault('APPROVAL_INVALID'))
  f.db.grant(approvalId)
  const peer = f.engine('peer')
  await assert.rejects(peer.invoke('run', signed), fault('APPROVAL_INVALID'))
  await assert.rejects(f.run({ ...signed, diskGB: 32 }), fault('APPROVAL_INVALID'))
  assert.equal(f.calls.length, 0)
  const created = await f.run(signed)
  assert.equal(created.phase, 'verified')
  assert.equal(created.newId, 'lab')
  assert.equal(created.vmId, '_fleet')
  assert.throws(() => f.db.approval(approvalId), fault('APPROVAL_INVALID'))
  assert.equal(f.current.machines.length, 1)
  const [m] = f.current.machines
  assert.equal(m.vmx, f.vmx)
  assert.match(m.uuid, /^[\da-f]{32}$/)
  assert.equal(m.profile, undefined)
  assert.equal(m.guestBinding, undefined)
  assert.deepEqual(Object.keys(m.grants).sort(), clients)
  for (const client of clients) assert.deepEqual([...m.grants[client]].sort(), ['inspect', 'manage', 'power', 'snapshot'])
  const lookup = { kind: 'operation', vmId: '_fleet', operationId: created.operationId }
  const receipt = await f.inspect(lookup)
  assert.equal(receipt.phase, 'verified')
  assert.equal(receipt.summary.newId, 'lab')
  await assert.rejects(peer.invoke('inspect', lookup), fault('NOT_FOUND'))
  const replay = await f.run(signed)
  assert.equal(replay.replayed, true)
  assert.equal(replay.operationId, created.operationId)
  assert.equal(f.calls.filter(cmd => cmd[1] === '-c').length, 1)
  await assert.rejects(f.run({ ...signed, newId: 'different' }), fault('REQUEST_CONFLICT'))
})

test('source changes require both permissions, clone receives a distinct registration, and ISO changes require fresh grants', async t => {
  const f = setup(t)
  await f.create()
  const src = await f.machine('lab')
  const clone = { ...src, action: 'vm.clone', requestId: 'copy-vm', newId: 'copy' }
  await assert.rejects(f.run({ ...create, ...src }), fault('VM_TARGET_REQUIRED'))
  await assert.rejects(f.inspect({ kind: 'fleet', vmId: 'lab' }), fault('VM_TARGET_REQUIRED'))
  await f.run(await f.approved(clone))
  const [m, copy] = f.current.machines
  assert.equal(copy.vmId, 'copy')
  assert.notEqual(copy.uuid, m.uuid)
  assert.equal(copy.vmx, join(f.root, 'machines', 'copy', 'copy.vmx'))
  assert.equal(copy.profile, undefined)
  assert.equal(f.calls.filter(cmd => cmd.includes('clone')).length, 1)
  const network = { ...await f.machine('lab'), action: 'vm.network', requestId: 'network', network: 'hostonly' }
  const granted = await f.approved(network)
  await assert.rejects(f.run({ ...granted, network: 'nat' }), fault('APPROVAL_INVALID'))
  await f.run(granted)
  assert.equal((await metadata(f.vmx)).get('ethernet0.connectiontype'), 'hostonly')
  const mount = { ...await f.machine('lab'), action: 'iso.mount', requestId: 'mount', iso: 'install.iso' }
  await assert.rejects(f.run({ ...mount, approvalId: granted.approvalId }), fault('APPROVAL_INVALID'))
  assert.deepEqual((await f.run(await f.approved(mount))).opticalSlots, [0])
  const eject = { ...await f.machine('lab'), action: 'iso.eject', requestId: 'eject', slot: 'all' }
  assert.deepEqual((await f.run(await f.approved(eject))).opticalSlots, [])
  m.grants.outsider = ['inspect', 'manage']
  m.grants.peer = ['inspect']
  for (const owner of ['outsider', 'peer']) await assert.rejects(f.engine(owner).invoke('run', network), fault('PERMISSION_DENIED'))
})

test('fleet policy changes invalidate an already granted approval before any provider call', async t => {
  const f = setup(t)
  const signed = await f.approved(await f.request())
  f.current = validate({ ...f.current, fleet: { root: f.root, clients: ['manager'] } })
  await assert.rejects(f.run(signed), fault('STALE_GENERATION'))
  assert.throws(() => f.db.approval(signed.approvalId), fault('APPROVAL_INVALID'))
  assert.equal(f.calls.length, 0)
})

test('failed registration after dispatch is not replayable and freezes the management entry', async t => {
  const f = setup(t)
  const signed = await f.approved(await f.request())
  f.rejectWrite = true
  let operationId
  await assert.rejects(f.run(signed), e => {
    operationId = e.details.operationId
    return e.code === 'EFFECT_UNVERIFIED' && e.details.retryable === false
  })
  assert.equal(existsSync(f.vmx), true)
  assert.equal(f.current.machines.length, 0)
  assert.equal((await f.inspect(entry)).frozen, operationId)
  assert.equal((await f.inspect({ kind: 'operation', vmId: '_fleet', operationId })).phase, 'unknown')
  await assert.rejects(f.run(signed), fault('REPLAY_BLOCKED'))
  assert.equal(f.calls.filter(cmd => cmd[1] === '-c').length, 1)
})
