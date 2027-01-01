/**
 * COMPARE WITH…: another revision of the file on screen, drawn over it, and the list of what changed.
 *
 * The list is src/core/compare.js (served at core/compare.js), run on the meshes the page holds: the bodies on
 * screen against the other file's, read by the page's own loaders. The file on screen is the NEW revision and the
 * one picked the OLD, until SWAP says otherwise.
 *
 * The picture: a body that did not change is grey. Anything else is drawn in a light base with a flat colour
 * multiplied over it, red for the old revision and green for the new. Where an old and a new surface lie in the
 * same place both colours land on the one base and it reads dark grey; where only one of them is, it reads red or
 * green. No booleans: the depth buffer does it. The two multiplied layers with depth writes off are
 * bdlucas1/diff3d's (MIT); here they sit on an opaque base, so the picture is the same on a dark background.
 *
 * The model itself is not touched: it is hidden while its stand-ins show, and each stand-in follows its body
 * (explode, a hidden body, the section cut). Leaving puts the view back as it was, camera too. Nothing of this is
 * saved: not in a .cadgang project, not in undo.
 */

// sRGB, and chosen so red × green is a grey (0.36 of the base), not a brown
const RED = [1, 0.36, 0.45], GREEN = [0.36, 1, 0.8], GREY = 0xb9b8b3, BASE = 0xe6e6e6;
const css = (rgb) => `rgb(${rgb.map((v) => Math.round(v * 255)).join(' ')})`;

