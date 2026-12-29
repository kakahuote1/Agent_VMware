import { readdir } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { execFileBounded, Fault, remaining, type Context } from '../common.js'
import { checkVmx, localPath, pathKey, readVmx } from './vmx.js'
import { assertTreeUnchanged, inspectTree, planSnapshot, snapshotList, verifiedTransition } from './snapshot.js'
import { restProbe, vmcliProbe, type PowerProbe } from './probe.js'

export { inventory, readVmx } from './vmx.js'
export { restProbe, vmcliProbe, type PowerProbe } from './probe.js'

type Args = Record<string, any>
type Vmx = Awaited<ReturnType<typeof readVmx>>
type State = 'running' | 'paused' | 'suspended' | 'powered_off' | 'not_listed' | 'unknown' | 'missing' | 'inaccessible'
interface Status {
  powerState: State
  running: boolean | null
  evidence: {
    timestamp: number
    source: string
    listed?: boolean
    suspend?: string
    blocker?: string
    stage?: string
    elapsedMs?: number
    exitCode?: number
    attempts?: number
    firstFailure?: { stage: string; blocker: string; elapsedMs: number; exitCode?: number }
    bootId?: string
    pauseDistinguished?: boolean
  }
}

const variableNames = ['displayName', 'guestOS', 'memsize', 'numvcpus', 'firmware',
  'virtualHW.version', 'powerType.powerOff', 'powerType.suspend', 'powerType.reset']
const mutations = new Map([
  ['snapshot.create', 'snapshot'], ['snapshot.delete', 'deleteSnapshot'], ['snapshot.revert', 'revertToSnapshot']
])
const powerVerbs = new Set(['start', 'stop', 'suspend', 'pause', 'unpause', 'reset'])
const codeOf = (e: unknown) => e instanceof Fault ? e.code : 'PROVIDER_ERROR'

export function parseRunning(text: string) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  const header = lines.shift()?.match(/^(?:Total running VMs|正在运行的虚拟机总数|运行中的虚拟机总数)\s*[:：]\s*(\d+)\s*$/i)
  if (!header || Number(header[1]) !== lines.length || lines.some(p => !localPath(p) || !/\.vmx$/i.test(p)
      || p.includes('\uFFFD')) || new Set(lines.map(pathKey)).size !== lines.length)
    throw new Fault('RUNNING_LIST_INCOMPLETE', 'The running list is unrecognized, incomplete or ambiguous.')
  return lines
}

async function hasOutstandingFiles(vmx: string) {
  const base = path.parse(vmx).name.toLowerCase()
  const files = await readdir(path.dirname(vmx))
  return files.some(name => {
    const item = name.toLowerCase()
    return item.startsWith(base) && (item.endsWith('.lck') || item.endsWith('.vmss'))
  })
}

function uncertain(op: string, error: unknown, observed?: Status): never {
  throw new Fault('EFFECT_UNVERIFIED', 'A mutation was dispatched. Verify the target before any further writes.',
    { op, phase: 'dispatched', effect: 'unknown', retryable: false, cause: codeOf(error),
      powerState: observed?.powerState, evidence: observed?.evidence })
}

function status(powerState: State, evidence: Omit<Status['evidence'], 'timestamp'>): Status {
  return { powerState, evidence: { ...evidence, timestamp: Date.now() },
    running: powerState === 'running' ? true : ['powered_off', 'suspended', 'paused'].includes(powerState) ? false : null }
}

export class Workstation {
  private readonly probe?: PowerProbe
  private readonly protectedNames: string[]

