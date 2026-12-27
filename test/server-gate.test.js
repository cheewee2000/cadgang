// Who may do what on the server: cells (code) and the project folder are for this computer, a page on another site
// writes nothing, a name pointed at loopback reads nothing. And what one bad request must not do to the next.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const port = 5900 + (process.pid % 300), data = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-gate-'));
let server;
/** One request with exactly these headers (fetch will not send a made-up Host). */
const ask = (method, url, { headers = {}, body } = {}) => new Promise((done, fail) => {
  const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(payload && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}), ...(payload ? { 'content-length': payload.length } : {}), ...headers } }, (res) => {
    const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => { const buf = Buffer.concat(chunks); let json = null; try { json = JSON.parse(buf); } catch {} done({ status: res.statusCode, buf, json }); });
  });
  r.setTimeout(20000, () => r.destroy(new Error(`no answer: ${method} ${url}`)));
  r.on('error', fail); r.end(payload ?? undefined);
});
const VISITOR = { 'x-forwarded-for': '203.0.113.9' };   // what the hosted copy's proxy stamps on every request
const CELL = { id: 'gate_probe', prompt: 'a box', code: 'export default ({ brep }) => brep.box(1, 1, 1);' };

test.before(async () => {
  server = spawn(process.execPath, ['src/server/index.js'], { env: { ...process.env, CADGANG_PORT: String(port), CADGANG_DATA: data, CADGANG_DESKTOP: '', CADGANG_DISK_CACHE: '0', CADGANG_CAPTURE_DIR: data }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { if ((await ask('GET', '/api/health')).status === 200) return; } catch {} await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('server did not start');
});
test.after(() => { server?.kill(); fs.rmSync(data, { recursive: true, force: true }); });

test('a visitor cannot write a cell, name a project folder or export; this computer can', async () => {
  assert.equal((await ask('POST', '/api/cells', { headers: VISITOR, body: CELL })).status, 403);
  assert.equal((await ask('POST', '/api/cells/query', { headers: VISITOR, body: { expression: '1' } })).status, 403);
  assert.equal((await ask('POST', '/api/project', { headers: VISITOR, body: { dir: os.tmpdir() } })).status, 403);
  assert.equal((await ask('GET', '/api/cells/document', { headers: { ...VISITOR, 'x-cadgang-project': os.tmpdir() } })).status, 403, 'nor open a kernel on a folder it names');
  assert.equal((await ask('GET', '/api/cells/export/step?filename=x', { headers: VISITOR })).status, 403);
  assert.equal((await ask('GET', '/api/cells/document', { headers: VISITOR })).status, 200, 'it may still read the document');
  assert.notEqual((await ask('POST', '/api/cells', { body: CELL })).status, 403);
});

test('a name that is not this machine\'s reads no local file, though it arrives from loopback', async () => {
  const secret = path.join(data, 'secret.txt'); fs.writeFileSync(secret, 'not for a page');
  const url = `/api/view/file?path=${encodeURIComponent(secret)}`;
  assert.equal((await ask('GET', url, { headers: { host: `rebind.attacker.example:${port}` } })).status, 403);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `192.168.1.20:${port}`, `${os.hostname()}:${port}`]) assert.equal((await ask('GET', url, { headers: { host } })).status, 200, host);
});

test('a page on another site cannot write, the page itself can, behind a proxy too', async () => {
  const put = (headers) => ask('PUT', '/api/view/markup', { headers, body: { subject: '/tmp/x.step', markups: [] } });
  assert.equal((await put({ origin: 'https://evil.example' })).status, 403);
  assert.equal((await put({ origin: 'null' })).status, 403);
  assert.equal((await put({ host: `localhost:${port}`, origin: `http://localhost:${port}` })).status, 200);
  assert.equal((await put({ ...VISITOR, host: `127.0.0.1:${port}`, 'x-forwarded-host': 'www.example.com', origin: 'https://www.example.com' })).status, 200);
  assert.equal((await put({})).status, 200, 'no Origin: not a browser');
});

