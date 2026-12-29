import { get } from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileBounded, Fault, remaining, type Context } from '../common.js'
import { checkVmx, localPath, pathKey } from './vmx.js'

export type PowerProbe = (vmx: string, ctx: Context) => Promise<{
  state: 'running' | 'paused' | 'powered_off' | 'suspended'
  source: string
  bootId?: string
}>

const invalid = (stage?: string, exitCode?: number) =>
  new Fault('POWER_PROBE_FAILED', 'The configured independent power source was not verified.', { stage, exitCode })

const cliStates = new Map<string, Awaited<ReturnType<PowerProbe>>['state']>([
  ['on', 'running'], ['off', 'powered_off'], ['suspended', 'suspended'], ['paused', 'paused']
])

/** Host-configured executable only. Never accept a command or extra arguments from a tool request. */
export function vmcliProbe(vmcli: string, runner: typeof execFileBounded = execFileBounded): PowerProbe {
  return async (vmx, ctx) => {
    checkVmx(vmx)
    if (!localPath(vmcli) || path.basename(vmcli).toLowerCase() !== 'vmcli.exe') throw invalid()
    // A slow vmcli must not consume the VIX helper's own five-second watchdog.
    // Both stages are still bounded by the original request deadline.
    async function query(stage: 'vmcli' | 'vix', exe: string, args: string[], maxBytes: number) {
      const scope = { deadline: Math.min(ctx.deadline, Date.now() + (stage === 'vix' ? 5500 : 5000)), signal: ctx.signal }
      try {
        remaining(scope)
        const value = await runner(exe, args, scope, { maxBytes })
        remaining(scope)
        return value
      } catch (e) {
        if (e instanceof Fault) throw new Fault(e.code, e.message, { stage })
        throw invalid(stage)
      }
    }
    const result = await query('vmcli', vmcli, [vmx, 'Power', 'query', '-f', 'json'], 65536)
    const text = result.stdout
    // The power query emits a flat JSON record of ASCII flags. Avoid JSON.parse last-key-wins.
    if (result.code !== 0 || result.truncated || result.stderr.trim() || /[\\\uFFFD]/.test(text) ||
        text.match(/"power_?state"\s*:/gi)?.length !== 1) throw invalid('vmcli', result.code)
    let data: Record<string, unknown>
    try { data = JSON.parse(text) } catch { throw invalid('vmcli') }
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        Object.keys(data).some(k => /^error/i.test(k)) || !Object.hasOwn(data, 'PowerState') ||
        typeof data.PowerState !== 'string') throw invalid('vmcli')
    const state = cliStates.get(data.PowerState)
    if (!state) throw invalid('vmcli')
    if (state === 'running' || state === 'paused') {
      // Workstation 26 reports "on" both while running and paused. Confirm via the
      // read-only VIX property in a separate, time-limited process.
      const helper = fileURLToPath(new URL('../vix-power.exe', import.meta.url))
      const flags = await query('vix', helper, ['--query-local', vmcli, vmx], 512)
      if (flags.code === 124 && !flags.truncated && !flags.stdout && !flags.stderr)
        throw new Fault('TIMEOUT', 'VIX watchdog expired.', { stage: 'vix', exitCode: 124 })
      const parsed = /^\{"powerFlags":(8|72|512|520|576|584),"powerState":"(running|paused)"\}$/.exec(flags.stdout.trim())
      if (flags.code !== 0 || flags.truncated || flags.stderr.trim() || !parsed) throw invalid('vix', flags.code)
      const verified = (Number(parsed[1]) & 0x200) !== 0 ? 'paused' : 'running'
      if (parsed[2] !== verified || (state === 'paused' && verified !== 'paused')) throw invalid('vix')
      return { state: verified, source: 'vmcli+vix' }
    }
    return { state, source: 'vmcli' }
  }
}

/** This side channel is read-only. No auto-start, credential discovery, redirects or remote hosts. */
function fetchLocal(origin: string, endpoint: string, auth: string, ctx: Context): Promise<unknown> {
  const time = AbortSignal.timeout(remaining(ctx))
  const signal = ctx.signal ? AbortSignal.any([time, ctx.signal]) : time
  return new Promise((resolve, reject) => {
    const req = get(origin + endpoint, {
      signal, agent: false, rejectUnauthorized: true,
      headers: { Accept: 'application/vnd.vmware.vmw.rest-v1+json', Authorization: 'Basic ' + auth }
    }, resp => {
      if (resp.statusCode !== 200) {
        resp.destroy()
        reject(invalid())
        return
      }
      const chunks: Buffer[] = []
      let length = 0
      resp.on('error', () => reject(invalid()))
      resp.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > 2 * 1024 * 1024) {
          resp.destroy()
          reject(invalid())
        } else chunks.push(chunk)
      })
      resp.on('end', () => {
        try {
          resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))))
        } catch { reject(invalid()) }
      })
    })
    req.on('error', () => reject(invalid()))
  })
}

const states = new Map<string, Awaited<ReturnType<PowerProbe>>['state']>([
  ['poweredOn', 'running'], ['poweredOff', 'powered_off'], ['suspended', 'suspended'], ['paused', 'paused']
])

export function restProbe(
  origin: string, auth: string, fetch: typeof fetchLocal = fetchLocal
): PowerProbe {
  return async (vmx, ctx) => {
    if (!/^https:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(origin) ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(auth) || auth.length > 8192) throw invalid()
    const list = await fetch(origin, '/api/vms', auth, ctx)
    if (!Array.isArray(list)) throw invalid()
    const hits = list.filter(row => localPath(row?.path) && pathKey(row.path) === pathKey(vmx))
    if (hits.length !== 1) throw invalid()
    const id = hits[0].id
    if (typeof id !== 'string' || !/^[\w-]{1,256}$/.test(id) || list.filter(row => row?.id === id).length !== 1)
      throw invalid()
    const data: any = await fetch(origin, '/api/vms/' + id + '/power', auth, ctx)
    const state = states.get(data?.power_state)
    if (!state) throw invalid()
    return { state, source: 'vmrest' }
  }
}
