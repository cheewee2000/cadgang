/**
 * A topology answer a model can afford to read: an assembly's says which numbers are which body's and can be asked
 * for one body or one list, and the MCP tool writes a face or an edge on one line. Nothing is renumbered by any of it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { initBrep, beginBrepScope } from '../src/core/brep.js';
import * as ops from '../src/core/ops.js';
import { topology } from '../src/core/query.js';
import { registerCellTools } from '../src/mcp/cells.js';

await initBrep();

const inScope = (fn) => { const s = beginBrepScope(); try { return fn(); } finally { s.dispose(); } };
const assembly = () => {
  const plate = ops.hole(ops.box(40, 30, 5), [0, 0, 5], 4), post = ops.translate(ops.cylinder(3, 10), [10, 0, 5]);
  return ops.compound(plate, post, ops.translate(post, [-20, 0, 0]));
};

test('an assembly lists each body with its face and edge numbers, and body and only narrow the answer without renumbering', () => inScope(() => {
  const asm = assembly(), all = topology(asm, { name: 'rig' });
  assert.deepEqual(all.bodies, [
    { name: 'rig', faces: [0, 6], edges: [0, 14] }, { name: 'rig 2', faces: [7, 9], edges: [15, 17] }, { name: 'rig 3', faces: [10, 12], edges: [18, 20] },
  ]);
  // a span is that body: the plate's seven faces lie within the plate, a post's three stand on it
  assert.ok(all.faces.slice(0, 7).every((f) => f.bbox.max[2] <= 5) && all.faces.slice(7).every((f) => f.bbox.min[2] >= 5));

  const post = topology(asm, { body: 'rig 2', name: 'rig' });
  assert.deepEqual([post.faces, post.edges], [all.faces.slice(7, 10), all.edges.slice(15, 18)], 'the same records under the same numbers');
  assert.deepEqual([post.counts, post.bodies, post.features.holes], [all.counts, all.bodies, []], 'the whole is still described, and the plate\'s hole is not the post\'s');
  assert.deepEqual(topology(asm, { body: 0 }).features, all.features);
  assert.deepEqual(Object.keys(topology(asm, { only: 'holes' })), ['bbox', 'counts', 'bodies', 'features']);
  assert.deepEqual(topology(asm, { body: '2', only: 'edges' }).edges.map((e) => e.i), [18, 19, 20]);
  assert.equal(topology(asm, { only: 'faces' }).edges, undefined);

  assert.throws(() => topology(asm, { body: 'ri', name: 'rig' }), /no single body 'ri'\. The bodies: 0 rig; 1 rig 2; 2 rig 3/);
  assert.throws(() => topology(asm, { only: 'vertices' }), /only is 'faces', 'edges' or 'holes'/);
  // one body has no list, and is what it was
  const plate = ops.box(10, 10, 10);
  assert.deepEqual(Object.keys(topology(plate)), ['bbox', 'counts', 'features', 'faces', 'edges']);
  assert.throws(() => topology(plate, { body: 'plate' }), /not numbered body by body/);
}));

test('the MCP tool writes a record a line, drops what says nothing, and a long answer opens with how to ask for less', async () => {
  const tools = {}, asked = [];
  let answer;
  registerCellTools({ registerTool: (name, _def, fn) => { tools[name] = fn; } }, { call: async (route) => { asked.push(route); return answer; }, ok: (o) => o, fail: (e) => { throw e; } });
  // as the server sends it: through JSON
  const served = JSON.parse(JSON.stringify(inScope(() => ({ cell: 'rig', revision: 1, ...topology(assembly(), { name: 'rig' }), measures: { bodies: 3 } }))));
  answer = served;
  const short = await tools.cadgang_cells_topology({ cell: 'rig', body: 1, only: 'faces' }), text = short.content[0].text, read = JSON.parse(text);
  assert.deepEqual(asked, ['/cells/topology?cell=rig&body=1&only=faces']);
  assert.ok(text.length < JSON.stringify(served, null, 2).length / 2.5, 'indented, it was over twice as long');
  assert.equal(text.split('\n').filter((l) => l.startsWith('{"i":')).length, served.faces.length + served.edges.length, 'one line each');
  assert.ok(!/null|"type":"(face|edge)"/.test(text) && read.note === undefined);
  // nothing else went: with the type and the nulls put back, each record is the one served
  const whole = (kind, keys) => read[`${kind}s`].map((d) => ({ ...Object.fromEntries(keys.map((k) => [k, null])), ...d, type: kind }));
  assert.deepEqual(whole('face', ['normal', 'radius']), served.faces);
  assert.deepEqual(whole('edge', ['direction', 'radius']), served.edges);
  assert.deepEqual(read.features, served.features);

  // 300 faces: long enough to be told how to read less of it
  answer = { ...served, faces: Array.from({ length: 300 }, (_, i) => ({ ...served.faces[0], i })) };
  const long = JSON.parse((await tools.cadgang_cells_topology({})).content[0].text);
  assert.match(Object.keys(long)[0] === 'note' && long.note, /^This answer is \d+ characters\. To read less, with the same numbers: body \(one of 'bodies': rig; rig 2; rig 3\), only: 'faces', 'edges' or 'holes', or cadgang_cells_query/);
  assert.equal(long.faces.length, 300, 'and all of it is there');
});
