/** The app's first launch installs the cadgang-notes mod into Claude Code once, and never again. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupClaude, connectClaude } from '../src/server/claude-setup.js';

const fake = (list, installOk = true) => { const calls = []; return { calls, run: async (_bin, args) => { calls.push(args.slice(0, 2).join(' ')); return args[1] === 'list' ? { ok: true, stdout: list } : { ok: installOk, stdout: '' }; } }; };
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-setup-'));

test('installs once, then leaves Claude Code alone', async () => {
  const dataDir = dir(), f = fake('[]');
  assert.equal(await setupClaude({ dataDir, root: '/app', bin: 'claude', run: f.run, log() {} }), 'installed');
  assert.deepEqual(f.calls, ['plugin list', 'plugin install']);
  assert.equal(await setupClaude({ dataDir, root: '/app', bin: 'claude', run: f.run, log() {} }), 'done before');
  assert.equal(f.calls.length, 2);   // a mod the person removed is not put back
});

test('a mod already installed is left as it is', async () => {
  const f = fake('[{"id":"cadgang-notes@cadgang"}]');
  assert.equal(await setupClaude({ dataDir: dir(), root: '/app', bin: 'claude', run: f.run, log() {} }), 'already installed');
  assert.deepEqual(f.calls, ['plugin list']);
});

test('no Claude Code, or a failed install, leaves no marker: the next launch tries again', async () => {
  const a = dir(), b = dir();
  assert.equal(await setupClaude({ dataDir: a, root: '/app', bin: null, run: fake('[]').run }), 'no claude');
  assert.equal(await setupClaude({ dataDir: b, root: '/app', bin: 'claude', run: fake('[]', false).run, log() {} }), 'failed');
  assert.equal(fs.existsSync(path.join(a, 'claude-mod.json')) || fs.existsSync(path.join(b, 'claude-mod.json')), false);
});

/** CADgang's tools go into Claude Code once, run by the app's own node from the app's own copy. */
const mcp = (has, addOk = true) => { const calls = []; return { calls, run: async (_bin, args) => { calls.push(args); return { ok: args[1] === 'get' ? has : addOk, stdout: '' }; } }; };

test('connects once, with the app\'s node and the app\'s copy', async () => {
  const dataDir = dir(), f = mcp(false);
  assert.equal(await connectClaude({ dataDir, root: '/app', node: '/app/node', bin: 'claude', run: f.run }), 'connected');
  assert.deepEqual(f.calls[1], ['mcp', 'add', '--scope', 'user', 'cadgang', '--', '/app/node', '/app/src/mcp/index.js']);
  assert.equal(await connectClaude({ dataDir, root: '/app', node: '/app/node', bin: 'claude', run: f.run }), 'removed');   // taken out later: left out
  assert.equal(f.calls.length, 3);
});

test('already connected is left as it is; no Claude Code or a failed add says so and tries again next launch', async () => {
  const has = mcp(true);
  assert.equal(await connectClaude({ dataDir: dir(), root: '/app', bin: 'claude', run: has.run }), 'connected');
  assert.equal(has.calls.length, 1);
  assert.equal(await connectClaude({ dataDir: dir(), root: '/app', bin: null, run: mcp(false).run }), 'no claude');
  const d = dir();
  assert.equal(await connectClaude({ dataDir: d, root: '/app', bin: 'claude', run: mcp(false, false).run }), 'failed');
  assert.equal(fs.existsSync(path.join(d, 'claude-mcp.json')), false);
});
