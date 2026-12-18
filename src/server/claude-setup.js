/**
 * SET UP CLAUDE CODE, once per Mac: the app's first launch installs the cadgang-notes mod
 * (claude-mod/), which watches for new markups and hands them to the Claude session working in
 * that file's folder, so nobody types "check notes".
 *
 * Once: a marker in the data folder records that it was offered, so a person who removes the mod
 * in Claude Code (`/plugin`) keeps it removed. No Claude Code on this Mac: nothing is written, and
 * the next launch looks again. A mod of this name already installed (a developer's, from a
 * checkout) is left as it is.
 *
 * And CADgang's own tools: connectClaude adds them to Claude Code (user scope), run by the app's own node from the app's
 * own copy, so nobody opens a folder or types a command. Once too: someone who removes them keeps them removed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const MOD = 'cadgang-notes';
// An app opened from Finder has no shell PATH: the places the Claude Code installers put it.
const places = () => [path.join(os.homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', path.join(os.homedir(), '.claude/local/claude')];
const exec = (bin, args) => new Promise((done) => execFile(bin, args, { timeout: 60000, cwd: os.homedir() }, (error, stdout) => done({ ok: !error, stdout: String(stdout || '') })));

export async function setupClaude({ dataDir, root, bin = places().find((p) => fs.existsSync(p)), run = exec, log = console.log }) {
  const marker = path.join(dataDir, 'claude-mod.json');
  if (fs.existsSync(marker)) return 'done before';
  if (!bin) return 'no claude';
  const mark = (how) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(marker, JSON.stringify({ mod: MOD, how, at: new Date().toISOString() })); return how; };
  const listed = await run(bin, ['plugin', 'list', '--json']);
  if (!listed.ok) return 'no claude';
  if (listed.stdout.includes(`"${MOD}@`)) return mark('already installed');
  const installed = await run(bin, ['plugin', 'install', MOD, '--marketplace', path.join(root, 'claude-mod'), '--yes']);
  if (!installed.ok) return 'failed';   // no marker: the next launch tries again
  log(`CADgang set up Claude Code: the ${MOD} mod hands your markups to Claude. Remove it with /plugin in Claude Code.`);
  return mark('installed');
}

/** Adds CADgang's MCP server to Claude Code once, and says where things stand, for the empty window:
 *  'connected', 'no claude' (not on this Mac), 'removed' (taken out by the person: left out), or 'failed'. */
export async function connectClaude({ dataDir, root, node = process.execPath, bin = places().find((p) => fs.existsSync(p)), run = exec }) {
  if (!bin) return 'no claude';
  if ((await run(bin, ['mcp', 'get', 'cadgang'])).ok) return 'connected';
  const marker = path.join(dataDir, 'claude-mcp.json');
  if (fs.existsSync(marker)) return 'removed';
  const added = await run(bin, ['mcp', 'add', '--scope', 'user', 'cadgang', '--', node, path.join(root, 'src/mcp/index.js')]);
  if (!added.ok) return 'failed';   // no marker: the next launch tries again
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString() }));
  return 'connected';
}
