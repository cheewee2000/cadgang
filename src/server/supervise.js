#!/usr/bin/env node
/**
 * Keep the server up. A STEP import is a WASM heap in a worker and a huge file
 * can ask for more memory than exists; V8 then aborts the process, and there is
 * no catching that from inside. So the server runs as a child and comes back
 * on its own. A clean exit stays down.
 */
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
let stopping = false;

function start() {
  if (stopping) process.exit(0);   // told to stop during the second before a restart: do not start another
  const child = fork(server, process.argv.slice(2), { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    if (stopping || code === 0) process.exit(code ?? 0);
    console.error(`cadgang server died (${signal || `code ${code}`}) — restarting in 1 s`);
    setTimeout(start, 1000);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => { stopping = true; child.kill(sig); });
  }
}
start();
// The Mac app stops this when it quits. Force-quit or crashed, it cannot, and the server lived on under launchd: every
// later launch found port 4477 answering and used it, old code and all, an update included. So in the app: no parent, no server.
if (process.env.CADGANG_DESKTOP === '1') setInterval(() => { if (process.ppid === 1) process.kill(process.pid, 'SIGTERM'); }, 2000).unref();