test('a visitor cannot store a page on this site or write a capture', async () => {
  assert.equal((await ask('POST', '/api/view/drawing/result', { headers: VISITOR, body: { subject: 'x.step', html: '<script>1</script>' } })).status, 403);
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.from('rest')]);
  assert.equal((await ask('POST', '/api/view/capture?name=v', { headers: { ...VISITOR, 'content-type': 'image/png' }, body: png })).status, 403);
});

test('files imported at the same moment each get their own model', async () => {
  const names = ['cube.stp', 'asm.step', 'rounded.step', 'nested.step'], files = names.map((n) => fs.readFileSync(`test/fixtures/${n}`));
  const open = (i, tag) => ask('POST', `/api/view/tessellate?name=${tag}-${names[i]}`, { headers: { 'content-type': 'application/octet-stream' }, body: files[i] }).then((r) => { assert.equal(r.status, 200); return r.buf; });
  const alone = []; for (let i = 0; i < names.length; i++) alone.push(await open(i, 'alone'));
  for (let round = 0; round < 3; round++) {
    const together = await Promise.all(names.map((_, i) => open(i, `r${round}`)));
    together.forEach((buf, i) => assert.ok(buf.equals(alone[i]), `${names[i]} came back as another file's model`));
  }
});

test('a malformed snapshot or markup does not leave the next request hanging', async () => {
  const png = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64')}`;
  assert.equal((await ask('POST', '/api/view/snapshot', { body: { png, subject: 5 } })).status, 200);
  assert.equal((await ask('PUT', '/api/view/markup', { body: { subject: '5', markups: [null, { id: 'a', text: 'note' }] } })).status, 200);
  assert.equal((await ask('GET', `/api/view/screen?dir=${encodeURIComponent('/projA')}`)).status, 200);
  assert.equal((await ask('GET', `/api/view/markup/open?dir=${encodeURIComponent('/projA')}`)).status, 200);
});

test('a session\'s markup tools act on the file in its own folder, not the window touched last', async () => {
  const png = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64')}`;
  for (const subject of ['/projA/a.step', '/projB/b.step']) {
    await ask('POST', '/api/view/snapshot', { body: { png, subject } });
    await ask('PUT', '/api/view/markup', { body: { subject, markups: [{ id: subject, text: 'note' }] } });
  }
  assert.equal((await ask('GET', '/api/view/markup', { headers: { 'x-cadgang-project': '/projA' } })).json.subject, '/projA/a.step');
  assert.equal((await ask('GET', '/api/view/markup')).json.subject, '/projB/b.step', 'a window, naming no folder: the last one');
});

test('the frames kept are the newest few, not one per file ever opened', async () => {
  const png = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n', 'latin1').toString('base64')}`;
  for (let i = 0; i < 20; i++) await ask('POST', '/api/view/snapshot', { body: { png, subject: `/many/${i}/part.step` } });
  const of = async (i) => (await ask('GET', `/api/view/screen?dir=${encodeURIComponent(`/many/${i}`)}`)).json.screen.subject;
  assert.equal(await of(19), '/many/19/part.step');
  assert.equal(await of(0), '/many/19/part.step', 'the oldest is gone: the newest of all answers');
});

test('a choice made while nobody waited is heard by the next wait, once', async () => {
  const box = (n) => ({ label: `box ${n}`, prompt: `box ${n}`, code: `export default ({ brep }) => brep.box(${n}, ${n}, ${n});` });
  const proposed = await ask('POST', '/api/cells/options', { body: { options: [box(1), box(2)] } });
  assert.equal(proposed.status, 200, proposed.buf.toString().slice(0, 300));
  assert.equal((await ask('POST', '/api/cells/options/choose', { body: { i: 1 } })).status, 200);
  const heard = (await ask('GET', '/api/cells/options?wait=2')).json;
  assert.equal(heard.set?.chosen, 1);
  assert.equal(heard.timedOut, false);
  assert.equal((await ask('GET', '/api/cells/options?wait=1')).json.set, null);
});
