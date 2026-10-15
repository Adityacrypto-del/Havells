#!/usr/bin/env node
/**
 * One command for local development: API server (:8787) + website (:5173), plus the Python monitoring
 * backend (:8020) when the repo's .venv exists. Output is prefixed per process; Ctrl+C stops all of them,
 * and if one crashes the others are stopped too, so nothing is left half-running.
 *
 *   npm run dev:all
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const website = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(website, '..');
const python = join(repo, '.venv', 'bin', 'python');

const procs = [
  { name: 'api', color: 36, cmd: 'npm', args: ['run', 'server'], cwd: website },
  { name: 'web', color: 35, cmd: 'npm', args: ['run', 'dev'], cwd: website },
];
if (existsSync(python)) procs.unshift({ name: 'ml ', color: 33, cmd: python, args: ['-m', 'havells_monitor.backend'], cwd: repo });
else console.log('\x1b[33m[ml ]\x1b[0m skipped: no .venv at the repo root (see step.md 1.3). Monitoring page and ML agent need it.');

const children = [];
let stopping = false;
const stopAll = code => {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 500);
};

for (const p of procs) {
  const child = spawn(p.cmd, p.args, { cwd: p.cwd, env: { ...process.env, FORCE_COLOR: '1' } });
  const tag = `\x1b[${p.color}m[${p.name}]\x1b[0m `;
  const pipe = stream => {
    let buf = '';
    stream.on('data', d => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) process.stdout.write(tag + l + '\n');
    });
  };
  pipe(child.stdout);
  pipe(child.stderr);
  child.on('exit', code => {
    if (stopping) return;
    console.log(`${tag}exited with code ${code}; stopping the others`);
    stopAll(code ?? 1);
  });
  children.push(child);
}

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
