/**
 * The loading bar's numbers: asked with onProgress, importCadFile passes on what the native importer says of itself
 * on stderr ("P <stage> <0..1>": parse, transfer, mesh), from the worker thread too. Saying it changes nothing in
 * what the importer writes out.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { importCadFile, importCadFileInWorker } from '../src/core/step.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'test', 'fixtures', 'asm.step');

test('what the importer says on stderr reaches onProgress, in order, in the worker too; unasked, it is not asked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadgang-progress-')), fake = path.join(dir, 'occt'), args = path.join(dir, 'args');
  try {
    // says three stages, a line of OCCT's own chatter between them, then refuses the file
    fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${args}'\necho 'P parse 0.00' >&2\necho 'Total number of loaded entities 668.' >&2\necho 'P transfer 0.50' >&2\necho 'P mesh 1.00' >&2\nexit 1\n`, { mode: 0o755 });
    process.env.CADGANG_OCCT = fake;
    const buf = fs.readFileSync(fixture), want = [['parse', 0], ['transfer', 0.5], ['mesh', 1]];
    for (const run of [importCadFile, importCadFileInWorker]) {
      const said = [];
      await assert.rejects(run(buf, { name: 'asm.step', onProgress: (stage, fraction) => said.push([stage, fraction]) }), /Could not read/);
      assert.deepEqual(said, want, run.name);
    }
    await assert.rejects(importCadFile(buf, { name: 'asm.step' }), /Could not read/);
    const asked = fs.readFileSync(args, 'utf8').trim().split('\n').map((l) => l.split(' ').includes('progress'));
    assert.deepEqual(asked, [true, true, false]);
  } finally { delete process.env.CADGANG_OCCT; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the native importer writes the same bytes whether or not it reports progress', { skip: !fs.existsSync(path.join(root, 'bin', 'cadgang-occt')) && 'bin/cadgang-occt is not built' }, () => {
  const run = (...words) => execFileSync(path.join(root, 'bin', 'cadgang-occt'), ['step', fixture, '0.0008', '0.5', ...words], { maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.ok(run().equals(run('progress')));
  assert.ok(run('instances').equals(run('instances', 'progress')));
  assert.ok(run('instances').equals(run('progress', 'instances')), 'the words in either order');
});
