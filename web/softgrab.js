// A hand on the cloth, in the viewer's joint mode. The file on screen is a softgoods drape (a GLB that
// cadgang_softgoods_export wrote): a frozen mesh. Pressed on and dragged, it comes alive: the page's own cloth solver
// (web/softgoods-worker.js) takes the open design (GET api/softgoods/simulation-input) with every piece started where
// the file has it (an arrangement row's `start`, web/softgoods-start.js), and the cloth under the pointer goes where
// the pointer goes. Let go and it falls back into its drape on the body.
//
// The solver's step is 1/120 s of cloth and costs more than that to compute, so this is slow motion; and it runs on a
// coarser mesh than the export's, which each body takes on at the first frame.
// ponytail: TARGET mm edges, the same for every design (a jacket steps in ~50 ms at 60). A finer live mesh needs a
// faster solver; the file's own wrinkles carried on the coarse motion would hide the swap.
import * as THREE from 'three';

const TARGET = 60, REACH = 45;   // mm: the live mesh's edge, and how far round the pointer the hand holds
const REST = 0.02, RESTED = 30, LONGEST = 1500;   // at rest: the cloth moved less than this (mm a step, root mean square, the server's own measure) for this many steps; and it is left alone this many steps after the hand lets go, at rest or not

/**
 * bodies: the file's cloth meshes by piece id. toFile: Matrix4, the solver's frame (mm, z up, the body facing -y) to the
 * bodies' geometry. mmPerUnit: the file's texture scale. adopt(mesh): the body is about to change shape (drop what was
 * drawn from the old one). drop(mesh): a body of the file that is no piece of the design (hide it). file: the drape's
 * path, by which the server finds its design. say(text, isError). Points given to grab and drag are in the bodies' geometry frame.
 */
export function createSoftGrab({ bodies, toFile, mmPerUnit = 1000, file = '', adopt = () => {}, drop = () => {}, say = () => {} }) {
  const toSolver = toFile.clone().invert(), v = new THREE.Vector3(), solver = (p) => v.copy(p).applyMatrix4(toSolver).toArray();
  const worker = new Worker(new URL('./softgoods-worker.js', import.meta.url), { type: 'module' });
  const bodyOf = (id) => bodies.get(id) ?? bodies.get(THREE.PropertyBinding.sanitizeNodeName(id));   // the glTF loader tidies node names
  let meshes = null, last = null, still = 0, free = 0, held = false, running = false, over = false;
  const run = (on) => { if (on === running || over) return; running = on; worker.postMessage({ type: on ? 'run' : 'pause' }); };

  const ready = (async () => {
    const res = await fetch(`api/softgoods/simulation-input?target=${TARGET}`, { headers: file ? { 'X-Cadgang-File': encodeURIComponent(file) } : {} }), input = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(input.error || `HTTP ${res.status}`);
    const rows = new Map((input.arrangement || []).map((a) => [a.pattern, a])); let found = 0;
    for (const m of input.meshes || []) {
      const g = bodyOf(m.id)?.geometry, uv = g?.getAttribute('uv'), at = g?.getAttribute('position'); if (!uv || !g.index) continue;
      const xyz = new Float64Array(at.count * 3), flat = new Float64Array(at.count * 2);
      for (let i = 0; i < at.count; i++) { v.fromBufferAttribute(at, i).applyMatrix4(toSolver).toArray(xyz, i * 3); flat[i * 2] = uv.getX(i) * mmPerUnit; flat[i * 2 + 1] = (1 - uv.getY(i)) * mmPerUnit; }
      rows.set(m.id, { ...rows.get(m.id), pattern: m.id, start: { uv: flat, xyz, triangles: g.index.array.slice() } }); found++;   // slice: the file's own array is a window on the whole file, and a message would carry all of it
    }
    // What the file has and the design does not cannot follow the cloth (a piece since removed, lines drawn on the drape): left
    // where it was it would stand over the cloth as it moves, so it goes. Mostly strangers: the wrong design, and nothing starts.
    meshes = new Map(input.meshes.map((m) => [m.id, m]));
    const left = [...bodies.values()].filter((b) => ![...meshes.keys()].some((id) => bodyOf(id) === b)), strangers = left.filter((b) => b.geometry.getAttribute('uv')).length;
    if (!found || strangers > found) throw new Error('this drape is not of the softgoods design that is open, nor of one in its own folder (cadgang/softgoods.json): open its project, or export the drape again');
    left.forEach(drop);
    worker.postMessage({ type: 'init', input: { ...input, arrangement: [...rows.values()], live: true } });
    const missing = input.meshes.length - found;
    say(`cloth is live: ${found} piece${found === 1 ? '' : 's'} on a ${TARGET} mm mesh, in slow motion${missing ? ` · ${missing} piece${missing === 1 ? ' is' : 's are'} newer than this file and not shown: export the drape again` : ''}${left.length ? ` · hidden, as ${left.length === 1 ? 'it does' : 'they do'} not move with the cloth: ${left.map((b) => b.userData.name).join(', ')}` : ''}`);
  })();
  ready.catch((e) => { over = true; worker.terminate(); say(`cloth: ${e.message}`, true); });
  const post = (m) => ready.then(() => { if (!over) worker.postMessage(m); }, () => {});

  worker.onmessage = ({ data: f }) => {
    if (f.type !== 'frame' || over) return;
    const P = f.positions, e = toFile.elements;
    for (const p of f.pieces) {
      const m = bodyOf(p.id); if (!m) continue;
      const g = m.geometry;
      if (g.userData.softLive !== worker) {   // the first frame: the body takes the solver's mesh, in place (what else holds the geometry sees it too)
        adopt(m);
        for (const k of Object.keys(g.attributes)) g.deleteAttribute(k);
        g.setIndex(new THREE.BufferAttribute(Uint32Array.from(p.triangles), 1));
        g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(p.count * 3), 3));
        g.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(meshes.get(p.id).uv, (x, i) => (i % 2 ? 1 - x / mmPerUnit : x / mmPerUnit)), 2));
        g.userData.softLive = worker;
      }
      const at = g.getAttribute('position'), a = at.array;
      for (let i = 0; i < p.count; i++) {
        const x = P[(p.off + i) * 3], y = P[(p.off + i) * 3 + 1], z = P[(p.off + i) * 3 + 2];
        a[i * 3] = e[0] * x + e[4] * y + e[8] * z + e[12]; a[i * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13]; a[i * 3 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
      }
      at.needsUpdate = true; g.computeVertexNormals(); g.computeBoundingBox(); g.computeBoundingSphere(); g.boundsTree = null;   // the ray tree is of the old shape: the next ray builds it again
    }
    // Let go, the cloth is stepped until it has stopped: nothing runs behind a still picture.
    let sum = Infinity; if (last?.length === P.length) { sum = 0; for (let i = 0; i < P.length; i++) sum += (P[i] - last[i]) ** 2; }
    last = P; free = held ? 0 : free + 1; still = !held && Math.sqrt(sum / (P.length / 3)) < REST ? still + 1 : 0;
    if (still >= RESTED || free >= LONGEST) run(false);
  };

  return {
    ready,
    grab(p) { held = true; still = 0; post({ type: 'grab', at: solver(p), radius: REACH }).then(() => run(true)); },
    drag(p) { post({ type: 'drag', to: solver(p) }); },
    release() { held = false; post({ type: 'release' }); },
    dispose() { over = true; worker.terminate(); },
  };
}
