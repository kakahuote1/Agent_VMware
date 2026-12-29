import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { alpine, parseSerial, fetchAlpine, fallbackAddress } from '../dist/workstation/alpine.js'
import { alpineSeed, bootImage } from '../dist/workstation/alpine-seed.js'
import { manage, templates } from '../dist/workstation/manage.js'
import { extract } from '../dist/contracts.js'
import { fixture, fault } from './fleet-fixture.mjs'

const nonce = 'a1'.repeat(16)
const publicBytes = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 7)])
const publicKey = 'ssh-ed25519 ' + publicBytes.toString('base64')
const template = 'alpine-virt-3.23.4'
const request = { vmId: '_fleet', generation: 1, requestId: 'install', action: 'vm.install', template, newId: 'fresh' }

test('Alpine template pins a single named ISO with a fixed size and SHA-256 and disallows installer redirects', () => {
  assert.deepEqual(templates, [alpine])
  assert.equal(alpine.template, template)
  assert.equal(alpine.iso, 'alpine-virt-3.23.4-x86_64.iso')
  assert.equal(alpine.bytes, 70254592)
  assert.equal(alpine.sha256, 'f802033362595ad55de7bce00c500c51a756c94e229768afdcf7e68e49994c48')
  assert.equal(alpine.network, 'hostonly')
  assert.equal(alpine.diskGB, 1)
  for (const alternate of [
    { template: 'latest' }, { template: undefined }, { newId: '_fleet' }, { newId: 'D:\\other' },
    { iso: 'another.iso' }, { seedIso: 'other.iso' }, { host: '127.0.0.1' }, { user: 'root' },
    { network: 'nat' }, { sshConfig: 'config' }, { credentials: {} }, { workspace: 'elsewhere' },
    { privateKey: 'forbidden' }, { url: 'https://invalid.example/' }, { command: 'arbitrary' }
  ]) assert.throws(() => extract('run', { ...request, ...alternate }), fault('INVALID_ARGUMENT'))
})

test('vm.install refuses a profile collision, an existing directory or no registration writer before dispatch', async t => {
  const f = fixture(t)
  const c = { ...f.config, fleet: { root: f.root, clients: ['test'] } }
  let writes = 0
  const ctx = { deadline: Date.now() + 4000, beforeDispatch() { writes++ } }
  const invoke = replace => manage(c, undefined, 'vm.install', request, ctx, replace, f.runner)
  const save = () => assert.fail('registration should not be attempted')
  await assert.rejects(invoke(undefined), fault('CONFIG_INVALID'))
  c.profiles.fresh = { kind: 'ssh', hostRoot: f.root, workspace: '/work', alias: 'existing' }
  await assert.rejects(invoke(save), fault('VM_EXISTS'))
  delete c.profiles.fresh
  mkdirSync(join(f.root, 'machines', 'fresh'), { recursive: true })
  await assert.rejects(invoke(save), fault('VM_EXISTS'))
  assert.equal(writes, 0)
  assert.equal(existsSync(join(f.root, 'private-fresh')), false)
  assert.equal(f.calls.length, 0)
})

test('iso.fetch verifies an existing cache and rejects truncated or modified bytes without overwriting it', async t => {
  const f = fixture(t)
  const c = { ...f.config, fleet: { root: f.root, clients: ['test'] } }
  const cache = join(f.media, alpine.iso)
  const ctx = { deadline: Date.now() + 4000, beforeDispatch() { dispatches++ } }
  let dispatches = 0
  const fetch = () => manage(c, undefined, 'iso.fetch', { template }, ctx, undefined, f.runner)
  const bytes = Buffer.from('small offline cache fixture')
  writeFileSync(cache, bytes)
  await assert.rejects(fetch(), fault('MEDIA_INVALID'))
  // Exercise the same-size digest check with a tiny, test-local cache. No network or real ISO is required.
  const saved = { bytes: alpine.bytes, sha256: alpine.sha256 }
  try {
    alpine.bytes = bytes.length
    await assert.rejects(fetch(), fault('MEDIA_INVALID'))
    assert.deepEqual(readFileSync(cache), bytes)
    alpine.sha256 = createHash('sha256').update(bytes).digest('hex')
    const result = await fetch()
    assert.equal(result.verified, true)
    assert.equal(result.cached, true)
    assert.equal(result.sha256, alpine.sha256)
    const changed = Buffer.from(bytes)
    changed[0] ^= 1
    writeFileSync(cache, changed)
    await assert.rejects(fetchAlpine(f.root, ctx), fault('MEDIA_INVALID'))
    assert.deepEqual(readFileSync(cache), changed)
    assert.equal(readdirSync(f.media).some(name => name.endsWith('.partial')), false)
    assert.equal(dispatches, 3)
  } finally { Object.assign(alpine, saved) }
})

test('serial receipts require a complete line and a matching guest identity on VMnet1', () => {
  const iface = { family: 'IPv4', netmask: '255.255.255.0', address: '192.168.33.1' }
  const interfaces = { 'VMware Network Adapter VMnet1': [iface] }
  const line = 'AVM1 ' + nonce + ' 192.168.33.7 ' + publicKey
  const parse = str => parseSerial(str, nonce, interfaces)
  assert.deepEqual(parse('boot\n' + line + '\r\n'), { host: '192.168.33.7', key: publicKey })
  for (const malformed of [line, 'junk' + line + '\n', line + ' extra\n', line.slice(0, -1) + '\n', 'AVM-FAIL network\n']) {
    assert.equal(parse(malformed), undefined)
  }
  const forged = line.replace(publicKey, 'ssh-ed25519 ' + 'B'.repeat(68))
  assert.throws(() => parse(forged + '\n'), fault('PAIRING_REQUIRED'))
  assert.throws(() => parseSerial(line + '\n', nonce, { VMnet10: [iface] }), fault('PAIRING_REQUIRED'))
  assert.throws(() => parseSerial(line + '\n', nonce, { VMnet1: [{ ...iface, family: 'IPv6' }] }), fault('PAIRING_REQUIRED'))
})