  constructor(
    private readonly vmrun: string,
    private readonly runner: typeof execFileBounded = execFileBounded,
    options: { probe?: PowerProbe | null; protectedNames?: string[]; vmcli?: string } = {}
  ) {
    const { AGENT_VMWARE_REST_URL: url, AGENT_VMWARE_REST_AUTH: auth, SNAPSHOT_PROTECTED_NAMES } = process.env
    this.probe = options.probe === null ? undefined : options.probe ??
      (url !== undefined || auth !== undefined ? restProbe(url ?? '', auth ?? '') :
        options.vmcli !== undefined ? vmcliProbe(options.vmcli, this.runner) : undefined)
    this.protectedNames = [...(options.protectedNames ?? []), ...(SNAPSHOT_PROTECTED_NAMES ?? '').split(',')].filter(Boolean)
  }

  private async invoke(params: string[], ctx: Context) {
    remaining(ctx)
    const result = await this.runner(this.vmrun, ['-T', 'ws', ...params], ctx,
      { maxBytes: 2 * 1024 * 1024, decodeVmrun: true })
    if (params[0] === 'getGuestIPAddress' && !result.truncated && [4294967295, -1].includes(result.code)) {
      const message = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')
      const details = { verb: params[0], exitCode: result.code }
      if (message === 'Error: The VMware Tools are not running in the virtual machine: ' + params[1])
        throw new Fault('GUEST_TOOLS_NOT_RUNNING', 'VMware Tools is not running. Check Tools readiness.', details)
      if (message === 'Error: Unable to get the IP address')
        throw new Fault('GUEST_IP_UNAVAILABLE', 'VMware Tools did not provide a guest IP address.', details)
    }
    if (result.code !== 0) throw new Fault('VMRUN_FAILED', 'Workstation rejected the operation.',
      { verb: params[0], exitCode: result.code })
    if (result.truncated || result.stdout.includes('\uFFFD'))
      throw new Fault('VMRUN_INCOMPLETE', 'Workstation returned incomplete output.')
    return result.stdout
  }

  private async running(ctx: Context) {
    return parseRunning(await this.invoke(['list'], ctx))
  }

  private async observe(vmx: string, ctx: Context, machine?: Vmx, sampleAgain = false): Promise<Status> {
    let model: Vmx
    try { model = machine ?? await readVmx(vmx) } catch (e) {
      return status(codeOf(e) === 'VM_MISSING' ? 'missing' : 'inaccessible',
        { source: 'vmx', stage: 'vmx', blocker: codeOf(e) })
    }
    const start = Date.now()
    const first = await this.sample(vmx, ctx, model, sampleAgain)
    if (!sampleAgain) return first
    const evidence = first.evidence
    evidence.attempts = 1
    evidence.elapsedMs = Date.now() - start
    if (ctx.signal?.aborted || evidence.blocker === 'CANCELLED') throw new Fault('CANCELLED', 'Status query cancelled.')
    if (first.powerState !== 'unknown' || evidence.blocker !== 'TIMEOUT' ||
        !model.uuid || ctx.deadline - Date.now() < 750) return first
    // Only a read may be repeated. Never merge observations from different attempts.
    await sleep(150, undefined, { signal: ctx.signal }).catch(() => { throw new Fault('CANCELLED', 'Status query cancelled.') })
    remaining(ctx)
    const current = await readVmx(vmx)
    if (model.uuid !== current.uuid) throw new Fault('IDENTITY_CHANGED', 'VM identity changed during power checks.')
    const next = await this.sample(vmx, ctx, current, false)
    if (ctx.signal?.aborted || next.evidence.blocker === 'CANCELLED') throw new Fault('CANCELLED', 'Status query cancelled.')
    next.evidence.attempts = 2
    next.evidence.elapsedMs = Date.now() - start
    next.evidence.firstFailure = { stage: evidence.stage!, blocker: evidence.blocker,
      elapsedMs: evidence.elapsedMs, exitCode: evidence.exitCode }
    return next
  }

