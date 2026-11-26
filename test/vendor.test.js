// The page imports three's addons from web/vendor (no bundler, no CDN): one that is not there blanks the whole viewer,
// and a Draco glTF does not open without its decoder beside the loader.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const WEB = path.join(import.meta.dirname, '..', 'web');

test('every three addon the page imports is vendored', () => {
  for (const f of fs.readdirSync(WEB).filter((x) => x.endsWith('.js')))
    for (const [, p] of fs.readFileSync(path.join(WEB, f), 'utf8').matchAll(/from 'three\/addons\/([^']+)'/g))
      assert.ok(fs.existsSync(path.join(WEB, 'vendor/jsm', p)), `${f} imports three/addons/${p}`);
});

test('a Draco glTF has its decoder', () => {
  assert.match(fs.readFileSync(path.join(WEB, 'view.js'), 'utf8'), /setDRACOLoader/);
  for (const f of ['draco_wasm_wrapper.js', 'draco_decoder.wasm']) assert.ok(fs.existsSync(path.join(WEB, 'vendor/jsm/libs/draco/gltf', f)), f);
});