// Parse the generated tar records directly. Never extract paths or execute the guest init script.
function members(bytes) {
  const archive = gunzipSync(bytes, { maxOutputLength: 256 * 1024 })
  const files = new Map()
  let offset = 0
  while (archive[offset]) {
    const header = archive.subarray(offset, offset + 512)
    const field = (start, size) => header.toString('utf8', start, start + size).split('\0')[0]
    const octal = (start, size) => parseInt(field(start, size), 8)
    assert.equal(field(257, 6), 'ustar')
    const check = Buffer.from(header)
    check.fill(32, 148, 156)
    assert.equal(octal(148, 8), check.reduce((sum, b) => sum + b, 0))
    const name = field(0, 100), size = octal(124, 12)
    assert.match(name, /^etc\//)
    assert.ok(!name.includes('..') && !files.has(name))
    assert.equal(octal(108, 8), 0)
    assert.equal(octal(116, 8), 0)
    files.set(name, { type: field(156, 1), mode: octal(100, 8), link: field(157, 100),
      text: archive.toString('utf8', offset + 512, offset + 512 + size) })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  assert.deepEqual(archive.subarray(offset), Buffer.alloc(1024))
  return files
}

test('Alpine static fallback is restricted to a single private /24 VMnet1 with duplicate address detection', () => {
  const nic = {family:'IPv4',address:'192.168.44.1',netmask:'255.255.255.0'}
  const candidate = fallbackAddress(nonce, {VMnet1:[nic]})
  assert.match(candidate, /^192\.168\.44\.\d+$/)
  assert.notEqual(candidate, nic.address)
  for (const nics of [{VMnet10:[nic]}, {VMnet1:[nic,nic]}, {VMnet1:[{...nic,address:candidate}]},
    {VMnet1:[{...nic,netmask:'255.255.0.0'}]}, {VMnet1:[{...nic,address:'203.0.113.1'}]}])
    assert.equal(fallbackAddress(nonce,nics),'')
  assert.throws(() => alpineSeed(publicKey,nonce,'a;exit'),fault('INSTALL_NETWORK'))
  const script=members(alpineSeed(publicKey,nonce,candidate)).get('etc/local.d/avm.start').text
  assert.ok(script.indexOf('arping -D')>script.indexOf('udhcpc')&&script.indexOf('ip addr add')>script.indexOf('arping -D'))
})

test('Alpine seed is a well-formed archive and includes the nonce and public key only', () => {
  assert.throws(() => alpineSeed(publicKey + '\nsecond key', nonce), fault('INSTALL_KEY'))
  assert.throws(() => alpineSeed(publicKey, nonce + ';'), fault('INSTALL_KEY'))
  const seed = alpineSeed(publicKey, nonce)
  assert.deepEqual(seed, alpineSeed(publicKey, nonce))
  const files = members(seed)
  assert.equal(files.get('etc/runlevels/default/local').type, '2')
  assert.equal(files.get('etc/runlevels/default/local').link, '/etc/init.d/local')
  assert.match(files.get('etc/apk/world').text, /openssh/)
  const script = files.get('etc/local.d/avm.start')
  assert.equal(script.mode, 0o700)
  assert.equal(script.type, '0')
  assert.ok(script.text.includes(publicKey) && script.text.includes(nonce))
  assert.match(script.text, /PasswordAuthentication no/)
  assert.match(script.text, /PermitRootLogin no/)
  assert.match(script.text, /AllowUsers avm/)
  assert.match(script.text, /DisableForwarding yes/)
  assert.match(script.text, /\/srv\/avm\/owner/)
  assert.match(script.text, /2097152/)
  assert.ok(script.text.indexOf('sha256sum /dev/sda') >= 0 && script.text.indexOf('sha256sum /dev/sda') < script.text.indexOf('mkfs.ext4'))
  assert.ok(![...files.values()].some(file => file.text.includes('PRIVATE KEY')))
})

test('Alpine boot patch requires one exact stanza and leaves all neighboring image bytes unchanged', () => {
  const stanza = Buffer.from('SERIAL 0 115200\nTIMEOUT 10\nPROMPT 1\nDEFAULT virt\n\nLABEL virt\nMENU LABEL Linux virt\n' +
    'KERNEL /boot/vmlinuz-virt\nINITRD /boot/initramfs-virt\nFDTDIR /boot/dtbs-virt\n' +
    'APPEND modules=loop,squashfs,sd-mod,usb-storage quiet \n')
  const prefix = Buffer.from([0, 1, 255, 35]), suffix = Buffer.from([233, 0, 254])
  const image = Buffer.concat([prefix, stanza, suffix])
  const patched = bootImage(Buffer.from(image))
  assert.equal(patched.length, image.length)
  assert.deepEqual(patched.subarray(0, prefix.length), prefix)
  assert.deepEqual(patched.subarray(-suffix.length), suffix)
  assert.ok(patched.includes('apkovl=/dev/sr1:iso9660:avm.apkovl.tar.gz'))
  assert.ok(patched.includes('console=ttyS0,115200'))
  for (const bad of [Buffer.alloc(30), Buffer.concat([stanza, stanza]), patched]) {
    const prior = Buffer.from(bad)
    assert.throws(() => bootImage(bad), fault('MEDIA_INVALID'))
    assert.deepEqual(bad, prior)
  }
})