  private async sample(vmx: string, ctx: Context, model: Vmx, reserve: boolean): Promise<Status> {
    let listed: boolean | undefined
    try {
      const budget = remaining(ctx)
      const listCtx = reserve && budget >= 12000
        ? { ...ctx, deadline: Date.now() + Math.min(10000, Math.floor(budget / 2)) } : ctx
      listed = (await this.running(listCtx)).some(p => pathKey(p) === pathKey(vmx))
      remaining(ctx)
      const proof = await this.probe?.(vmx, ctx)
      remaining(ctx)
      const evidence = { source: proof ? 'vmrun+vmx+' + proof.source : 'vmrun+vmx', listed, pauseDistinguished: !!proof,
        suspend: model.suspend, bootId: proof?.bootId }
      if ((proof && !['powered_off', 'running', 'paused', 'suspended'].includes(proof.state))
          || (listed && proof && !['running', 'paused'].includes(proof.state))
          || (!listed && proof?.state === 'running')
          || (proof?.state === 'suspended' && model.suspend !== 'present')
          || (proof?.state === 'powered_off' && (model.suspend !== 'none' || await hasOutstandingFiles(vmx)))) {
        return status('unknown', { ...evidence, blocker: 'POWER_CONFLICT' })
      }
      if (proof) return status(proof.state, evidence)
      if (listed) return status('running', evidence)
      if (model.suspend === 'present') return status('suspended', evidence)
      if (model.suspend === 'unverified' || await hasOutstandingFiles(vmx))
        return status('unknown', { ...evidence, blocker: 'VM_STATE_FILES_UNVERIFIED' })
      return status('not_listed', { ...evidence, blocker: 'POWERED_OFF_PROOF_REQUIRED' })
    } catch (e) {
      const detail = e instanceof Fault ? e.details : {}
      const stage = listed === undefined ? 'vmrun.list' :
        detail.stage === 'vmcli' || detail.stage === 'vix' ? detail.stage : 'probe'
      return status('unknown', { source: listed === undefined ? 'vmx' : 'vmrun+vmx',
        stage, listed, suspend: model.suspend, blocker: codeOf(e),
        exitCode: Number.isInteger(detail.exitCode) ? detail.exitCode : undefined })
    }
  }

  private async tree(vmx: string, ctx: Context) {
    const power = await this.observe(vmx, ctx)
    return inspectTree(vmx, power,
      async () => snapshotList(await this.invoke(['listSnapshots', vmx], ctx)), this.protectedNames)
  }

  private async dispatchGuard(vmx: string, original: Vmx, ctx: Context) {
    remaining(ctx)
    const current = await readVmx(vmx)
    if (!current.uuid || original.uuid !== current.uuid || current.suspend !== original.suspend)
      throw new Fault('IDENTITY_CHANGED', 'VM identity or suspended state changed during preflight.')
    remaining(ctx)
    await ctx.beforeDispatch?.()
  }

