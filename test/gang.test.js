// Post to gang: the next version's name, and what goes to cadgang.com.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { nextLabel, gangPost, gangProjects } from '../src/server/gang.js';

test('the next version is named after the newest', () => {
  assert.equal(nextLabel('v2', 2), 'v3');
  assert.equal(nextLabel('v2.5', 3), 'v3');
  assert.equal(nextLabel('first cut', 4), 'v5');
  assert.equal(nextLabel('', 0), 'v1');
});

const reply = (status, d) => ({ ok: status < 300, status, json: async () => d });

test('a new version sends the file, the picture, the name and the note', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gang-'));
  const file = path.join(dir, 'bench.step');
  await fs.writeFile(file, 'ISO-10303-21;');
  let sent;
  const fetch = async (url, init) => { sent = { url, init }; return reply(200, { slug: 'slat-bench', n: 4 }); };
  const { url } = await gangPost({ paths: [file], png: Buffer.from('png').toString('base64'), slug: 'slat-bench', label: 'v3', note: 'wider slats' }, { fetch, token: 'cg_t' });
  assert.ok(sent.url.endsWith('/api/projects/slat-bench/versions'));
  assert.equal(sent.init.headers.authorization, 'Bearer cg_t');
  const f = sent.init.body;
  assert.deepEqual(f.getAll('files').map((x) => x.name), ['bench.step', 'bench.png']);
  assert.equal(f.get('label'), 'v3');
  assert.equal(f.get('note'), 'wider slats');
  assert.equal(f.get('title'), null);
  assert.ok(url.endsWith('/p/slat-bench?v=4'));
});

test('a new project needs a name, only a file the viewer opens is posted, and a refused token says to make a new one', async () => {
  await assert.rejects(gangPost({ paths: ['/etc/hosts'], title: 'x' }, { fetch: async () => reply(200, {}), token: 't' }), /not a file the viewer opens/);
  await assert.rejects(gangPost({ paths: ['/x.step'], title: ' ' }, { fetch: async () => reply(200, {}), token: 't' }), /name/);
  await assert.rejects(gangProjects({ fetch: async () => reply(401, {}), token: 't' }), /make a new one on Start/);
});
