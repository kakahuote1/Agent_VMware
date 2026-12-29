import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Fault } from '../dist/common.js'
import { inventory, parseRunning, readVmx, Workstation, restProbe, vmcliProbe } from '../dist/workstation/index.js'

const fault = code => e => e.code === code
const ctx = (overrides = {}) => ({ deadline: Date.now() + 5000, ...overrides })
const basic = 'uuid.bios = "56 4d 00 00 00 00 11 11-22 22 33 33 44 44 55 55"\ndisplayName = "Lab"\n'
const need = { purpose: 'before_toolchain_change', changeTarget: 'compilers', recoveryTarget: 'before update',
  necessity: 'Protect output of the latest integration test before installing the new compiler.' }
function lab(t) {
  const root = resolve('tmp')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'VM 测试-'))
  t.after(() => {
    assert.equal(dirname(dir), root)
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const vmx = join(dir, 'test.vmx')
  const vmsd = join(dir, 'test.vmsd')
  const vmss = join(dir, 'test.vmss')
  const calls = []
  const fixture = { dir, vmx, vmsd, vmss, calls, state: 'running', bootId: 'a', names: [], outputs: {} }
  fixture.config = (text = '') => writeFileSync(vmx, basic + text)
  fixture.config()
  fixture.chain = (nodes = [[1, 'base']], current = 1, extra = '') => {
    fixture.names = nodes.map(n => n[1])
    const lines = ['snapshot.numSnapshots = "' + nodes.length + '"', 'snapshot.current = "' + current + '"']
    nodes.forEach(([id, name, parent, time = 100], i) => {
      const key = 'snapshot' + i + '.'
      lines.push(key + 'uid = "' + id + '"', key + 'displayName = "' + name + '"',
        key + 'createTimeLow = "' + time + '"')
      if (parent) lines.push(key + 'parent = "' + parent + '"')
    })
    writeFileSync(vmsd, [...lines, extra].join('\n'))
  }
  fixture.chain()
  const probe = async () => ({ state: fixture.state, source: 'test-probe', bootId: fixture.bootId })
  const runner = async (exe, argv, context, options) => {
    assert.equal(exe, 'fake-vmrun')
    assert.deepEqual(argv.slice(0, 2), ['-T', 'ws'])
    assert.equal(options.decodeVmrun, true)
    const [verb, ...args] = argv.slice(2)
    if (verb !== 'list') assert.equal(args[0], vmx)
    calls.push({ verb, args, deadline: context.deadline })
    const listed = ['running', 'paused'].includes(fixture.state)
    const commands = {
      list: 'Total running VMs: ' + (listed ? '1\r\n' + vmx : '0') + '\r\n',
      listSnapshots: ['Total snapshots: ' + fixture.names.length, ...fixture.names, ''].join('\r\n')
    }
    const response = fixture.outputs[verb] ?? commands[verb] ?? ''
    const result = typeof response === 'function' ? await response(args) : response
    const stdout = typeof result === 'string' ? result : ''
    return { stdout, code: 0, stderr: '', stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: 0, truncated: false, ...(typeof result === 'object' ? result : {}) }
  }
  fixture.runner = runner
  fixture.workstation = (independent = false) =>
    new Workstation('fake-vmrun', runner, { probe: independent ? probe : null, protectedNames: ['baseline'] })
  fixture.call = (op, args = {}, context = ctx(), independent = false) =>
    fixture.workstation(independent).call(vmx, op, args, context)
  fixture.trusted = (op, args = {}, context = ctx()) => fixture.call(op, args, context, true)
  return fixture
}

test('V05 restored read-only VMSN must match the exact current snapshot before resume', async t => {
  const f=lab(t)
  const checkpoint='checkpoint.vmState = "scratch-Snapshot1.vmsn"\n'
  f.config(checkpoint+'checkpoint.vmState.readOnly = "TRUE"\n')
  const refs='snapshot0.filename = "scratch-Snapshot1.vmsn"\nsnapshot1.filename = "scratch-Snapshot2.vmsn"\n'
  const nodes=[[1,'base'],[2,'next',1]]
  f.chain(nodes,1,refs)
  const state=async ()=>(await readVmx(f.vmx)).suspend
  assert.equal(await state(),'unverified')
  writeFileSync(join(f.dir,'scratch-Snapshot1.vmsn'),'memory checkpoint')
  assert.equal(await state(),'present')
  f.chain(nodes,2,refs)
  assert.equal(await state(),'unverified')
  f.chain(nodes,1,refs.replace('Snapshot2','Snapshot1'))
  assert.equal(await state(),'unverified')
  f.chain(nodes,1,refs)
  f.config(checkpoint)
  assert.equal(await state(),'unverified')
})
test('V01 missing or nonlocal VMX cannot reach the runner, including power and delete', async t => {
  const f = lab(t)
  for (const path of [undefined, '', 'relative.vmx', '//server/share/VM.vmx', f.vmsd]) {
    for (const op of ['power.stop', 'power.reset', 'snapshot.delete']) {
      await assert.rejects(f.workstation().call(path, op, {}, ctx()), fault('VM_TARGET_REQUIRED'))
    }
  }
  assert.equal(f.calls.length, 0)
})

test('V02 inventory decodes GBK and keeps offline paths, empties and duplicates handled', async t => {
  const f = lab(t)
  const inv = join(f.dir, 'inventory.vmls')
  const base = process.platform === 'win32' ? 'D:\\Lab\\' : '/lab/'
  const record = Buffer.concat([Buffer.from('vmlist1.config = "' + base), Buffer.from('d6d0cec4', 'hex'),
    Buffer.from('.vmx"\n')])
  writeFileSync(inv, Buffer.concat([Buffer.from('.encoding = "GBK"\nvmlist0.config = ""\n'), record,
    Buffer.from(record.toString('latin1').replace('list1', 'list2'), 'latin1'),
    Buffer.from('vmlist3.config = "' + base + 'missing.vmx"\n')]))
  assert.deepEqual(await inventory(inv), [base + '中文.vmx', base + 'missing.vmx'])
  unlinkSync(f.vmx)
  assert.equal((await f.call('status')).powerState, 'missing')
  assert.equal(f.calls.length, 0)
  await assert.rejects(readVmx(f.vmx), fault('VM_MISSING'))
})

test('V02 complete running list required even when matching path appears', async t => {
  const f = lab(t)
  assert.deepEqual(parseRunning('正在运行的虚拟机总数：1\n' + f.vmx), [f.vmx])
  for (const list of ['', 'Total running VMs: 2\n' + f.vmx, 'Total running VMs: 0\nextra', { truncated: true }]) {
    f.outputs.list = list
    const result = await f.call('status')
    assert.equal(result.powerState, 'unknown')
    assert.equal(result.running, null)
  }
  f.outputs.list = { code: 1 }
  await assert.rejects(f.call('running'), fault('VMRUN_FAILED'))
})

test('V03 absent from list, conflicting proof, retained locks and suspended VM all block deletion', async t => {
  const f = lab(t)
  f.state = 'powered_off'
  assert.equal((await f.call('status')).powerState, 'not_listed')
  const op = 'snapshot.prepare_delete'
  await assert.rejects(f.call(op, { name: 'base' }), fault('SNAPSHOT_BLOCKED'))
  f.outputs.list = 'Total running VMs: 1\n' + f.vmx
  assert.equal((await f.trusted('status')).powerState, 'unknown')
  delete f.outputs.list
  writeFileSync(f.vmx + '.lck', 'lock')
  await assert.rejects(f.trusted(op, { name: 'base' }), fault('SNAPSHOT_BLOCKED'))
  unlinkSync(f.vmx + '.lck')
  f.config('checkpoint.vmState = "test.vmss"')
  assert.equal((await f.call('status')).powerState, 'unknown')
  writeFileSync(f.vmss, 'state')
  assert.equal((await f.call('status')).powerState, 'suspended')
  assert.ok((await f.call('snapshot.health')).blockers.includes('VM_SUSPENDED'))
  await assert.rejects(f.trusted(op, { name: 'base' }), fault('SNAPSHOT_BLOCKED'))
  assert.equal(f.calls.some(x => x.verb === 'deleteSnapshot'), false)
})

function cliResponse(state, extra = {}) {
  const stdout = JSON.stringify({ PowerState: state, cleanShutdown: true, isGuestRebooted: false,
    isSoftReset: false, powerTypeForPowerOff: 'soft', powerTypeForPowerOn: 'soft',
    powerTypeForReset: 'soft', powerTypeForSuspend: 'soft' }) + '\r\n'
  return { code: 0, stdout, stdoutBytes: Buffer.byteLength(stdout), stderr: '', stderrBytes: 0, truncated: false, ...extra }
}

test('V03 vmcli is a fixed local read-only query with a bounded deadline and exact VMX argument', async t => {
  const f = lab(t)
  const cmd = join(f.dir, 'vmcli.exe')
  const calls = []
  const context = ctx({ deadline: Date.now() + 60000 })
  const probe = vmcliProbe(cmd, async (exe, argv, scope, opts) => {
    calls.push({ exe, argv })
    assert.ok(scope.deadline <= context.deadline && scope.deadline <= Date.now() + 5000)
    assert.equal(opts.maxBytes, 65536)
    return cliResponse('suspended')
  })
  assert.deepEqual(await probe(f.vmx, context), { state: 'suspended', source: 'vmcli' })
  assert.deepEqual(calls, [{ exe: cmd, argv: [f.vmx, 'Power', 'query', '-f', 'json'] }])
  await assert.rejects(probe('relative.vmx', context), fault('VM_TARGET_REQUIRED'))
  await assert.rejects(probe(f.vmx, ctx({ deadline: 0 })), fault('TIMEOUT'))
  await assert.rejects(probe(f.vmx, ctx({ signal: AbortSignal.abort() })), fault('CANCELLED'))
  for (const path of ['vmcli.exe', join(f.dir, 'other.exe'), '\\\\share\\vmcli.exe']) {
    const forbidden = vmcliProbe(path, async () => { calls.push('unexpected') })
    await assert.rejects(forbidden(f.vmx, ctx()), fault('POWER_PROBE_FAILED'))
  }
  assert.equal(calls.length, 1)
  const controller = new AbortController()
  const short = ctx({ signal: controller.signal, deadline: Date.now() + 2000 })
  const cancelled = vmcliProbe(cmd, async (exe, argv, scope) => {
    assert.equal(scope.signal, short.signal)
    assert.equal(scope.deadline, short.deadline)
    controller.abort()
    return cliResponse('on')
  })
  await assert.rejects(cancelled(f.vmx, short), fault('CANCELLED'))
})

test('V03 vmcli rejects missing, conflicting, malformed, partial or ambiguous power results', async t => {
  const f = lab(t), cmd = join(f.dir, 'vmcli.exe')
  for (const broken of [
    { code: 1 }, { truncated: true }, { stderr: 'error' }, { stdout: '{"cleanShutdown":true}' },
    { stdout: '{"PowerState":"suspended","PowerState":"paused"}' }, { stdout: '[{"PowerState":"paused"}]' },
    { stdout: '{"PowerState":"on","Power\\u0053tate":"off"}' }, { stdout: '\uFFFD{"PowerState":"on"}' },
    { stdout: '{"PowerState":"on","power_state":"off"}' }, { stdout: '{"PowerState":"on","errorCode":1}' },
    { stdout: '{"PowerState":"paused"}\nwarning' }, { stdout: 'null' }, { stdout: '{"PowerState":"off","error":"failed"}' },
    { stdout: '{"PowerState":false}' }, { stdout: '{"PowerState":"suspending"}' }, { stdout: '{}' }
  ]) {
    const probe = vmcliProbe(cmd, async () => cliResponse('suspended', broken))
    await assert.rejects(probe(f.vmx, ctx()), fault('POWER_PROBE_FAILED'))
  }
})

function cliLab(t, env = {}, options = {}) {
  const f = lab(t)
  const cmd = join(f.dir, 'vmcli.exe')
  const states = { running: 'on', powered_off: 'off', suspended: 'suspended', paused: 'on' }
  f.queries = 0
  const run = async (exe, ...args) => {
    if (exe === resolve('dist/vix-power.exe')) {
      assert.deepEqual(args[0], ['--query-local', cmd, f.vmx])
      const powerState = f.state === 'paused' ? 'paused' : 'running'
      const flags = typeof f.vix === 'function' ? f.vix(args[1]) : f.vix
      return cliResponse(null, { stdout: JSON.stringify({ powerFlags: powerState === 'paused' ? 520 : 8, powerState }), ...flags })
    }
    if (exe !== cmd) return f.runner(exe, ...args)
    f.queries++
    assert.deepEqual(args[0], [f.vmx, 'Power', 'query', '-f', 'json'])
    return cliResponse(f.cliState ?? states[f.state], f.query?.(args[1]))
  }
  // The constructor is synchronous. Never use the host's real credentials or endpoint in this fixture.
  const original = process.env
  try {
    process.env = env
    const driver = new Workstation('fake-vmrun', run, { vmcli: cmd, ...options })
    f.call = (op, args = {}, context = ctx()) => driver.call(f.vmx, op, args, context)
  } finally { process.env = original }
  return f
}

test('V03 vmcli and VIX use separate stage budgets under one deadline', async t => {
  const f = cliLab(t), outer = ctx({deadline:Date.now()+30000})
  let first, second
  f.query = scope => { first = scope.deadline }
  f.vix = scope => { second = scope.deadline }
  const result = await f.call('status',{},outer)
  assert.equal(result.powerState,'running')
  assert.ok(second >= first + 500 && second <= outer.deadline)
  assert.ok(f.calls[0].deadline < outer.deadline)
  assert.equal(result.evidence.attempts,1)
  assert.equal(result.evidence.firstFailure,undefined)
})

test('V03 one watchdog timeout takes one fresh complete sample and preserves evidence', async t => {
  const f = cliLab(t)
  f.vix = () => f.queries===1 ? {code:124,stdout:''} : {}
  const result = await f.call('status')
  assert.equal(result.powerState,'running')
  assert.equal(result.evidence.attempts,2)
  assert.equal(result.evidence.firstFailure.stage,'vix')
  assert.equal(result.evidence.firstFailure.blocker,'TIMEOUT')
  assert.equal(result.evidence.firstFailure.exitCode,124)
  assert.equal(result.evidence.blocker,undefined)
  assert.deepEqual(f.calls.map(c=>c.verb),['list','list'])
  assert.equal(f.queries,2)
})

test('V03 repeated probe timeout is bounded, redacted and never falls back to the VM list', async t => {
  const f = cliLab(t)
  f.query = () => { throw new Fault('TIMEOUT','hidden argv',{secret:'hidden'}) }
  const r=await f.call('status')
  assert.equal(r.powerState,'unknown')
  assert.equal(r.evidence.listed,true)
  assert.equal(r.evidence.stage,'vmcli')
  assert.equal(r.evidence.firstFailure.stage,'vmcli')
  assert.doesNotMatch(JSON.stringify(r),/hidden|secret/)
  assert.equal(f.queries,2)
  const short=await f.call('status',{},ctx({deadline:Date.now()+500}))
  assert.equal(short.evidence.attempts,1)
  await assert.rejects(f.call('power.suspend'),fault('POWER_PRECONDITION'))
  assert.equal(f.queries,4)
  assert.ok(f.calls.every(c=>c.verb==='list'))
})

test('V03 vmrun timeout rechecks identity, cancellation and fresh list before a second probe', async t => {
  const f=cliLab(t)
  f.outputs.list=()=>{if(f.calls.length===1)throw new Fault('TIMEOUT','slow');return 'Total running VMs: 1\n'+f.vmx}
  const ok=await f.call('status')
  assert.equal(ok.powerState,'running')
  assert.equal(ok.evidence.firstFailure.stage,'vmrun.list')
  const controller=new AbortController()
  f.outputs.list=()=>{controller.abort();throw new Fault('TIMEOUT','slow')}
  await assert.rejects(f.call('status',{},ctx({signal:controller.signal})),fault('CANCELLED'))
  f.outputs.list=()=>{writeFileSync(f.vmx,basic.replace('55 55','55 54'));throw new Fault('TIMEOUT','slow')}
  await assert.rejects(f.call('status'),fault('IDENTITY_CHANGED'))
  assert.equal(f.calls.length,4)
  assert.equal(f.queries,1)
})

test('V03 hard failures, conflicting evidence and untrusted VIX output never trigger retries', async t=>{
  const f=cliLab(t)
  f.vix={code:3,stderr:'failure'}
  const fail=await f.call('status')
  assert.equal(fail.evidence.stage,'vix')
  assert.equal(fail.evidence.exitCode,3)
  assert.equal(fail.evidence.attempts,1)
  f.cliState='off'
  assert.equal((await f.call('status')).evidence.blocker,'POWER_CONFLICT')
  f.outputs.list='Total running VMs: 1\n'
  assert.equal((await f.call('status')).evidence.blocker,'RUNNING_LIST_INCOMPLETE')
  assert.equal(f.calls.length,3)
  assert.equal(f.queries,2)
})

test('V03 vmcli cannot override explicit REST or an injected provider, even after validation fails', async t => {
  for (const env of [{ AGENT_VMWARE_REST_URL: 'http://127.0.0.1' }, { AGENT_VMWARE_REST_AUTH: '' }]) {
    const f = cliLab(t, env)
    const result = await f.call('status')
    assert.equal(result.powerState, 'unknown')
    assert.equal(result.evidence.blocker, 'POWER_PROBE_FAILED')
    assert.equal(f.queries, 0)
  }
  const injected = cliLab(t, {}, { probe: async () => ({ source: 'other', state: 'paused' }) })
  assert.equal((await injected.call('status')).powerState, 'paused')
  assert.equal(injected.queries, 0)
  const disabled = cliLab(t, {}, { probe: null })
  assert.equal((await disabled.call('status')).evidence.pauseDistinguished, false)
  assert.equal(disabled.queries, 0)
})

test('V03/V11 vmcli reconciles power states with the VM list and local checkpoint', async t => {
  const f = cliLab(t)
  const status = await f.call('status', { vmcli: 'ignored.exe' })
  assert.equal(status.powerState, 'running')
  assert.equal(status.evidence.source, 'vmrun+vmx+vmcli+vix')
  assert.equal(status.evidence.pauseDistinguished, true)
  assert.equal(status.evidence.bootId, undefined)
  f.cliState = 'off'
  assert.equal((await f.call('status')).evidence.blocker, 'POWER_CONFLICT')
  f.cliState = 'pending'
  await assert.rejects(f.call('power.pause'), fault('POWER_PRECONDITION'))
  assert.equal(f.calls.some(c => c.verb === 'pause'), false)
  delete f.cliState
  f.outputs.pause = () => { f.state = 'paused' }
  f.outputs.unpause = () => { f.state = 'running' }
  assert.equal((await f.call('power.pause')).powerState, 'paused')
  assert.equal((await f.call('power.unpause')).powerState, 'running')
  f.state = 'suspended'
  f.config('checkpoint.vmState = "test.vmss"')
  assert.equal((await f.call('status')).evidence.blocker, 'POWER_CONFLICT')
  writeFileSync(f.vmss, 'state')
  assert.equal((await f.call('status')).powerState, 'suspended')
})

test('V03 ambiguous vmcli on never implies running if VIX is missing, inconsistent or paused', async t => {
  const f = cliLab(t)
  for (const invalid of [{code:124}, {truncated:true}, {stderr:'warning'}, {stdout:''},
    {stdout:'{"powerFlags":520,"powerState":"running"}'}, {stdout:'{"powerFlags":8,"powerState":"paused"}'},
    {stdout:'{"powerFlags":8,"powerFlags":520,"powerState":"paused"}'},
    {stdout:'{"powerFlags":10,"powerState":"running"}'}]) {
    f.vix = invalid
    assert.equal((await f.call('status')).powerState, 'unknown')
  }
  f.cliState='paused'
  f.vix={}
  assert.equal((await f.call('status')).powerState,'unknown')
  f.cliState='on'
  f.vix={stdout:'{"powerFlags":584,"powerState":"paused"}'}
  assert.equal((await f.call('status')).powerState, 'paused')
  await assert.rejects(f.call('power.reset',{mode:'hard',acknowledgeUnverified:true}),fault('POWER_PRECONDITION'))
  assert(!f.calls.some(c=>c.verb==='reset'))
})

test('V03/V09 vmcli confirms shutdown before deleting one noncurrent leaf and retaining the baseline', async t => {
  const f = cliLab(t)
  f.chain([[1, 'REcomplete'], [2, 'owned-child', 1]], 1)
  f.state = 'powered_off'
  const preview = () => f.call('snapshot.prepare_delete', { name: 'owned-child' })
  writeFileSync(f.vmx + '.lck', 'lock')
  await assert.rejects(preview(), fault('SNAPSHOT_BLOCKED'))
  unlinkSync(f.vmx + '.lck')
  const plan = await preview()
  assert.equal(plan.powerState, 'powered_off')
  f.cliState = 'on'
  await assert.rejects(f.call('snapshot.delete', plan), fault('SNAPSHOT_BLOCKED'))
  delete f.cliState
  f.outputs.deleteSnapshot = () => f.chain([[1, 'REcomplete']], 1)
  const result = await f.call('snapshot.delete', plan)
  assert.equal(result.currentId, '1')
  assert.equal(result.nodeId, '2')
  assert.equal(result.phase, 'verified')
  assert.deepEqual(f.calls.filter(c => c.verb === 'deleteSnapshot').map(c => c.args), [[f.vmx, 'owned-child']])
})

test('V03 REST adapter cross-checks unique paths and IDs, rejects non-local or plaintext endpoints', async t => {
  const f = lab(t)
  let calls = 0
  let mapping = [{ id: 'a', path: f.vmx }]
  const fake = async (origin, endpoint) => {
    calls++
    if (endpoint === '/api/vms') return mapping
    assert.equal(endpoint, '/api/vms/a/power')
    return { power_state: 'poweredOff' }
  }
  for (const origin of ['http://127.0.0.1', 'https://example.com', 'https://127.0.0.1@remote']) {
    await assert.rejects(restProbe(origin, 'AAA=', fake)(f.vmx, ctx()), fault('POWER_PROBE_FAILED'))
  }
  assert.equal(calls, 0)
  const probe = restProbe('https://127.0.0.1:8443', 'AAA=', fake)
  assert.equal((await probe(f.vmx, ctx())).state, 'powered_off')
  mapping.push({ id: 'b', path: f.vmx })
  await assert.rejects(probe(f.vmx, ctx()), fault('POWER_PROBE_FAILED'))
  mapping = [{ id: 'a', path: f.vmx }, { id: 'a', path: f.vmx + '.new' }]
  await assert.rejects(probe(f.vmx, ctx()), fault('POWER_PROBE_FAILED'))
})

test('V04 E03 failure to query running state never reports stable despite consistent chain', async t => {
  const f = lab(t)
  f.outputs.list = { code: 1 }
  const health = await f.call('snapshot.health')
  assert.equal(health.running, null)
  assert.equal(health.chainConsistent, true)
  assert.equal(health.state, 'blocked')
  assert.equal(health.capabilities.create, false)
})

test('V05 E02 create proves exactly one new child, current pointer, original nodes and parent retention', async t => {
  const f = lab(t)
  const create = () => f.call('snapshot.create', { name: 'new', ...need })
  await assert.rejects(create(), fault('EFFECT_UNVERIFIED'))
  for (const bad of [[[2, 'new']], [[1, 'base'], [2, 'new']], [[1, 'base'], [2, 'new', 1], [3, 'extra', 2]]]) {
    f.chain()
    f.outputs.snapshot = () => f.chain(bad, 2)
    await assert.rejects(create(), fault('EFFECT_UNVERIFIED'))
  }
  f.chain()
  f.outputs.snapshot = () => f.chain([[1, 'base'], [2, 'new', 1]], 2)
  assert.equal((await create()).nodeId, '2')
  assert.equal(f.calls.filter(x => x.verb === 'snapshot').length, 5)
})

test('V05 rollback must change the current pointer and preserve all snapshot identities', async t => {
  const f = lab(t)
  const chain = [[1, 'REcomplete'], [2, 'branch', 1]]
  f.chain(chain, 2)
  const tree = await f.call('snapshot.tree')
  const args = { name: 'REcomplete', nodeId: '1', treeVersion: tree.treeVersion, ...need }
  await assert.rejects(f.call('snapshot.revert', args), fault('EFFECT_UNVERIFIED'))
  f.outputs.revertToSnapshot = () => f.chain(chain, 1)
  const result = await f.call('snapshot.revert', args)
  assert.equal(result.currentId, '1')
})

test('V06 lease or host approval invalidation prevents write after all preflight observations', async t => {
  const f = lab(t)
  const context = ctx({ beforeDispatch() {
    assert.ok(f.calls.some(c => c.verb === 'listSnapshots'))
    throw new Fault('LEASE_LOST', 'expired')
  } })
  await assert.rejects(f.call('snapshot.create', { name: 'new', ...need }, context), fault('LEASE_LOST'))
  assert.ok(f.calls.every(c => ['list', 'listSnapshots'].includes(c.verb)))
})

test('V03/V06/V09 external changes during preflight abort before approval consumption', async t => {
  const f = lab(t)
  f.state = 'powered_off'
  const preview = await f.trusted('snapshot.prepare_delete', { name: 'base' })
  let approvals = 0
  const context = ctx({ beforeDispatch() { approvals++ } })
  f.outputs.listSnapshots = () => {
    f.state = 'running'
    return 'Total snapshots: 1\nbase\n'
  }
  await assert.rejects(f.trusted('snapshot.delete', preview, context), fault('POWER_CONFLICT'))
  delete f.outputs.listSnapshots
  f.state = 'powered_off'
  let queries = 0
  f.outputs.list = () => {
    if (++queries === 2) f.chain([[1, 'base', null, 987]])
    return 'Total running VMs: 0\n'
  }
  await assert.rejects(f.trusted('snapshot.delete', preview, context), fault('SNAPSHOT_STALE'))
  assert.equal(approvals, 0)
  assert.equal(f.calls.some(c => c.verb === 'deleteSnapshot'), false)
})

test('V07 E04 unsuccessful dispatch is signaled as unknown with no retry or cross-machine global lock', async t => {
  const a = lab(t), b = lab(t)
  a.outputs.snapshot = { code: 7 }
  await assert.rejects(a.call('snapshot.create', { name: 'new', ...need }), e =>
    e.code === 'EFFECT_UNVERIFIED' && e.details.phase === 'dispatched' && e.details.retryable === false)
  assert.equal(a.calls.filter(c => c.verb === 'snapshot').length, 1)
  b.outputs.snapshot = () => b.chain([[1, 'base'], [2, 'new', 1]], 2)
  assert.equal((await b.call('snapshot.create', { name: 'new', ...need })).phase, 'verified')
})

test('V07 delayed snapshot publication only repeats bounded reads and never dispatches twice', async t => {
  const f = lab(t)
  let sent = false, reads = 0
  f.outputs.snapshot = () => { sent = true }
  f.outputs.listSnapshots = () => {
    if (!sent || ++reads === 1) return 'Total snapshots: 1\nbase\n'
    f.chain([[1, 'base'], [2, 'new', 1]], 2)
    if (reads === 2) return 'Total snapshots: 1\nbase\n'
    return 'Total snapshots: 2\nbase\nnew\n'
  }
  const context = ctx()
  assert.equal((await f.call('snapshot.create', { name: 'new', ...need }, context)).currentId,'2')
  assert.equal(reads,3)
  assert.equal(f.calls.filter(c=>c.verb==='snapshot').length,1)
  assert(f.calls.every(c=>c.deadline===context.deadline))
})

test('V07 no retry after a contradictory snapshot transition or an exhausted deadline', async t => {
  for (const foreign of [true,false]) {
    const f=lab(t), context=ctx()
    f.outputs.snapshot=()=>{ if(foreign) f.chain([[1,'base'],[2,'other',1]],2)
      else context.deadline=Date.now()-1 }
    await assert.rejects(f.call('snapshot.create',{name:'new',...need},context),fault('EFFECT_UNVERIFIED'))
    assert.equal(f.calls.filter(c=>c.verb==='snapshot').length,1)
    assert(f.calls.filter(c=>c.verb==='listSnapshots').length<=2)
  }
})

test('V08 E05 exact leading hyphen, Chinese display and duplicate names retain original paths', async t => {
  const f = lab(t)
  f.state = 'powered_off'
  f.chain([[1, '-first'], [2, '测试', 1], [3, '测试', 2]], 3)
  f.outputs.listSnapshots = '快照总数：3\r\n-first\r\n测试\r\n测试\r\n'
  const tree = await f.trusted('snapshot.tree')
  assert.equal(tree.chainConsistent, true)
  assert.deepEqual(tree.nodes[2].path, ['-first', '测试', '测试'])
  await assert.rejects(f.trusted('snapshot.prepare_delete', { name: '测试' }), fault('SNAPSHOT_AMBIGUOUS'))
  const preview = await f.trusted('snapshot.prepare_delete', { name: '-first' })
  assert.equal(preview.nodeId, '1')
  await assert.rejects(f.trusted('snapshot.create', { name: '测试', ...need }), fault('SNAPSHOT_NAME_CONFLICT'))
})

test('V08 incomplete hierarchy, consolidation, duplicate UIDs and count-preserving rename block writes', async t => {
  const f = lab(t)
  for (const chain of [[[1, 'a', 2], [2, 'b', 1]], [[1, 'a', 5]], [[1, 'a'], [1, 'b']]]) {
    f.chain(chain)
    assert.equal((await f.call('snapshot.tree')).chainConsistent, false)
  }
  f.chain([[1, 'a']], 1, 'snapshot.needConsolidate = "TRUE"')
  assert.ok((await f.call('snapshot.health')).blockers.includes('SNAPSHOT_NEEDS_CONSOLIDATION'))
  f.chain()
  f.outputs.listSnapshots = 'Total snapshots: 1\nrenamed'
  assert.ok((await f.call('snapshot.health')).blockers.includes('SNAPSHOT_LIST_MISMATCH'))
})

test('V08/V09 GBK VMSD resolves noncontiguous UIDs, parents and signed creation timestamps', async t => {
  const f = lab(t)
  const left = [
    '.encoding = "GBK"', 'snapshot.current = "42"', 'snapshot.numSnapshots = "3"',
    'snapshot0.uid = "26"', 'snapshot0.displayName = "root"',
    'snapshot1.uid = "39"', 'snapshot1.parent = "26"', 'snapshot1.displayName = "middle"',
    'snapshot2.uid = "42"', 'snapshot2.parent = "39"', 'snapshot2.createTimeHigh = "200"',
    'snapshot2.createTimeLow = "-4567"', 'snapshot2.displayName = "'
  ].join('\r\n')
  const gbk = Buffer.from('d6d0cec4', 'hex')
  const save = text => writeFileSync(f.vmsd, Buffer.concat([Buffer.from(text), gbk, Buffer.from('"\r\n')]))
  save(left)
  f.names = ['root', 'middle', '中文']
  const tree = await f.call('snapshot.tree')
  assert.equal(tree.chainConsistent, true)
  assert.equal(tree.currentId, '42')
  assert.deepEqual(tree.nodes.find(n => n.id === '42').path, f.names)
  save(left.replace('-4567', '-4568'))
  assert.notEqual((await f.call('snapshot.tree')).treeVersion, tree.treeVersion)
})

test('V09 delete requires fresh node & tree, preserves baseline and never requests recursive mode', async t => {
  const f = lab(t)
  f.state = 'powered_off'
  f.chain([[1, 'REcomplete'], [2, 'leaf', 1]], 2)
  for (const name of ['REcomplete', 'recomplete', 'baseline']) {
    await assert.rejects(f.trusted('snapshot.prepare_delete', { name }), fault('SNAPSHOT_PROTECTED'))
  }
  const preview = await f.trusted('snapshot.prepare_delete', { name: 'leaf' })
  await assert.rejects(f.trusted('snapshot.delete', { ...preview, recursive: true }), fault('SNAPSHOT_OPTION_DENIED'))
  f.chain([[1, 'REcomplete'], [2, 'leaf', 1, 111]], 2)
  await assert.rejects(f.trusted('snapshot.delete', preview), fault('SNAPSHOT_STALE'))
  const fresh = await f.trusted('snapshot.prepare_delete', { name: 'leaf' })
  await assert.rejects(f.trusted('snapshot.delete', fresh), fault('EFFECT_UNVERIFIED'))
  f.outputs.deleteSnapshot = () => f.chain([[1, 'REcomplete']], 1)
  assert.equal((await f.trusted('snapshot.delete', fresh)).phase, 'verified')
  assert.deepEqual(f.calls.filter(c => c.verb === 'deleteSnapshot').map(c => c.args), [[f.vmx, 'leaf'], [f.vmx, 'leaf']])
})

test('V10 E01 classify controllers, present bits, optical media and unknown types without raw paths', async t => {
  const f = lab(t)
  f.config([
    'nvme0:0.fileName = "private/disk.vmdk"', 'scsi0:1.deviceType = "scsi-hardDisk"',
    'ide1:0.fileName = "installer.iso"', 'sata0:3.deviceType = "cdrom-image"',
    'nvme1:0.fileName = "missing.vmdk"', 'nvme1.present = "FALSE"',
    'scsi0:2.fileName = "x.vmdk"', 'scsi0:2.present = "FALSE"', 'scsi0:3.deviceType = "experimental"',
    'ethernet0.present = "TRUE"', 'ethernet0.address = "private"', 'sharedFolder0.hostPath = "private"'
  ].join('\n'))
  const result = await f.call('hardware', { includeRaw: true })
  assert.deepEqual(result.disks.map(d => d.controller), ['nvme0', 'scsi0'])
  assert.equal(result.devices.filter(d => d.kind === 'optical').length, 2)
  assert.equal(result.devices.filter(d => d.kind === 'unknown').length, 1)
  assert.equal(JSON.stringify(result).includes('private'), false)
  assert.equal(result.uuid, undefined)
  await assert.rejects(f.call('variable', { name: 'guestinfo.private' }), fault('VARIABLE_DENIED'))
  f.outputs.readVariable = '1024'
  assert.equal((await f.call('variable', { name: 'memsize' })).value, '1024')
})

test('V11 operation budget shared, IP timeout keeps verified start distinct and avoids repeating power-on', async t => {
  const f = lab(t)
  f.state = 'powered_off'
  await assert.rejects(f.call('power.start'), fault('NOT_LISTED_ACK_REQUIRED'))
  const context = ctx()
  f.calls.length = 0
  f.outputs.start = args => { assert.deepEqual(args, [f.vmx, 'nogui']); f.state = 'running' }
  f.outputs.getGuestIPAddress = () => { throw new Fault('TIMEOUT', 'IP timeout') }
  const result = await f.call('power.start', { acknowledgeNotListed: true, waitForIp: true }, context)
  assert.equal(result.powerVerified, true)
  assert.equal(result.ip.ready, false)
  assert.equal(result.next.kind, 'connection')
  assert.ok(f.calls.every(c => c.deadline === context.deadline))
  assert.equal((await f.call('power.start')).dispatched, false)
  assert.equal(f.calls.filter(c => c.verb === 'start').length, 1)
  f.outputs.getGuestIPAddress = '192.0.2.4\n2001:db8::1'
  assert.deepEqual((await f.call('connection')).addresses, ['192.0.2.4', '2001:db8::1'])
  f.outputs.checkToolsState = 'running'
  assert.equal((await f.call('tools')).ready, true)
})

test('V11 resume never cold-boots an off, unlisted or unverifiable VM', async t => {
  const f=lab(t)
  f.state='powered_off'
  const args={resume:true,acknowledgeNotListed:true}
  await assert.rejects(f.call('power.start',args),fault('RESUME_PRECONDITION'))
  await assert.rejects(f.trusted('power.start',args),fault('RESUME_PRECONDITION'))
  f.state='suspended'
  f.config('checkpoint.vmState = "test.vmss"')
  await assert.rejects(f.trusted('power.start',args),fault('RESUME_PRECONDITION'))
  assert.ok(f.calls.every(c=>c.verb==='list'))
})

test('V11 suspended resume is explicit, suspend postcondition requires reference and local checkpoint', async t => {
  const f = lab(t)
  f.outputs.suspend = () => { f.state = 'suspended'; f.config('checkpoint.vmState = "test.vmss"'); writeFileSync(f.vmss, 'state') }
  assert.equal((await f.call('power.suspend')).powerState, 'suspended')
  assert.deepEqual(f.calls.find(c => c.verb === 'suspend').args, [f.vmx])
  await assert.rejects(f.call('power.start'), fault('RESUME_REQUIRED'))
  f.outputs.start = () => { f.state = 'running'; f.config(); unlinkSync(f.vmss) }
  assert.equal((await f.call('power.start', { resume: true })).powerState, 'running')
  await assert.rejects(f.call('power.start', { mode: 'gui' }), fault('INVALID_MODE'))
})

test('V11 a failed Tools suspend never falls back to direct suspend, explicit hard requires dispatch guard', async t => {
  const f = cliLab(t)
  await assert.rejects(f.call('power.suspend', { mode: 'invalid' }), fault('INVALID_MODE'))
  f.outputs.suspend = { code: 4294967295, stdout: 'Error: State change already in progress\r\n' }
  await assert.rejects(f.call('power.suspend', { mode: 'soft' }),
    e => e.code === 'EFFECT_UNVERIFIED' && e.details.retryable === false && e.details.cause === 'VMRUN_FAILED')
  const attempts = () => f.calls.filter(c => c.verb === 'suspend').map(c => c.args)
  assert.deepEqual(attempts(), [[f.vmx, 'soft']])
  assert.equal((await f.call('status')).powerState, 'running')
  const denied = ctx({ beforeDispatch() { throw new Fault('APPROVAL_REQUIRED', 'missing') } })
  await assert.rejects(f.call('power.suspend', { mode: 'hard' }, denied), fault('APPROVAL_REQUIRED'))
  assert.deepEqual(attempts(), [[f.vmx, 'soft']])
  f.outputs.suspend = () => {
    f.state = 'suspended'
    f.config('checkpoint.vmState = "test.vmss"')
    writeFileSync(f.vmss, 'verified')
  }
  const result = await f.call('power.suspend', { mode: 'hard' })
  assert.equal(result.powerState, 'suspended')
  assert.equal(result.evidence.suspend, 'present')
  assert.deepEqual(attempts(), [[f.vmx, 'soft'], [f.vmx, 'hard']])
})

test('V11 inactive Tools on Windows 7 reports a distinct code without returning the VMX path', async t => {
  const f = lab(t)
  const prefix = 'Error: The VMware Tools are not running in the virtual machine: '
  f.outputs.getGuestIPAddress = {code:4294967295,stdout:prefix+f.vmx+'\r\n'}
  await assert.rejects(f.call('connection'),e=>e.code==='GUEST_TOOLS_NOT_RUNNING' && !JSON.stringify(e).includes('test.vmx'))
  const started = await f.call('power.start',{waitForIp:true})
  assert.equal(started.powerVerified,true)
  assert.equal(started.ip.reason,'GUEST_TOOLS_NOT_RUNNING')
  f.outputs.getGuestIPAddress = {code:-1,stderr:prefix+f.vmx+'.other'}
  await assert.rejects(f.call('connection'),fault('VMRUN_FAILED'))
})

test('V11 missing Tools IP has a dedicated error, unrelated and truncated errors stay generic', async t => {
  const f = lab(t)
  const unavailable = { code: 4294967295, stdout: 'Error: Unable to get the IP address\r\n' }
  f.outputs.getGuestIPAddress = unavailable
  await assert.rejects(f.call('connection'), e => {
    assert.equal(e.code, 'GUEST_IP_UNAVAILABLE')
    assert.deepEqual(e.details, { verb: 'getGuestIPAddress', exitCode: 4294967295 })
    return true
  })
  const started = await f.call('power.start', { waitForIp: true })
  assert.equal(started.powerVerified, true)
  assert.deepEqual(started.ip, { ready: false, reason: 'GUEST_IP_UNAVAILABLE' })
  for (const extra of [{ code: 2 }, { stderr: 'private' }, { truncated: true }, { stdout: 'private' }]) {
    f.outputs.getGuestIPAddress = { ...unavailable, ...extra }
    await assert.rejects(f.call('connection'), e => e.code === 'VMRUN_FAILED' && !JSON.stringify(e).includes('private'))
  }
})

test('V11 power verification includes pause, unpause, reboot identity, stop, and no escalation', async t => {
  const f = lab(t)
  await assert.rejects(f.call('power.pause'), fault('POWER_PROBE_REQUIRED'))
  await assert.rejects(f.call('power.reset'), fault('BOOT_PROBE_REQUIRED'))
  f.outputs.pause = () => { f.state = 'paused' }
  assert.equal((await f.trusted('power.pause')).powerState, 'paused')
  assert.ok((await f.trusted('snapshot.health')).blockers.includes('VM_PAUSED'))
  f.outputs.unpause = () => { f.state = 'running' }
  assert.equal((await f.trusted('power.unpause')).powerState, 'running')
  f.outputs.reset = args => { assert.equal(args[1], 'soft'); f.bootId = 'b' }
  assert.equal((await f.trusted('power.reset')).evidence.bootId, 'b')
  f.outputs.stop = args => { assert.equal(args[1], 'soft'); f.state = 'powered_off' }
  assert.equal((await f.trusted('power.stop')).powerState, 'powered_off')
})

test('V03/V11 explicit stop without independent evidence reports unknown even when vmrun exits zero', async t => {
  const f = lab(t)
  f.outputs.stop = args => { assert.equal(args[1], 'hard'); f.state = 'powered_off' }
  let granted = false
  const context = ctx({ beforeDispatch() { granted = true } })
  await assert.rejects(f.call('power.stop', { mode: 'hard' }, context),
    e => e.code === 'EFFECT_UNVERIFIED' && e.details.cause === 'POWERED_OFF_PROOF_REQUIRED' &&
      e.details.powerState === 'not_listed' && e.details.retryable === false)
  assert.equal(granted, true)
  assert.equal(f.calls.filter(c => c.verb === 'stop').length, 1)
})

test('V11 reset never treats a powered-on VM as proof of reboot', async t => {
  const f = lab(t)
  await assert.rejects(f.call('power.reset'), fault('BOOT_PROBE_REQUIRED'))
  assert.equal(f.calls.filter(c => c.verb === 'reset').length, 0)
  await assert.rejects(f.call('power.reset', { acknowledgeUnverified: true }),
    e => e.code === 'EFFECT_UNVERIFIED' && e.details.powerState === 'running' &&
      e.details.cause === 'BOOT_PROBE_REQUIRED')
  assert.equal(f.calls.filter(c => c.verb === 'reset').length, 1)
})

test('V06/V11 paused and running transitions require strong evidence and a successful guard', async t => {
  const f = lab(t)
  await assert.rejects(f.call('power.unpause'), fault('POWER_PROBE_REQUIRED'))
  const denied = ctx({ beforeDispatch() { throw new Fault('BUSY', 'lease held by another client') } })
  await assert.rejects(f.trusted('power.pause', {}, denied), fault('BUSY'))
  assert.equal(f.calls.some(c => c.verb === 'unpause' || c.verb === 'pause'), false)
  f.outputs.pause = { code: 1 }
  await assert.rejects(f.trusted('power.pause'), fault('EFFECT_UNVERIFIED'))
  assert.equal(f.calls.filter(c => c.verb === 'pause').length, 1)
})

test('V12 missing metadata explains initial chain; empty verified chain and structured purpose work', async t => {
  const f = lab(t)
  unlinkSync(f.vmsd)
  assert.match((await f.call('snapshot.health')).guidance, /initial chain/)
  await assert.rejects(f.call('snapshot.create', { name: 'first', ...need }), fault('SNAPSHOT_BLOCKED'))
  writeFileSync(f.vmsd, '')
  f.names = []
  const empty = await f.call('snapshot.health')
  assert.equal(empty.chainConsistent, false)
  assert.equal(empty.capabilities.create, false)
  assert.ok(empty.blockers.includes('SNAPSHOT_METADATA_MISSING'))
  f.chain([], 0)
  for (const args of [{ ...need, necessity: ' ' }, { ...need, purpose: 'unknown' }, { ...need, changeTarget: null },
    { ...need, recoveryTarget: '' }]) {
    await assert.rejects(f.call('snapshot.create', { name: 'first', ...args }), fault('SNAPSHOT_NECESSITY_REQUIRED'))
  }
  f.outputs.snapshot = () => f.chain([[1, 'first']])
  assert.equal((await f.call('snapshot.create', { name: 'first', ...need })).phase, 'verified')
})
