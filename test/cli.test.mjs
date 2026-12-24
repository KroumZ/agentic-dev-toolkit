import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  chmodSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

function runCli(cwd, args, env = process.env) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
}

function initGitRepo(cwd) {
  execFileSync('git', ['init'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd, stdio: 'ignore' });
  writeFileSync(join(cwd, '.gitignore'), '.adt/\n');
  writeFileSync(join(cwd, 'app.js'), 'export const greet = () => "hello";\n');
  execFileSync('git', ['add', '.'], { cwd, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd, stdio: 'ignore' });
}

test('CLI task lifecycle, dependency gating, flags, and mode/gate config', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adt-lifecycle-'));
  try {
    assert.equal(runCli(cwd, ['init']).status, 0);
    assert.equal(runCli(cwd, ['task', 'add', 'First']).status, 0);
    assert.equal(runCli(cwd, ['task', 'add', 'Second', '--agent', 'codex', '--deps', '1']).status, 0);

    // Dependency gating
    assert.notEqual(runCli(cwd, ['task', 'move', '2', 'Done']).status, 0);
    assert.notEqual(runCli(cwd, ['run', '2']).status, 0);
    assert.equal(runCli(cwd, ['task', 'move', '1', 'Done']).status, 0);
    assert.equal(runCli(cwd, ['task', 'move', '2', 'Review']).status, 0);
    assert.notEqual(runCli(cwd, ['task', 'move', '1', 'Ready']).status, 0);

    // Memory
    assert.equal(runCli(cwd, ['memory', 'set', 'Project context']).status, 0);
    assert.equal(runCli(cwd, ['memory', 'show']).stdout.trim(), 'Project context');

    // Mode checks
    assert.equal(runCli(cwd, ['mode']).stdout.trim(), 'local');
    assert.notEqual(runCli(cwd, ['mode', 'jev']).status, 0);
    assert.equal(runCli(cwd, ['mode', 'jev', '--yes']).status, 0);
    assert.equal(runCli(cwd, ['mode', 'show']).stdout.trim(), 'jev');
    assert.notEqual(runCli(cwd, ['mode', 'gemini']).status, 0);
    assert.equal(runCli(cwd, ['mode', 'gemini', '--yes']).status, 0);
    assert.equal(runCli(cwd, ['mode', 'show']).stdout.trim(), 'gemini');
    assert.notEqual(runCli(cwd, ['mode', 'show', '--local', '--jev']).status, 0);
    assert.notEqual(runCli(cwd, ['mode', 'show', '--jev', '--gemini']).status, 0);
    assert.equal(runCli(cwd, ['mode', 'local']).status, 0);

    // Gate checks
    assert.equal(runCli(cwd, ['gate', 'show']).stdout.trim(), '(none)');
    assert.equal(runCli(cwd, ['gate', 'set', 'npm test']).status, 0);
    assert.equal(runCli(cwd, ['gate', 'show']).stdout.trim(), 'npm test');
    assert.equal(runCli(cwd, ['gate', 'clear']).status, 0);

    // Empty parallel run prints helpful message
    const emptyParallel = runCli(cwd, ['run', '--parallel', '--yes']);
    assert.equal(emptyParallel.status, 0);
    assert.match(emptyParallel.stdout, /No eligible tasks/i);

    const board = JSON.parse(readFileSync(join(cwd, '.adt', 'board.json'), 'utf8'));
    assert.equal(board.tasks[1].state, 'Review');
    assert.equal(board.memory, 'Project context');
    assert.equal(board.mode, 'local');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('CLI dry-run, end-to-end launch with fake codex, logs, diff, gate, and clean', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adt-e2e-'));
  const binDir = mkdtempSync(join(tmpdir(), 'adt-bin-'));
  try {
    initGitRepo(cwd);

    // Create a fake codex executable that edits app.js and outputs JSONL metrics
    const fakeScript = join(binDir, 'fake-codex.mjs');
    writeFileSync(
      fakeScript,
      [
        'import fs from "node:fs";',
        'const prompt = process.argv[process.argv.length - 1];',
        'if (!prompt.includes("Guidelines:")) { process.exit(2); }',
        'fs.appendFileSync("app.js", "// updated by agent\\n");',
        'console.log(JSON.stringify({ type: "item.completed", item: { text: "Updated app.js" } }));',
        'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 30 } }));',
      ].join('\n'),
    );

    if (process.platform === 'win32') {
      writeFileSync(join(binDir, 'codex.cmd'), '@echo off\r\nnode "%~dp0\\fake-codex.mjs" %*\r\n');
    } else {
      const fakeCodex = join(binDir, 'codex');
      writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
      chmodSync(fakeCodex, 0o755);
    }

    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
    const env = { ...process.env, [pathKey]: `${binDir}${delimiter}${process.env[pathKey] || ''}` };

    assert.equal(runCli(cwd, ['init'], env).status, 0);
    assert.equal(runCli(cwd, ['task', 'add', 'Update greet app.js', '--agent', 'codex'], env).status, 0);

    // Dry-run works without --yes and does not mutate board
    const dry = runCli(cwd, ['run', '1', '--dry-run', '--json'], env);
    assert.equal(dry.status, 0);
    const preview = JSON.parse(dry.stdout);
    assert.equal(preview.id, 1);
    assert.equal(preview.agentInstalled, true);
    assert.equal(preview.runnable, true);
    assert.equal(JSON.parse(readFileSync(join(cwd, '.adt', 'board.json'), 'utf8')).tasks[0].state, 'Backlog');

    // Flag-before-ID works (`adt run --yes 1`) with passing quality gate
    const okRun = runCli(cwd, ['run', '--yes', '1', '--gate', 'node -e "process.exit(0)"'], env);
    assert.equal(okRun.status, 0, okRun.stderr + okRun.stdout);

    const boardAfterOk = JSON.parse(readFileSync(join(cwd, '.adt', 'board.json'), 'utf8'));
    const task1 = boardAfterOk.tasks[0];
    assert.equal(task1.state, 'Review');
    assert.equal(task1.exitCode, 0);
    assert.equal(task1.gate.passed, true);
    assert.equal(task1.metrics.totalTokens, 150);
    assert.ok(task1.logFile);
    assert.ok(existsSync(task1.work));

    // Logs and diff commands
    const logs = runCli(cwd, ['logs', '1', '--tail', '20'], env);
    assert.equal(logs.status, 0);
    assert.match(logs.stdout, /Updated app\.js/);

    const diff = runCli(cwd, ['diff', '1', '--stat'], env);
    assert.equal(diff.status, 0);
    assert.match(diff.stdout, /app\.js/);

    // Task with failing quality gate falls back to Ready
    assert.equal(runCli(cwd, ['task', 'add', 'Failing gate task', '--agent', 'codex'], env).status, 0);
    const failGate = runCli(cwd, ['run', '2', '--yes', '--gate', 'node -e "process.exit(3)"'], env);
    assert.notEqual(failGate.status, 0);
    const task2 = JSON.parse(readFileSync(join(cwd, '.adt', 'board.json'), 'utf8')).tasks[1];
    assert.equal(task2.state, 'Ready');
    assert.equal(task2.gate.passed, false);
    assert.match(task2.error, /Quality gate failed/);

    // Clean removes Done worktrees only by default
    assert.equal(runCli(cwd, ['task', 'move', '1', 'Done'], env).status, 0);
    const cleanDry = runCli(cwd, ['clean'], env);
    assert.equal(cleanDry.status, 0);
    assert.match(cleanDry.stdout, /#1/);
    assert.doesNotMatch(cleanDry.stdout, /#2/);

    assert.equal(runCli(cwd, ['clean', '--yes', '--force'], env).status, 0);
    assert.equal(existsSync(task1.work), false);
    assert.equal(existsSync(task2.work), true);

    // Doctor reports OK checks
    const doctor = runCli(cwd, ['doctor', '--json'], env);
    assert.equal(doctor.status, 0);
    const checks = JSON.parse(doctor.stdout);
    assert.equal(checks.find((c) => c.name === 'node').ok, true);
    assert.equal(checks.find((c) => c.name === 'agent:codex').ok, true);
    assert.equal(checks.find((c) => c.name === 'gitignore').ok, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test('CLI recover unlocks dead lock and recovers stuck task', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adt-recover-'));
  try {
    assert.equal(runCli(cwd, ['init']).status, 0);
    assert.equal(runCli(cwd, ['task', 'add', 'Stuck task', '--agent', 'codex']).status, 0);

    const boardPath = join(cwd, '.adt', 'board.json');
    const board = JSON.parse(readFileSync(boardPath, 'utf8'));
    board.tasks[0].state = 'In progress';
    board.tasks[0].pid = 999999; // dead PID
    writeFileSync(boardPath, JSON.stringify(board, null, 2));

    // Stale lock with dead PID
    writeFileSync(join(cwd, '.adt', 'lock'), JSON.stringify({ pid: 999999, createdAt: Date.now() }));

    const recover = runCli(cwd, ['recover', '--unlock']);
    assert.equal(recover.status, 0);
    assert.equal(existsSync(join(cwd, '.adt', 'lock')), false);

    const updated = JSON.parse(readFileSync(boardPath, 'utf8'));
    assert.equal(updated.tasks[0].state, 'Ready');
    assert.equal(updated.tasks[0].pid, undefined);
    assert.match(updated.tasks[0].error, /Recovered/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Dashboard HTTP server returns proper status codes and serves logs', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adt-http-'));
  const port = 14173 + Math.floor(Math.random() * 1000);
  let server;
  try {
    assert.equal(runCli(cwd, ['init']).status, 0);
    assert.equal(runCli(cwd, ['task', 'add', 'Inspect log']).status, 0);

    mkdirSync(join(cwd, '.adt', 'logs'), { recursive: true });
    const logRel = '.adt/logs/1-test.log';
    writeFileSync(join(cwd, logRel), 'hello from agent log\n');
    const boardPath = join(cwd, '.adt', 'board.json');
    const board = JSON.parse(readFileSync(boardPath, 'utf8'));
    board.tasks[0].logFile = logRel;
    writeFileSync(boardPath, JSON.stringify(board, null, 2));

    server = spawn(process.execPath, [cli, 'start', '--port', String(port)], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Server start timeout')), 5000);
      server.stdout.once('data', () => {
        clearTimeout(timeout);
        resolve();
      });
      server.once('exit', (code) => {
        clearTimeout(timeout);
        reject(Error(`Server exited early with code ${code}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;
    const pageRes = await fetch(`${base}/`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    const tokenMatch = html.match(/const token = '([^']+)'/);
    assert.ok(tokenMatch, 'Expected injected token in dashboard HTML');
    const token = tokenMatch[1];

    const unauth = await fetch(`${base}/api/board`);
    assert.equal(unauth.status, 401);

    const notFound = await fetch(`${base}/api/nope`, { headers: { 'x-adt-token': token } });
    assert.equal(notFound.status, 404);

    const boardRes = await fetch(`${base}/api/board`, { headers: { 'x-adt-token': token } });
    assert.equal(boardRes.status, 200);
    const boardJson = await boardRes.json();
    assert.equal(boardJson.tasks.length, 1);
    assert.equal(typeof boardJson.env.hasGeminiKey, 'boolean');
    assert.equal(typeof boardJson.env.agents.codex, 'boolean');

    const modeReject = await fetch(`${base}/api/mode`, {
      method: 'POST',
      headers: { 'x-adt-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'gemini' }),
    });
    assert.equal(modeReject.status, 400);

    const modeOk = await fetch(`${base}/api/mode`, {
      method: 'POST',
      headers: { 'x-adt-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'gemini', confirm: true }),
    });
    assert.equal(modeOk.status, 200);
    assert.equal((await modeOk.json()).mode, 'gemini');

    const routeRes = await fetch(`${base}/api/route`, {
      method: 'POST',
      headers: { 'x-adt-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'Audit authentication security', mode: 'local' }),
    });
    assert.equal(routeRes.status, 200);
    const routeJson = await routeRes.json();
    assert.equal(routeJson.decision.method, 'security-review');
    assert.equal(routeJson.decision.agent, 'claude');

    const logsRes = await fetch(`${base}/api/task/1/logs`, { headers: { 'x-adt-token': token } });
    assert.equal(logsRes.status, 200);
    assert.match((await logsRes.json()).content, /hello from agent log/);

    const reassignRes = await fetch(`${base}/api/task`, {
      method: 'POST',
      headers: { 'x-adt-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, agent: 'pi' }),
    });
    assert.equal(reassignRes.status, 200);
    assert.equal((await reassignRes.json()).agent, 'pi');

    const addRes = await fetch(`${base}/api/task`, {
      method: 'POST',
      headers: { 'x-adt-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'From HTTP', agent: 'claude', deps: [1] }),
    });
    assert.equal(addRes.status, 200);
    assert.equal((await addRes.json()).id, 2);
  } finally {
    if (server && server.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        server.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        server.kill('SIGTERM');
      });
    }
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
