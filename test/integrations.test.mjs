import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { decide, piArgs, extractJsonArray, scoutPaths, parseAgentMetrics, unwrapNodeCmdShim } from '../integrations.mjs';

test('Jev disabled never contacts provider', async () => {
  const r = await decide('security audit', {
    fetcher: () => {
      throw Error('unexpected');
    },
  });
  assert.equal(r.source, 'local');
});

test('Jev uses typed choice and usage', async () => {
  const r = await decide('add feature', {
    enabled: true,
    key: 'test',
    fetcher: async (url, req) => {
      assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
      assert.equal(JSON.parse(req.body).questions.method.type, 'choice');
      return {
        ok: true,
        json: async () => ({
          answers: {
            method: { choice: 'test-first', confidence: 0.9 },
            agent: { choice: 'pi', confidence: 0.9 },
            scout: { noul: 0.9 },
          },
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      };
    },
  });
  assert.equal(r.method, 'test-first');
  assert.equal(r.agent, 'pi');
  assert.equal(r.scout, true);
  assert.equal(r.usage.input_tokens, 100);
});

test('Jev network errors fall back', async () => {
  const r = await decide('test', {
    enabled: true,
    key: 'test',
    fetcher: async () => {
      throw Error('network down');
    },
  });
  assert.equal(r.source, 'local');
  assert.equal(r.reason, 'jev-unavailable');
});

test('Pi scout excludes write and shell tools', () => {
  const args = piArgs('task', { scout: true });
  assert.equal(args[args.indexOf('--tools') + 1], 'read,grep,find,ls');
  assert.ok(args.includes('--no-extensions'));
});

test('extractJsonArray handles direct, fenced, and preamble-wrapped JSON', () => {
  assert.deepEqual(extractJsonArray('["a.js","b.js"]'), ['a.js', 'b.js']);
  assert.deepEqual(extractJsonArray('Here you go:\n```json\n["a.js"]\n```'), ['a.js']);
  assert.deepEqual(extractJsonArray('Selected paths: ["dir/[id].js", "b.js"] done.'), ['dir/[id].js', 'b.js']);
  assert.equal(extractJsonArray('no json here'), null);
  assert.equal(extractJsonArray('{"not":"array"}'), null);
});

test('scoutPaths accepts fenced JSON and rejects unknown paths', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'adt-scout-'));
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    writeFileSync(join(repo, 'auth.js'), 'export function login() {}\n');
    writeFileSync(join(repo, 'billing.js'), 'export function pay() {}\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });

    const ok = await scoutPaths(repo, 'login auth', {
      runner: async () => '```json\n["auth.js","auth.js"]\n```',
    });
    assert.equal(ok.source, 'pi');
    assert.deepEqual(ok.paths, ['auth.js']);

    const bad = await scoutPaths(repo, 'login auth', {
      runner: async () => '["/etc/passwd"]',
    });
    assert.equal(bad.source, 'local');
    assert.equal(bad.reason, 'pi-unavailable-or-invalid');
    assert.ok(bad.paths.includes('auth.js'));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('parseAgentMetrics extracts usage from Claude JSON and Codex JSONL', () => {
  const claude = JSON.stringify({
    result: 'All tests passed.',
    total_cost_usd: 0.042,
    usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 500 },
  });
  assert.deepEqual(parseAgentMetrics(claude), {
    inputTokens: 1200,
    outputTokens: 300,
    cachedInputTokens: 500,
    totalTokens: 1500,
    costUsd: 0.042,
    summary: 'All tests passed.',
  });

  const codex = [
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Fixed bug.' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 800, output_tokens: 150 } }),
  ].join('\n');
  assert.deepEqual(parseAgentMetrics(codex), {
    inputTokens: 800,
    outputTokens: 150,
    totalTokens: 950,
    summary: 'Fixed bug.',
  });

  assert.equal(parseAgentMetrics('plain text output'), null);
});

test('unwrapNodeCmdShim resolves npm and simple node .cmd wrappers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'adt-shim-'));
  try {
    const pkgBin = join(dir, 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(pkgBin, { recursive: true });
    const target = join(pkgBin, 'codex.js');
    writeFileSync(target, 'console.log("ok");\n');

    const npmShim = join(dir, 'codex.cmd');
    writeFileSync(
      npmShim,
      [
        '@ECHO off',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      ].join('\r\n'),
    );
    assert.equal(unwrapNodeCmdShim(npmShim), target);

    const simpleScript = join(dir, 'fake-codex.mjs');
    writeFileSync(simpleScript, 'console.log("ok");\n');
    const simpleShim = join(dir, 'simple.cmd');
    writeFileSync(simpleShim, '@echo off\r\nnode "%~dp0\\fake-codex.mjs" %*\r\n');
    assert.equal(unwrapNodeCmdShim(simpleShim), simpleScript);

    const nativeShim = join(dir, 'other.cmd');
    writeFileSync(nativeShim, '@echo off\r\nsome-binary.exe %*\r\n');
    assert.equal(unwrapNodeCmdShim(nativeShim), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
