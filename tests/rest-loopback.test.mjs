import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {createServer} from 'node:https';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

// Use the bundled probe with a private trust root confined to a fresh Node process.
// The server models vmrest traffic. No Workstation service or VM is required.
if (process.env.AGENT_VMWARE_TEST_LOOPBACK === '1') test(
  'Workstation REST over localhost TLS validates trust, headers, limits, redirects and deadlines',
  {timeout: 40000}, async t => {
    const tmp = path.join(root, 'tmp');
    await mkdir(tmp, {recursive: true});
    const work = await mkdtemp(path.join(tmp, 'vmrest-'));
    assert.equal(await realpath(work), work);
    assert.equal(path.dirname(work), tmp);
    t.after(() => rm(work, {recursive: true, force: true, maxRetries: 4}));
    const cert = path.join(work, 'server.pem'), key = path.join(work, 'server.key');
    const env = {...process.env, TEMP: work, TMP: work, TMPDIR: work};
    delete env.NODE_TLS_REJECT_UNAUTHORIZED;
    delete env.NODE_EXTRA_CA_CERTS;
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-addext', 'extendedKeyUsage=serverAuth', '-keyout', key, '-out', cert],
      {cwd: work, env, windowsHide: true, timeout: 10000});

    const vmx = path.join(work, '测试 VM.vmx');
    const auth = Buffer.from('fixture:loopback').toString('base64');
    const inventory = '/api/vms', power = inventory + '/vm-01/power';
    const requests = [];
    let scenario;
    const server = createServer({key: await readFile(key), cert: await readFile(cert)}, (req, res) => {
      requests.push(req.url);
      if (req.method !== 'GET' || req.headers.authorization !== 'Basic ' + auth ||
          req.headers.accept !== 'application/vnd.vmware.vmw.rest-v1+json') {
        res.writeHead(403).end();
      } else if (req.url === inventory) {
        res.end(JSON.stringify([{path: vmx, id: 'vm-01'}]));
      } else if (req.url !== power) {
        res.writeHead(404).end();
      } else if (scenario === 'redirect') {
        res.writeHead(302, {Location: '/unexpected'}).end();
      } else if (scenario === 'denied') {
        res.writeHead(401).end('{"power_state":"paused"}');
      } else if (scenario === 'malformed') {
        res.end(Buffer.concat([Buffer.from('{"power_state":"paused","note":"'), Buffer.from([0xff]), Buffer.from('"}')]));
      } else if (scenario === 'oversize') {
        res.end('{"power_state":"paused"}' + ' '.repeat(2 * 1024 * 1024));
      } else if (scenario === 'stalled') {
        res.write('{"power_state":');
      } else {
        res.end('{"power_state":"paused"}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', {signal: AbortSignal.timeout(4000)});
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const origin = 'https://127.0.0.1:' + server.address().port;
    const child = `
      import {restProbe} from './dist/workstation/probe.js';
      const [origin, auth, vmx, budget] = process.argv.slice(1);
      try {
        const result = await restProbe(origin, auth)(vmx, {deadline: Date.now() + Number(budget)});
        console.log(JSON.stringify(result));
      } catch (e) {
        console.log(JSON.stringify({code: e.code}));
      }
    `;
    for (scenario of ['untrusted', 'trusted', 'denied', 'redirect', 'malformed', 'oversize', 'stalled']) {
      requests.length = 0;
      const {stdout} = await run(process.execPath, ['--input-type=module', '-e', child,
        origin, auth, vmx, scenario === 'stalled' ? '1500' : '5000'], {
        cwd: root, windowsHide: true, timeout: 8000,
        env: scenario === 'untrusted' ? env : {...env, NODE_EXTRA_CA_CERTS: cert}
      });
      assert.deepEqual(requests, scenario === 'untrusted' ? [] : [inventory, power], scenario);
      assert.deepEqual(JSON.parse(stdout), scenario === 'trusted'
        ? {state: 'paused', source: 'vmrest'} : {code: 'POWER_PROBE_FAILED'}, scenario);
    }
  }
);