  private async snapshot(vmx: string, op: string, args: Args, ctx: Context) {
    if (op === 'snapshot.tree' || op === 'snapshot.health') return this.tree(vmx, ctx)
    const verb = mutations.get(op)
    if (!verb && op !== 'snapshot.prepare_delete') throw new Fault('UNKNOWN_ACTION', 'Unknown snapshot operation.')
    const model = await readVmx(vmx)
    const before = await this.tree(vmx, ctx)
    const plan = planSnapshot(op, args, before, this.protectedNames)
    if (!verb) return { ...plan, powerState: before.powerState, impact: 'delete_one_node' }
    const latest = await this.observe(vmx, ctx)
    if (before.powerState !== latest.powerState || before.evidence.bootId !== latest.evidence.bootId)
      throw new Fault('POWER_CONFLICT', 'VM power or boot evidence changed during snapshot preflight.')
    await assertTreeUnchanged(vmx, plan.treeVersion, this.protectedNames)
    await this.dispatchGuard(vmx, model, ctx)
    try {
      await this.invoke([verb, vmx, plan.name], ctx)
      // A completed lazy checkpoint may precede publication of its flat list.
      // Only repeat observations, never the mutation. Stop on a contradictory tree.
      let after = await this.tree(vmx, ctx)
      for (let attempt = 0; !verifiedTransition(op, plan, before, after); attempt++) {
        const transient = after.blockers.length > 0 && after.blockers.every(b =>
          ['SNAPSHOT_LIST_MISMATCH', 'TIMEOUT', 'SNAPSHOT_POWER_UNVERIFIED'].includes(b))
        const pending = after.treeVersion === before.treeVersion && after.powerState === before.powerState
        const incomplete = after.powerState === 'unknown'
          ? after.evidence.blocker === 'TIMEOUT'
          : after.powerState === before.powerState && (transient || (pending && after.chainConsistent))
        if (attempt >= 3 || !incomplete || remaining(ctx) < 400)
          throw new Fault('SNAPSHOT_TRANSITION_MISMATCH', 'Snapshot transition is not verified.')
        await sleep(200, undefined, { signal: ctx.signal })
        remaining(ctx)
        after = await this.tree(vmx, ctx)
      }
      remaining(ctx)
      if ((await readVmx(vmx)).uuid !== model.uuid) throw new Fault('IDENTITY_CHANGED', 'VM identity changed.')
      return { phase: 'verified', effect: 'verified', name: plan.name, nodeId: plan.nodeId ?? after.currentId,
        currentId: after.currentId, treeVersion: after.treeVersion, powerState: after.powerState }
    } catch (e) { return uncertain(op, e) }
  }

  private async address(vmx: string, wait: boolean, ctx: Context) {
    const output = await this.invoke(['getGuestIPAddress', vmx, ...(wait ? ['-wait'] : [])], ctx)
    const addresses = [...new Set(output.trim().split(/\s+/))]
    if (addresses.some(a => !isIP(a))) throw new Fault('GUEST_IP_UNAVAILABLE', 'No verified guest IP.')
    return { source: 'vmrun', addresses, ready: true }
  }

