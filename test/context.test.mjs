import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { context, route, hints } from '../context.mjs';

function makeTempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'adt-ctx-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('context keeps filenames containing lock (block.js, clock.ts, unlock.py)', () => {
  const repo = makeTempRepo({
    'src/block.js': 'export function renderBlock() { return "scheduler"; }\n',
    'src/clock.ts': 'export const schedulerClock = () => Date.now();\n',
    'src/unlock.py': 'def unlock_scheduler():\n    return True\n',
    'package-lock.json': '{"scheduler": true}\n',
    'yarn.lock': 'scheduler\n',
    'Cargo.lock': 'scheduler\n',
    '.env': 'SCHEDULER_SECRET=abc\n',
    '.env.local': 'SCHEDULER_SECRET=def\n',
    'dist/scheduler.min.js': 'scheduler\n',
    'private.key': 'scheduler\n',
    'privateXkey.js': 'export const schedulerPrivate = 1;\n',
  });

  try {
    const results = context(repo, 'scheduler', { limit: 20 });
    const paths = results.map((r) => r.path);

    assert.ok(paths.includes('src/block.js'));
    assert.ok(paths.includes('src/clock.ts'));
    assert.ok(paths.includes('src/unlock.py'));
    assert.ok(paths.includes('privateXkey.js'));

    assert.ok(!paths.includes('package-lock.json'));
    assert.ok(!paths.includes('yarn.lock'));
    assert.ok(!paths.includes('Cargo.lock'));
    assert.ok(!paths.includes('.env'));
    assert.ok(!paths.includes('.env.local'));
    assert.ok(!paths.includes('dist/scheduler.min.js'));
    assert.ok(!paths.includes('private.key'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('context ranks filename matches higher and hints formats line numbers', () => {
  const repo = makeTempRepo({
    'auth.js': 'export function verifyToken() {}\n',
    'misc.js': 'const note = "auth helper";\n',
  });

  try {
    const results = context(repo, 'auth token');
    assert.equal(results[0].path, 'auth.js');
    assert.deepEqual(results[0].lines, [1]);

    const hintText = hints(repo, 'auth token');
    assert.match(hintText, /auth\.js \(lines 1\)/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('route matches deterministic local rules in EN and FR', () => {
  assert.deepEqual(route('Audit sécurité API'), { method: 'security-review', agent: 'claude' });
  assert.deepEqual(route('Add regression test'), { method: 'test-first', agent: 'codex' });
  assert.deepEqual(route('Design migration architecture'), { method: 'design-first', agent: 'claude' });
  assert.deepEqual(route('Update button label'), { method: 'targeted-implementation', agent: 'codex' });
});