export function createCompare({ THREE, scene, model, panel, rot, orbit, edgeMaterial, read, pick, fit, showModel, clip, edgesOn, label, fmtLen, fileName, say, render }) {
  let wait = false, on = null;   // wait: the next file that arrives is the other revision. on: { name, theirs: [{name, path, geo, lines, faces, cad}], group, mats, flip, show, result, rows, mine, before }
  const lit = (color) => new THREE.MeshStandardMaterial({ color, metalness: 0, roughness: 0.6, side: THREE.DoubleSide });
  const tint = (rgb) => new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(...rgb, THREE.SRGBColorSpace), side: THREE.DoubleSide, transparent: true, blending: THREE.MultiplyBlending,
    depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });   // pulled forward a hair: a surface in the same place as the one in front still lands on it

  /** A mesh's numbers as the core reads them, in the file's own frame (the page keeps a turned model's geometry turned). */
  const back = () => (Math.abs(rot.w) > 1 - 1e-9 ? null : new THREE.Matrix4().makeRotationFromQuaternion(rot.clone().invert()));
  const plain = (at, M, dir = false) => {   // dir: normals, which turn but do not travel
    if (!at) return null;
    const flat = at.array instanceof Float32Array && !at.isInterleavedBufferAttribute && !at.normalized && at.itemSize === 3;
    if (flat && !M) return at.array;
    const out = new Float32Array(at.count * 3), v = new THREE.Vector3();
    for (let i = 0; i < at.count; i++) { v.fromBufferAttribute(at, i); if (M) dir ? v.transformDirection(M) : v.applyMatrix4(M); v.toArray(out, i * 3); }
    return out;
  };
  // normals only from a B-rep import, where they are the surface's own: a mesh file's are made up from its facets
  const body = (name, path, geo, cad, faces, M) => ({ name, path, positions: plain(geo.getAttribute('position'), M), indices: geo.index?.array ?? null, normals: cad ? plain(geo.getAttribute('normal'), M, true) : null, faces: faces?.length || null });

  function clear() {
    if (!on?.group) return;
    scene.remove(on.group);
    for (const m of Object.values(on.mats)) m.dispose();
    on.group = null;
    showModel(true);   // until the next stand-ins are built
  }

  const forget = () => { clear(); for (const p of on?.theirs ?? []) { p.geo.dispose(); p.lines?.dispose(); } };

  async function build() {
    const now = on, { compareBodies } = await import('./core/compare.js');
    if (on !== now) return;   // left while the module came
    const mine = model.children.filter((m) => m.isMesh), M = back();
    // a body named for its file (an STL) has no name of its own: bracket_v2.stl is not bracket_v1.stl renamed
    // a repeated part is drawn from the first one's geometry (view.js homed): its own numbers are those, carried to where it sits
    const at = (m) => (m.userData.home ? (M ? M.clone().multiply(m.userData.home) : m.userData.home) : M);
    const a = mine.map((m) => body(m.userData.name === m.userData.file ? '' : m.userData.name, m.userData.path, m.geometry, !!m.userData.faces, m.userData.faces, at(m)));
    const b = on.theirs.map((p) => body(p.name, p.path, p.geo, p.cad, p.faces, null));
    const result = on.flip ? compareBodies(a, b) : compareBodies(b, a), my = on.flip ? 'old' : 'new', their = on.flip ? 'new' : 'old';
    clear();
    const group = new THREE.Group(), mats = { grey: lit(GREY), base: lit(BASE), old: tint(RED), new: tint(GREEN) };
    const stand = (geo, mat, side, follow, turned, lines) => {
      const o = new THREE.Mesh(geo, mat);
      Object.assign(o.userData, { side, follow, turned });
      o.matrixAutoUpdate = false; o.raycast = () => {};
      if (lines) { const l = new THREE.LineSegments(lines, edgeMaterial); l.raycast = () => {}; o.add(l); }
      group.add(o);
      return o;
    };
    const coloured = (geo, side, follow, turned, lines) => [stand(geo, mats.base, side, follow, turned, lines), stand(geo, mats[side], side, follow, turned, null)];
    const changed = new Map(result.changes.filter((c) => c.change !== 'renamed').flatMap((c) => [[`old${c.old}`, c], [`new${c.new}`, c]]));
    const partner = (c) => (c?.[my] != null ? mine[c[my]] : null);   // the body on screen a change is about: its stand-ins move with it
    const rows = new Map();   // change → its stand-ins, for framing
    const keep = (c, list) => rows.set(c, [...(rows.get(c) ?? []), ...list]);
    mine.forEach((m, i) => {
      const c = changed.get(my + i), lines = m.userData.edges?.geometry;
      if (c) keep(c, coloured(m.geometry, my, m, false, lines)); else stand(m.geometry, mats.grey, 'both', m, false, lines);
    });
    on.theirs.forEach((p, i) => { const c = changed.get(their + i); if (c) keep(c, coloured(p.geo, their, partner(c), true, p.lines)); });
    for (const c of result.changes) if (c.change === 'renamed') keep(c, group.children.filter((o) => o.userData.follow === mine[c[my]]));
    scene.add(group);
    Object.assign(on, { group, mats, result, rows, mine });
    frame(); paint();
  }

  /** Every frame while comparing: the model stays hidden, and each stand-in goes where its body is. */
  function frame() {
    if (!on?.group) return;
    showModel(false);
    const R = new THREE.Matrix4().makeRotationFromQuaternion(rot), planes = clip(), edges = edgesOn();
    for (const m of Object.values(on.mats)) m.clippingPlanes = planes;
    for (const o of on.group.children) {
      const { side, follow, turned } = o.userData;
      o.visible = (side === 'both' || on.show === 'both' || on.show === side) && (!follow || follow.visible);
      if (follow) o.matrix.copy(follow.matrixWorld); else o.matrix.identity();
      if (turned) o.matrix.multiply(R);   // the other file's numbers are in its own frame
      o.matrixWorldNeedsUpdate = true;
      if (o.children[0]) o.children[0].visible = edges;
    }
  }

  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  const signed = (v, digits = 2) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}`;
  const box = (b) => `${fmtLen(b[3] - b[0])} × ${fmtLen(b[4] - b[1])} × ${fmtLen(b[5] - b[2])}`;
  const SWATCH = { changed: [RED, GREEN], moved: [RED, GREEN], added: [GREEN, GREEN], removed: [RED, RED], renamed: null };
  function what(c) {   // [the row's words, its tip]
    if (c.change === 'moved') return [`${fmtLen(c.distance)}${c.turned ? ` · ${c.turned}°` : ''}`, `Moved ${fmtLen(c.distance)} (${c.by.map((v) => signed(v)).join(', ')} mm)${c.turned == null ? '; how far it turned cannot be told (its shape hides it)' : `, turned ${c.turned}°`}`];
    if (c.change === 'changed') return [c.volume.percent == null ? 'shape' : `${signed(c.volume.percent)}%`, `Volume ${c.volume.old} → ${c.volume.new} mm³ (${signed(c.volume.delta, 3)})\nSize ${box(c.box.old)} → ${box(c.box.new)}${c.faces ? `\nFaces ${c.faces.old} → ${c.faces.new}` : ''}`];
    if (c.change === 'renamed') return [`was ${c.was}`, `Renamed: the same shape in the same place, called ${c.was} before`];
    return ['', `${c.change === 'added' ? 'Only in the new revision' : 'Only in the old revision'}: ${box(c.box)}, ${c.volume} mm³`];
  }
  function paint() {
    panel.hidden = !wait && !on;
    if (panel.hidden) return;
    const button = (text, title, onclick, lit = false) => el('button', { className: `ghost${lit ? ' on' : ''}`, textContent: text, title, onclick });
    const head = el('div', { className: 'joints-head' }, el('span', { textContent: 'Compare' }), button('×', 'Leave compare: the view as it was', leave));
    // waiting: the next file dropped on the window, picked, or opened from Finder is the other revision
    const waiting = wait ? [el('div', { className: 'cmp-note', textContent: `Drop the other revision of ${fileName()} on the window, or` }), el('div', { className: 'cmp-bar' }, button('Choose a file…', 'Pick the other revision', pick))] : [];
    if (!on?.result) return panel.replaceChildren(head, ...waiting, ...(on ? [el('div', { className: 'cmp-note', textContent: `comparing with ${on.name}…` })] : []));
    const { result: r } = on, names = on.flip ? [fileName(), on.name] : [on.name, fileName()];
    const sides = ['old', 'new', 'both'].map((s) => button(s, { old: `Only the old revision (${names[0]})`, new: `Only the new revision (${names[1]})`, both: 'Both, one over the other' }[s], () => { on.show = s; frame(); paint(); }, on.show === s));
    const total = Object.entries(r.counts).filter(([k, n]) => n && k !== 'unchanged').map(([k, n]) => `${n} ${k}`).join(' · ');
    panel.replaceChildren(head, ...waiting,
      el('div', { className: 'cmp-note', title: `Old: ${names[0]}\nNew: ${names[1]}` }, el('span', { className: 'cmp-sw', style: `background:${css(RED)}` }), ` ${names[0]} → `, el('span', { className: 'cmp-sw', style: `background:${css(GREEN)}` }), ` ${names[1]}`),
      el('div', { className: 'cmp-bar' }, ...sides, button('Swap', 'Which revision is the old one: the file picked, until swapped', () => { on.flip = !on.flip; build(); }), ...(wait ? [] : [button('Other file…', 'Compare with another file instead', () => { wait = true; paint(); })])),
      el('div', { className: 'cmp-note', textContent: r.same ? `No change: ${r.counts.unchanged} ${r.counts.unchanged === 1 ? 'body' : 'bodies'}, the same in both` : `${total} · ${r.counts.unchanged} unchanged` }),
      ...r.changes.map((c) => {
        const m = c[on.flip ? 'old' : 'new'] != null ? on.mine[c[on.flip ? 'old' : 'new']] : null, [words, tip] = what(c), sw = SWATCH[c.change];
        return el('div', { className: 'cmp-row', title: `${tip}\nClick: frame it`, onclick: () => frameRow(c) },
          el('span', { className: 'cmp-sw', style: `background:${sw ? `linear-gradient(90deg, ${css(sw[0])} 50%, ${css(sw[1])} 50%)` : `#${GREY.toString(16)}`}` }),
          el('span', { className: 'cmp-name', textContent: c.name || (m && label(m)) || 'body' }), el('span', { className: 'cmp-what', textContent: `${c.change}${words ? ` ${words}` : ''}` }));
      }));
  }
  function frameRow(c) {
    const b = new THREE.Box3();
    for (const o of on.rows.get(c) ?? []) { o.updateWorldMatrix(false, false); b.union(new THREE.Box3().copy(o.geometry.boundingBox ?? (o.geometry.computeBoundingBox(), o.geometry.boundingBox)).applyMatrix4(o.matrixWorld)); }
    if (!b.isEmpty()) fit(b);
  }

  /** Files that arrive while Compare with… waits are the other revision: [{name, buffer}] dropped or picked, [{name, path}] from the shell. True when taken. */
  function take(files) {
    if (!wait || !files?.length) return false;
    wait = false;
    if (!model.children.some((m) => m.isMesh)) { say('open a model first, then compare another revision with it', true); paint(); return true; }
    const before = on?.before ?? { yaw: orbit.yaw, pitch: orbit.pitch, dist: orbit.dist, target: orbit.target.clone(), render: render.on };
    if (render.on) render.set(false);   // the render draws the model itself, not its stand-ins
    forget();
    on = { name: files.map((f) => f.name).join(' + '), theirs: [], flip: false, show: 'both', before };
    const mine = on;
    paint();
    Promise.all(files.map((f) => read(f).then((parts) => parts.filter((p) => p.geo).map((p) => {
      const lines = p.edgeLines?.length ? new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(p.edgeLines, 3)) : null;
      if (!p.geo.getAttribute('normal')) p.geo.computeVertexNormals();
      return { name: p.name || '', path: p.path ?? [], geo: p.geo, lines, faces: p.faces, cad: !!p.faces };
    })))).then((lists) => {
      if (on !== mine) return;   // left, or another file picked, while this one was read
      on.theirs = lists.flat();
      if (!on.theirs.length) throw new Error('nothing in it to compare');
      return build();
    }).catch((e) => { if (on === mine) { say(`compare: ${e.message}`, true); leave(); } });
    return true;
  }

  function leave() {
    wait = false;
    if (on) {
      const { before } = on;
      forget(); on = null;
      Object.assign(orbit, { yaw: before.yaw, pitch: before.pitch, dist: before.dist }); orbit.target.copy(before.target);
      if (before.render) render.set(true);
    }
    paint();
  }

  return {
    get on() { return !!on || wait; },
    get result() { return on?.result ?? null; },
    /** The command: start waiting for the other file, or leave. */
    toggle() { if (on || wait) leave(); else { wait = true; paint(); } },
    take, leave, frame,
    /** The model is being replaced (another file, a reload): the stand-ins point at bodies that are going. */
    drop() { if (on) { forget(); on = null; } wait = false; paint(); },
  };
}