  private async power(vmx: string, op: string, args: Args, ctx: Context) {
    const verb = op.slice('power.'.length)
    if (!powerVerbs.has(verb)) throw new Fault('UNKNOWN_ACTION', 'Unknown power operation.')
    const machine = await readVmx(vmx)
    const initial = await this.observe(vmx, ctx, machine)
    const previous = initial.powerState
    const params = [verb, vmx]
    const starting = verb === 'start'
    const goal: State = verb === 'stop' ? 'powered_off'
      : verb === 'pause' ? 'paused' : verb === 'suspend' ? 'suspended' : 'running'
    if (starting) {
      if (args.mode !== undefined && args.mode !== 'nogui') throw new Fault('INVALID_MODE', 'Only nogui is supported.')
      params.push('nogui')
    } else if (verb === 'stop' || verb === 'reset' || (verb === 'suspend' && args.mode !== undefined)) {
      const mode = args.mode === undefined ? 'soft' : args.mode
      if (mode !== 'soft' && mode !== 'hard') throw new Fault('INVALID_MODE', 'Expected soft or hard.')
      params.push(mode)
    } else if (args.mode !== undefined) throw new Fault('INVALID_MODE', 'This operation does not take a mode.')
    if ((verb === 'pause' || verb === 'unpause') && !this.probe)
      throw new Fault('POWER_PROBE_REQUIRED', 'Pause and unpause need an independent power provider for verification.')
    const noop = previous === goal && verb !== 'reset'
    if (starting && previous === 'suspended' && args.resume !== true)
      throw new Fault('RESUME_REQUIRED', 'Explicitly acknowledge resuming the suspended session.')
    if (starting && args.resume === true && !noop && previous !== 'suspended')
      throw new Fault('RESUME_PRECONDITION', 'Resume requires a verified suspended checkpoint.', { previous, evidence: initial.evidence })
    if (starting && previous === 'not_listed' && args.acknowledgeNotListed !== true)
      throw new Fault('NOT_LISTED_ACK_REQUIRED', 'The VM is absent from a complete list. Confirm this start explicitly.')
    if (!noop && (starting ? !['not_listed', 'powered_off', 'suspended'].includes(previous)
      : verb === 'unpause' ? previous !== 'paused' : previous !== 'running'))
      throw new Fault('POWER_PRECONDITION', 'Power preconditions were not verified.', { previous })
    if (verb === 'reset' && !initial.evidence.bootId && args.acknowledgeUnverified !== true)
      throw new Fault('BOOT_PROBE_REQUIRED', 'Reset requires a verifiable guest boot identifier or explicit acknowledgement that it cannot be verified.')
    let post = initial
    if (!noop) {
      await this.dispatchGuard(vmx, machine, ctx)
      try {
        await this.invoke(params, ctx)
        // One deadline includes preflight, the mutation and all read-only follow-up probes.
        while (true) {
          post = await this.observe(vmx, ctx)
          if (verb === 'stop' && !this.probe && post.powerState === 'not_listed')
            throw new Fault('POWERED_OFF_PROOF_REQUIRED', 'An absent list entry cannot prove shutdown.')
          if (verb === 'reset' && !initial.evidence.bootId)
            throw new Fault('BOOT_PROBE_REQUIRED', 'Running state alone cannot prove a completed reset.')
          if (post.powerState === goal && (verb !== 'reset' ||
            (post.evidence.bootId && post.evidence.bootId !== initial.evidence.bootId))) break
          if (['missing', 'inaccessible'].includes(post.powerState) || remaining(ctx) < 300)
            throw new Fault('POWER_UNVERIFIED', 'No postcondition proof.')
          await sleep(250, undefined, { signal: ctx.signal })
        }
      } catch (e) { return uncertain(op, e, post === initial ? undefined : post) }
    }
    const result = { ...post, previous, phase: 'verified', dispatched: !noop, powerVerified: true }
    if (!starting || args.waitForIp !== true) return result
    try { return { ...result, ip: await this.address(vmx, true, ctx) } } catch (e) {
      return { ...result, ip: { ready: false, reason: codeOf(e) }, next: { kind: 'connection' } }
    }
  }

  async call(vmx: string, op: string, args: Args, ctx: Context): Promise<any> {
    remaining(ctx)
    if (op === 'running') return this.running(ctx)
    checkVmx(vmx)
    if (op === 'status') return this.observe(vmx, ctx, undefined, true)
    if (op.startsWith('snapshot.')) return this.snapshot(vmx, op, args, ctx)
    if (op.startsWith('power.')) return this.power(vmx, op, args, ctx)
    const model = await readVmx(vmx)
    if (op === 'hardware') {
      const { uuid, suspend, ...safe } = model
      return safe
    }
    if (op === 'connection') return this.address(vmx, args.wait === true, ctx)
    if (op === 'tools') {
      const state = (await this.invoke(['checkToolsState', vmx], ctx)).trim().toLowerCase()
      if (!['running', 'installed', 'not installed', 'not running', 'unknown'].includes(state))
        throw new Fault('TOOLS_STATE_UNKNOWN', 'Unknown Tools response.')
      return { state, ready: state === 'running', source: 'vmrun' }
    }
    if (op === 'variable') {
      if (!variableNames.includes(args.name) || (args.varType !== undefined && args.varType !== 'runtimeConfig'))
        throw new Fault('VARIABLE_DENIED', 'Only approved runtimeConfig fields can be read.')
      const value = (await this.invoke(['readVariable', vmx, 'runtimeConfig', args.name], ctx)).trim()
      if (value.length > 1024) throw new Fault('VARIABLE_LIMIT', 'Variable is too long.')
      return { name: args.name, value }
    }
    throw new Fault('UNKNOWN_ACTION', 'Unknown Workstation operation.')
  }
}
