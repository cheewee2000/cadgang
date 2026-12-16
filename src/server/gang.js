/**
 * Post to gang: sends the file on screen, and a picture of the view, to cadgang.com as a new version of one of the
 * user's projects or as a new project. It uses the token made on Start at cadgang.com, which Start's setup command
 * writes to ~/.cadgang/gang_token (0600): the token, then the site's address on the next line. Without that file the
 * menu item never shows, so nobody who isn't in the gang sees it.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN_FILE = path.join(os.homedir(), '.cadgang', 'gang_token');
const MAX_FILE = 95 << 20;   // cadgang.com refuses files over 95 MB
const VIEWED = /\.(step|stp|iges|igs|brep|stl|obj|ply|3mf|gltf|glb|fbx|dxf|ai|cadgang)$/i;   // what the viewer opens (web/view.html's accept list): no other file on the Mac is posted
const saved = () => { try { return fsSync.readFileSync(TOKEN_FILE, 'utf8').split('\n').map((l) => l.trim()); } catch { return []; } };
export const gangToken = () => saved()[0] || '';
// The site the token came from (a laptop copy of cadgang.com writes its own address), else cadgang.com.
const site = () => (/^https?:\/\/[\w.:-]+$/.test(saved()[1] || '') ? saved()[1] : 'https://cadgang.com').replace(/\/$/, '');

/** The version name to suggest after a project's newest: v2 → v3, v2.5 → v3, and anything else → v<n+1>. */
export function nextLabel(label, n) {
  const m = /^v(\d+)(\.\d+)?$/i.exec(String(label || '').trim());
  return `v${m ? Number(m[1]) + 1 : (Number(n) || 0) + 1}`;
}

async function call(p, init = {}, { fetch = globalThis.fetch, token = gangToken() } = {}) {
  const res = await fetch(`${site()}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(res.status === 401 ? 'cadgang.com did not accept the token: make a new one on Start' : d.error || `cadgang.com: HTTP ${res.status}`), { status: res.status === 401 ? 401 : 502 });
  return d;
}

/** The user's projects, newest first, each with the version name to suggest next. */
export async function gangProjects(opts) {
  const { projects = [] } = await call('/api/yours', {}, opts);
  return projects.map((p) => ({ slug: p.slug, title: p.title, label: p.label, next: nextLabel(p.label, p.n) }));
}

/**
 * Posts files from disk and a PNG (base64) as a new version of `slug`, or as a new project called `title`.
 * Resolves to the version's link.
 */
export async function gangPost({ paths, png, slug, title, label, note }, opts = {}) {
  if (!slug && !String(title || '').trim()) throw Object.assign(new Error('Give the new project a name'), { status: 400 });
  if (!paths?.length) throw Object.assign(new Error('Open a file from disk first'), { status: 400 });
  const form = new FormData();
  if (!slug) form.set('title', String(title).trim());
  if (label) form.set('label', String(label).trim());
  if (note) form.set('note', String(note).trim());
  let stem = 'cadgang';
  for (const p of paths) {
    const name = path.basename(p);
    if (!VIEWED.test(name)) throw Object.assign(new Error(`${name} is not a file the viewer opens`), { status: 400 });
    const st = await fs.stat(p).catch(() => null);
    if (!st?.isFile()) throw Object.assign(new Error(`${name} is not on disk any more`), { status: 404 });
    if (st.size > MAX_FILE) throw Object.assign(new Error(`${name} is over 95 MB, more than cadgang.com takes`), { status: 413 });
    form.append('files', new Blob([await fs.readFile(p)]), name);
    stem = name.replace(/\.[^.]+$/, '');
  }
  if (png) form.append('files', new Blob([Buffer.from(png, 'base64')], { type: 'image/png' }), `${stem}.png`);
  const made = await call(slug ? `/api/projects/${encodeURIComponent(slug)}/versions` : '/api/projects', { method: 'POST', body: form }, opts);
  return { url: `${site()}/p/${made.slug}?v=${made.n}`, n: made.n };
}
