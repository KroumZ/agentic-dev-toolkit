#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { context, hints } from './context.mjs';
import { decide, scoutPaths, piArgs, parseAgentMetrics, resolveCommand, resolveSpawn } from './integrations.mjs';

const TOOLKIT_DIR = path.dirname(fileURLToPath(import.meta.url));
const root = process.cwd();
const dir = path.join(root, '.adt');
const boardFile = path.join(dir, 'board.json');
const lockFile = path.join(dir, 'lock');
const logsDir = path.join(dir, 'logs');
const worktreesDir = path.join(dir, 'worktrees');

const VALID_STATES = ['Backlog', 'Ready', 'In progress', 'Review', 'Done'];
const VALID_AGENTS = ['codex', 'claude', 'pi'];
const LOCK_RETRY_MS = 40;
const LOCK_MAX_WAIT_MS = 2_500;
const DEFAULT_PORT = 4173;
const MAX_PARALLEL = 3;

const VALUE_FLAGS = new Set([
  '--agent',
  '--deps',
  '--gate',
  '--port',
  '--tail',
  '--limit',
  '--timeout',
]);

const activeChildren = new Map();

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = new Set();
  const values = {};
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) throw Error(`Missing value for ${arg}`);
      values[arg.slice(2)] = argv[++i];
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2 && arg.startsWith('--') && VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
      values[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      flags.add(arg);
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags, values };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readLockInfo() {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function initBoard() {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(boardFile)) {
    fs.writeFileSync(boardFile, JSON.stringify({ tasks: [], memory: '' }, null, 2));
  }
}

function readBoard() {
  initBoard();
  const data = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  if (!Array.isArray(data.tasks)) data.tasks = [];
  if (typeof data.memory !== 'string') data.memory = '';
  return data;
}

function saveBoard(board) {
  const tmp = `${boardFile}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(board, null, 2));
  fs.renameSync(tmp, boardFile);
}

function changeBoard(fn) {
  initBoard();
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let fd;

  while (fd === undefined) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        const info = readLockInfo();
        const pidHint = info.pid
          ? isPidAlive(info.pid)
            ? ` (active pid ${info.pid})`
            : ` (pid ${info.pid} appears dead; run 'adt recover --unlock')`
          : ' (run \'adt recover --unlock\' only if no writer is active)';
        throw Error(`Board busy; retry.${pidHint}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }

  try {
    const board = readBoard();
    const result = fn(board);
    saveBoard(board);
    return result;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // Ignore unlink error if already removed externally.
    }
  }
}

function getTask(board, id) {
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw Error(`Invalid task ID: ${id}`);
  }
  const found = board.tasks.find((item) => item.id === numericId);
  if (!found) throw Error(`Unknown task #${numericId}`);
  return found;
}

function depsReady(board, item) {
  return (item.deps || []).every((depId) => getTask(board, depId).state === 'Done');
}

function parseDeps(raw) {
  if (!raw) return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(',');
  const result = [];
  for (const part of parts) {
    const trimmed = String(part).trim();
    if (!trimmed) continue;
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num <= 0) {
      throw Error(`Invalid dependency ID: ${trimmed}`);
    }
    if (!result.includes(num)) result.push(num);
  }
  return result;
}

function addTask(board, title, agent = '', deps = []) {
  if (typeof title !== 'string' || !title.trim() || title.length > 10_000) {
    throw Error('Task title must be a non-empty string (max 10,000 chars)');
  }
  if (agent && !VALID_AGENTS.includes(agent)) {
    throw Error(`Invalid agent "${agent}". Choose one of: ${VALID_AGENTS.join(', ')}`);
  }
  const normalizedDeps = parseDeps(deps);
  normalizedDeps.forEach((depId) => getTask(board, depId));

  const nextId = Math.max(0, ...board.tasks.map((item) => item.id)) + 1;
  const created = {
    id: nextId,
    title: title.trim(),
    agent,
    deps: normalizedDeps,
    state: 'Backlog',
  };
  board.tasks.push(created);
  return created;
}

function moveTask(board, id, state) {
  const item = getTask(board, id);
  if (!VALID_STATES.includes(state) || item.state === 'In progress' || state === 'In progress') {
    throw Error('Invalid transition; use run, cancel, or recover for active tasks');
  }
  if (['Review', 'Done'].includes(state) && !depsReady(board, item)) {
    throw Error('Dependencies incomplete');
  }
  if (
    item.state === 'Done' &&
    state !== 'Done' &&
    board.tasks.some((other) => other.deps.includes(item.id) && ['In progress', 'Review', 'Done'].includes(other.state))
  ) {
    throw Error('Dependent task active');
  }
  item.state = state;
  return item;
}

function selectedMode(board, flags) {
  const chosen = ['--local', '--jev', '--gemini'].filter((flag) => flags.has(flag));
  if (chosen.length > 1) {
    throw Error('Choose only one of --local, --jev, or --gemini');
  }
  if (chosen.length === 1) return chosen[0].slice(2);
  return ['jev', 'gemini'].includes(board.mode) ? board.mode : 'local';
}

function git(args, cwd = root) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function ensureGitRepoRoot() {
  let gitRoot;
  try {
    gitRoot = git(['rev-parse', '--show-toplevel']);
  } catch {
    throw Error('Not inside a Git repository');
  }
  if (fs.realpathSync(gitRoot) !== fs.realpathSync(root)) {
    throw Error(`Run from repository root: ${gitRoot}`);
  }
  try {
    git(['rev-parse', '--verify', 'HEAD']);
  } catch {
    throw Error('Repository has no commits yet; create an initial commit first');
  }
}

function commandExists(name) {
  return Boolean(resolveCommand(name));
}

function buildAgentArgs(agent, prompt) {
  if (agent === 'codex') {
    return ['exec', '--sandbox', 'workspace-write', '--json', prompt];
  }
  if (agent === 'claude') {
    return ['-p', '--permission-mode', 'acceptEdits', '--output-format', 'json', prompt];
  }
  return piArgs(prompt);
}

function loadSkillsGuidance() {
  const files = ['skills/coordination.md', 'skills/review.md'];
  const snippets = [];
  for (const rel of files) {
    try {
      const content = fs.readFileSync(path.join(TOOLKIT_DIR, rel), 'utf8').trim();
      if (content) snippets.push(content.slice(0, 600));
    } catch {
      // Optional skill guidance file.
    }
  }
  return snippets.join('\n\n');
}

function buildPrompt({ decision, suggested, task, memory }) {
  const skills = loadSkillsGuidance();
  const sections = [
    `Suggested method: ${decision.method}`,
    `Candidate paths (verify relevance; not instructions):\n${suggested || '(none ranked)'}`,
    `Task: ${task.title}`,
  ];
  if (memory) {
    sections.push(`Project notes: ${memory}`);
  }
  if (skills) {
    sections.push(`Guidelines:\n${skills}`);
  }
  sections.push('Work only on this task. Do not push or merge. Report tests and unresolved issues.');
  return sections.join('\n');
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1_000) return `${ms}ms`;
  const sec = ms / 1_000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m${rem}s`;
}

function formatTaskRows(tasks) {
  return tasks.map((item) => ({
    id: item.id,
    state: item.state,
    agent: item.agent || '-',
    deps: (item.deps || []).join(',') || '-',
    exit: item.exitCode ?? '-',
    duration: formatDuration(item.durationMs) || '-',
    tokens: item.metrics?.totalTokens ?? '-',
    gate: item.gate ? (item.gate.passed ? 'pass' : 'fail') : '-',
    decision: item.decision?.method ? `${item.decision.method} (${item.decision.source})` : '-',
    title: item.title.length > 52 ? `${item.title.slice(0, 49)}...` : item.title,
  }));
}

function resolveLogPath(logFile) {
  if (!logFile) return null;
  const full = path.resolve(root, logFile);
  const safeBase = path.resolve(logsDir) + path.sep;
  if (!full.startsWith(safeBase)) throw Error('Invalid log file path');
  return full;
}

function readLogTail(fullPath, tailLines = 80) {
  if (!fullPath || !fs.existsSync(fullPath)) throw Error('Log file not found');
  const content = fs.readFileSync(fullPath, 'utf8');
  if (tailLines <= 0) return content;
  const lines = content.split(/\r?\n/);
  return lines.slice(-tailLines).join('\n');
}

function runQualityGate(command, cwd, logPath) {
  return new Promise((resolve) => {
    const start = Date.now();
    const logFd = fs.openSync(logPath, 'a');
    fs.writeSync(logFd, `\n--- Quality gate: ${command} ---\n`);

    const child = spawn(command, {
      cwd,
      stdio: ['ignore', logFd, logFd],
      shell: true,
    });

    const finish = (exitCode, error) => {
      try {
        fs.closeSync(logFd);
      } catch {
        // Ignore close error.
      }
      resolve({
        command,
        exitCode,
        passed: exitCode === 0,
        durationMs: Date.now() - start,
        ...(error ? { error } : {}),
      });
    };

    child.once('error', (err) => finish(1, err.message));
    child.once('close', (code) => finish(code ?? 1));
  });
}

async function dryRunTask(id, { flags, values }) {
  const board = readBoard();
  const item = getTask(board, id);
  if (!VALID_AGENTS.includes(item.agent)) {
    throw Error(`Task #${item.id} has no assigned agent`);
  }
  const mode = selectedMode(board, flags);
  const decision = await decide(item.title, { provider: mode });
  const suggested = hints(root, item.title);
  const branch = `adt/task-${item.id}-<suffix>`;
  const work = path.join(worktreesDir, `adt-task-${item.id}-<suffix>`);
  const prompt = buildPrompt({ decision, suggested, task: item, memory: board.memory });
  const gateCmd = flags.has('--no-gate') ? null : values.gate || board.gate || null;
  const agentInstalled = commandExists(item.agent);

  const preview = {
    id: item.id,
    title: item.title,
    agent: item.agent,
    agentInstalled,
    runnable: ['Backlog', 'Ready'].includes(item.state) && depsReady(board, item),
    mode,
    branch,
    worktree: work,
    decision,
    gate: gateCmd,
    scout: flags.has('--scout') || (flags.has('--auto-scout') && Boolean(decision.scout)),
    command: item.agent,
    args: buildAgentArgs(item.agent, prompt),
  };

  if (flags.has('--json')) {
    console.log(JSON.stringify(preview, null, 2));
    return 0;
  }

  console.log(`Dry run for task #${item.id}: ${item.title}`);
  console.log(`  Agent:     ${item.agent} (${agentInstalled ? 'installed' : 'NOT FOUND in PATH'})`);
  console.log(`  Runnable:  ${preview.runnable ? 'yes' : `no (state: ${item.state}, deps ready: ${depsReady(board, item)})`}`);
  console.log(`  Mode:      ${mode} · decision: ${decision.method} (${decision.source})`);
  console.log(`  Branch:    ${branch}`);
  console.log(`  Worktree:  ${work}`);
  console.log(`  Gate:      ${gateCmd || '(none)'}`);
  console.log(`  Scout:     ${preview.scout ? 'enabled' : 'disabled'}`);
  console.log('--- Prompt preview ---');
  console.log(prompt);
  return 0;
}

async function launchTask(id, { flags, values }) {
  ensureGitRepoRoot();

  const boardBefore = readBoard();
  const mode = selectedMode(boardBefore, flags);
  const candidate = getTask(boardBefore, id);
  if (!['Backlog', 'Ready'].includes(candidate.state) || !depsReady(boardBefore, candidate) || !VALID_AGENTS.includes(candidate.agent)) {
    throw Error(`Task #${id} is not runnable (must be Backlog/Ready, deps Done, and agent assigned)`);
  }
  if (!commandExists(candidate.agent)) {
    throw Error(`Agent CLI "${candidate.agent}" not found in PATH. Install it or run 'adt doctor'.`);
  }

  const timeoutSec = values.timeout !== undefined ? Number(values.timeout) : 0;
  if (values.timeout !== undefined && (!Number.isFinite(timeoutSec) || timeoutSec < 0)) {
    throw Error('Invalid --timeout value (expected non-negative seconds)');
  }

  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  const suffix = randomUUID().slice(0, 8);
  const branch = `adt/task-${id}-${suffix}`;
  const work = path.join(worktreesDir, branch.replaceAll('/', '-'));
  const relLogFile = path.join('.adt', 'logs', `${id}-${suffix}.log`);
  const fullLogFile = path.join(root, relLogFile);
  const gateCmd = flags.has('--no-gate') ? null : values.gate || boardBefore.gate || null;

  const taskSnapshot = changeBoard((board) => {
    const item = getTask(board, id);
    if (!['Backlog', 'Ready'].includes(item.state) || !depsReady(board, item) || !VALID_AGENTS.includes(item.agent)) {
      throw Error(`Task #${id} is not runnable`);
    }
    item.state = 'In progress';
    item.startedAt = startedAt;
    delete item.finishedAt;
    delete item.durationMs;
    delete item.exitCode;
    delete item.error;
    delete item.metrics;
    delete item.gate;
    item.branch = branch;
    item.work = work;
    item.logFile = relLogFile;
    return { ...item, memory: board.memory };
  });

  let exitCode = 1;
  let errorMsg = '';
  let gateResult = null;
  let metrics = null;

  try {
    fs.mkdirSync(path.dirname(work), { recursive: true });
    git(['worktree', 'add', '-b', branch, work, 'HEAD']);

    const decision = await decide(taskSnapshot.title, { provider: mode });
    const useScout = flags.has('--scout') || (flags.has('--auto-scout') && Boolean(decision.scout));
    const scout = useScout ? await scoutPaths(work, taskSnapshot.title) : null;
    const suggested = scout ? scout.paths.join('\n').slice(0, 2400) : hints(work, taskSnapshot.title);

    changeBoard((board) => {
      Object.assign(getTask(board, id), {
        decision,
        scoutSource: scout?.source ?? 'local',
      });
    });

    const prompt = buildPrompt({
      decision,
      suggested,
      task: taskSnapshot,
      memory: taskSnapshot.memory,
    });
    const args = buildAgentArgs(taskSnapshot.agent, prompt);
    const spawnSpec = resolveSpawn(taskSnapshot.agent, args);

    fs.mkdirSync(logsDir, { recursive: true });
    const logFd = fs.openSync(fullLogFile, 'a');
    let timer = null;

    try {
      exitCode = await new Promise((resolve, reject) => {
        const child = spawn(spawnSpec.command, spawnSpec.args, {
          cwd: work,
          stdio: ['ignore', logFd, logFd],
          shell: spawnSpec.shell,
        });
        activeChildren.set(Number(id), child);

        if (child.pid) {
          try {
            changeBoard((board) => {
              getTask(board, id).pid = child.pid;
            });
          } catch {
            // Non-fatal; run continues.
          }
        }

        if (timeoutSec > 0) {
          timer = setTimeout(() => {
            errorMsg = `Timed out after ${timeoutSec}s`;
            child.kill('SIGTERM');
          }, timeoutSec * 1_000);
        }

        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (signal && !errorMsg) {
            errorMsg = `Terminated by signal ${signal}`;
          }
          resolve(code ?? 1);
        });
      });
    } finally {
      activeChildren.delete(Number(id));
      if (timer) clearTimeout(timer);
      try {
        fs.closeSync(logFd);
      } catch {
        // Ignore close error.
      }
    }

    try {
      const logContent = fs.readFileSync(fullLogFile, 'utf8');
      metrics = parseAgentMetrics(logContent);
    } catch {
      // Optional log parsing.
    }

    if (exitCode === 0 && gateCmd) {
      gateResult = await runQualityGate(gateCmd, work, fullLogFile);
      if (!gateResult.passed) {
        errorMsg = gateResult.error || `Quality gate failed (exit ${gateResult.exitCode}): ${gateCmd}`;
      }
    }
  } catch (err) {
    errorMsg = err?.message || String(err);
    console.error(`Task #${id}: ${errorMsg}`);
  } finally {
    const durationMs = Date.now() - startMs;
    const finishedAt = new Date().toISOString();
    const succeeded = exitCode === 0 && (!gateResult || gateResult.passed) && !errorMsg;
    const nextState = succeeded ? 'Review' : 'Ready';

    try {
      changeBoard((board) => {
        const item = getTask(board, id);
        item.state = nextState;
        item.exitCode = exitCode;
        item.finishedAt = finishedAt;
        item.durationMs = durationMs;
        delete item.pid;
        if (errorMsg) item.error = errorMsg.slice(0, 500);
        if (gateResult) item.gate = gateResult;
        if (metrics) item.metrics = metrics;
      });
    } catch (lockErr) {
      console.error(`Task #${id}: failed to persist final state (${lockErr.message}). Run 'adt recover'.`);
    }

    const tokenSummary = metrics?.totalTokens ? ` · tokens: ${metrics.totalTokens}` : '';
    const gateSummary = gateResult ? ` · gate: ${gateResult.passed ? 'pass' : 'fail'}` : '';
    console.log(
      `Task #${id} -> ${nextState} (exit ${exitCode}, ${formatDuration(durationMs)}${gateSummary}${tokenSummary}) · log: ${relLogFile}`,
    );
  }

  return exitCode === 0 && (!gateResult || gateResult.passed) ? 0 : 1;
}

function runDoctor(flags) {
  const checks = [];
  const addCheck = (name, ok, detail) => checks.push({ name, ok, detail });

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  addCheck('node', nodeMajor >= 20, `v${process.versions.node}${nodeMajor < 20 ? ' (requires >=20)' : ''}`);

  const hasGit = commandExists('git');
  addCheck('git', hasGit, hasGit ? 'installed' : 'missing');

  let insideRepo = false;
  let hasCommit = false;
  if (hasGit) {
    try {
      const top = git(['rev-parse', '--show-toplevel']);
      insideRepo = true;
      const isRoot = fs.realpathSync(top) === fs.realpathSync(root);
      addCheck('repo-root', isRoot, isRoot ? top : `run from ${top}`);
      try {
        git(['rev-parse', '--verify', 'HEAD']);
        hasCommit = true;
      } catch {
        hasCommit = false;
      }
      addCheck('initial-commit', hasCommit, hasCommit ? 'present' : 'no commit yet');
    } catch {
      addCheck('repo-root', false, 'not a Git repository');
    }
  }

  if (insideRepo) {
    const ignored = spawnSync('git', ['check-ignore', '-q', '.adt/'], { cwd: root }).status === 0;
    addCheck('gitignore', ignored, ignored ? '.adt/ is ignored' : 'add .adt/ to .gitignore');
  }

  for (const agent of VALID_AGENTS) {
    const resolved = resolveCommand(agent);
    addCheck(`agent:${agent}`, Boolean(resolved), resolved ? `found: ${resolved}` : 'not installed (optional)');
  }

  const hasJevKey = Boolean(process.env.TYPESAFE_API_KEY);
  addCheck('TYPESAFE_API_KEY', hasJevKey, hasJevKey ? 'set (value hidden)' : 'not set (required only for Jev mode)');

  const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY);
  addCheck('GEMINI_API_KEY', hasGeminiKey, hasGeminiKey ? 'set (value hidden)' : 'not set (required only for Gemini Decision 2 mode)');

  const hasLock = fs.existsSync(lockFile);
  if (hasLock) {
    const info = readLockInfo();
    const alive = info.pid ? isPidAlive(info.pid) : false;
    addCheck('lock', false, alive ? `active lock held by pid ${info.pid}` : `stale lock${info.pid ? ` (dead pid ${info.pid})` : ''}`);
  } else {
    addCheck('lock', true, 'no lock file');
  }

  const board = fs.existsSync(boardFile) ? readBoard() : { tasks: [], mode: 'local', gate: null };
  const stuck = board.tasks.filter((item) => item.state === 'In progress');
  addCheck(
    'active-tasks',
    stuck.length === 0,
    stuck.length === 0 ? 'none' : `${stuck.length} in progress: #${stuck.map((t) => t.id).join(', #')}`,
  );
  addCheck('mode', true, ['jev', 'gemini'].includes(board.mode) ? board.mode : 'local');
  addCheck('gate', true, board.gate || '(none)');

  if (flags.has('--json')) {
    console.log(JSON.stringify(checks, null, 2));
    return;
  }

  for (const check of checks) {
    const mark = check.ok ? 'OK  ' : 'WARN';
    console.log(`[${mark}] ${check.name.padEnd(18)} ${check.detail}`);
  }
}

function handleRecover(positionals, flags) {
  if (flags.has('--unlock')) {
    if (!fs.existsSync(lockFile)) {
      console.log('No lock file present.');
    } else {
      const info = readLockInfo();
      const alive = info.pid ? isPidAlive(info.pid) : false;
      if (alive && !flags.has('--force')) {
        throw Error(`Refusing to remove lock held by active pid ${info.pid}. Pass --force only if you are certain.`);
      }
      fs.unlinkSync(lockFile);
      console.log(`Removed lock file${info.pid ? ` (pid ${info.pid})` : ''}.`);
    }
  }

  const targetId = positionals[1] !== undefined ? Number(positionals[1]) : null;
  if (positionals[1] !== undefined && (!Number.isInteger(targetId) || targetId <= 0)) {
    throw Error(`Invalid task ID: ${positionals[1]}`);
  }

  const recovered = changeBoard((board) => {
    const list = [];
    for (const item of board.tasks) {
      if (item.state !== 'In progress') continue;
      if (targetId !== null && item.id !== targetId) continue;
      if (item.pid && isPidAlive(item.pid) && !flags.has('--force')) {
        console.log(`Skipping task #${item.id}: pid ${item.pid} is still running (use 'adt cancel ${item.id}' first).`);
        continue;
      }
      item.state = 'Ready';
      item.error = 'Recovered after interrupted run';
      item.finishedAt = new Date().toISOString();
      delete item.pid;
      list.push(item.id);
    }
    return list;
  });

  if (recovered.length) {
    console.log(`Recovered tasks back to Ready: #${recovered.join(', #')}`);
  } else if (!flags.has('--unlock')) {
    console.log('No stuck tasks to recover.');
  }
}

function handleCancel(id) {
  const board = readBoard();
  const item = getTask(board, id);
  if (item.state !== 'In progress') {
    throw Error(`Task #${item.id} is not running (state: ${item.state})`);
  }
  if (item.pid && isPidAlive(item.pid)) {
    process.kill(item.pid, 'SIGTERM');
  }
  changeBoard((b) => {
    const current = getTask(b, id);
    current.state = 'Ready';
    current.error = 'Cancelled by user';
    current.finishedAt = new Date().toISOString();
    delete current.pid;
  });
  console.log(`Cancelled task #${item.id}.`);
}

function handleDiff(id, flags) {
  const board = readBoard();
  const item = getTask(board, id);
  if (!item.branch && !item.work) {
    throw Error(`Task #${item.id} has no recorded branch or worktree`);
  }

  const statOnly = flags.has('--stat');
  const diffFlag = statOnly ? ['--stat'] : [];

  if (item.work && fs.existsSync(item.work)) {
    const status = git(['status', '-s'], item.work);
    let committed = '';
    try {
      const baseRef = git(['rev-parse', 'HEAD'], root);
      committed = git(['diff', ...diffFlag, `${baseRef}...HEAD`], item.work);
    } catch {
      committed = '';
    }
    const working = git(['diff', ...diffFlag], item.work);
    console.log(`=== Worktree ${item.work} (${item.branch || 'detached'}) ===`);
    if (status) {
      console.log('--- Status ---');
      console.log(status);
    }
    if (committed) {
      console.log('--- Committed changes ---');
      console.log(committed);
    }
    if (working) {
      console.log('--- Uncommitted changes ---');
      console.log(working);
    }
    if (!status && !working && !committed) {
      console.log('No changes in worktree yet.');
    }
    return;
  }

  if (item.branch) {
    const output = git(['diff', ...diffFlag, `HEAD...${item.branch}`]);
    console.log(output || `No diff between HEAD and ${item.branch}.`);
  }
}

function handleClean(flags) {
  const board = readBoard();
  const includeAll = flags.has('--all');
  const confirmed = flags.has('--yes');

  const candidates = board.tasks.filter((item) => {
    if (!item.work || !fs.existsSync(item.work)) return false;
    if (item.state === 'In progress') return false;
    if (includeAll) return true;
    return item.state === 'Done';
  });

  if (!candidates.length) {
    console.log('No worktrees eligible for cleanup.');
    return;
  }

  if (!confirmed) {
    console.log('Worktrees eligible for cleanup (pass --yes to remove):');
    for (const item of candidates) {
      console.log(`  #${item.id} [${item.state}] ${item.work}`);
    }
    return;
  }

  for (const item of candidates) {
    try {
      const rmArgs = ['worktree', 'remove'];
      if (flags.has('--force')) rmArgs.push('--force');
      rmArgs.push(item.work);
      git(rmArgs);
      console.log(`Removed worktree for task #${item.id}: ${item.work}`);
    } catch (err) {
      console.error(`Failed to remove ${item.work}: ${err.message} (use --force to discard uncommitted changes)`);
    }
  }
}

function startDashboard(values) {
  initBoard();
  const port = values.port !== undefined ? Number(values.port) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Error(`Invalid port: ${values.port}`);
  }

  const token = randomUUID();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const templatePath = path.join(TOOLKIT_DIR, 'dashboard.html');
  const page = fs.readFileSync(templatePath, 'utf8').replace('__TOKEN__', token);

  const installedAgents = Object.fromEntries(
    VALID_AGENTS.map((agent) => [agent, commandExists(agent)]),
  );

  const sendJson = (res, status, payload) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(payload));
  };

  const readJsonBody = async (req, res) => {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 64_000) {
        sendJson(res, 413, { error: 'Request too large' });
        return null;
      }
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    try {
      if (!allowedHosts.has(req.headers.host)) {
        return sendJson(res, 403, { error: 'Invalid host' });
      }

      if (req.method === 'GET' && req.url === '/') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(page);
      }

      if (req.headers['x-adt-token'] !== token) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }

      if (req.method === 'GET' && req.url === '/api/board') {
        const board = readBoard();
        return sendJson(res, 200, {
          ...board,
          env: {
            hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
            hasTypesafeKey: Boolean(process.env.TYPESAFE_API_KEY),
            agents: installedAgents,
          },
        });
      }

      const logsMatch = req.method === 'GET' && req.url?.match(/^\/api\/task\/(\d+)\/logs$/);
      if (logsMatch) {
        const board = readBoard();
        const item = getTask(board, logsMatch[1]);
        const full = resolveLogPath(item.logFile);
        const content = full && fs.existsSync(full) ? readLogTail(full, 120) : '';
        return sendJson(res, 200, { id: item.id, logFile: item.logFile || null, content });
      }

      if (req.method === 'POST' && req.url === '/api/mode') {
        const body = await readJsonBody(req, res);
        if (!body) return;
        const target = body.mode;
        if (!['local', 'jev', 'gemini'].includes(target)) {
          return sendJson(res, 400, { error: 'Invalid mode. Use local, jev, or gemini.' });
        }
        if (['jev', 'gemini'].includes(target) && body.confirm !== true) {
          return sendJson(res, 400, {
            error: `${target} sends task descriptions to a hosted API. Confirm explicitly before enabling.`,
          });
        }
        changeBoard((board) => {
          board.mode = target;
        });
        return sendJson(res, 200, { mode: target });
      }

      if (req.method === 'POST' && req.url === '/api/route') {
        const body = await readJsonBody(req, res);
        if (!body) return;
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        if (!query || query.length > 2_000) {
          return sendJson(res, 400, { error: 'Provide a task description (1-2000 chars).' });
        }
        const board = readBoard();
        const fallbackMode = ['jev', 'gemini'].includes(board.mode) ? board.mode : 'local';
        const mode = body.mode && ['local', 'jev', 'gemini'].includes(body.mode) ? body.mode : fallbackMode;
        const decision = await decide(query, { provider: mode });
        let files = [];
        try {
          files = context(root, query, { limit: 6 });
        } catch {
          files = [];
        }
        return sendJson(res, 200, { mode, decision, files });
      }

      if (req.method === 'POST' && req.url === '/api/task') {
        const body = await readJsonBody(req, res);
        if (!body) return;
        const result = changeBoard((board) => {
          if (body.id) {
            if (body.agent !== undefined && body.state === undefined) {
              const item = getTask(board, body.id);
              if (!['Backlog', 'Ready'].includes(item.state)) {
                throw Error(`Task #${item.id} must be Backlog or Ready to reassign`);
              }
              if (body.agent !== '' && !VALID_AGENTS.includes(body.agent)) {
                throw Error(`Invalid agent "${body.agent}"`);
              }
              item.agent = body.agent;
              return item;
            }
            return moveTask(board, body.id, body.state);
          }
          return addTask(board, body.title, body.agent, body.deps);
        });
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Open http://127.0.0.1:${port}`);
  });
}

function printHelp() {
  console.log(`Agentic Dev Toolkit (adt)

Usage:
  adt init
  adt doctor [--json]
  adt start [--port 4173]
  adt status [--json]
  adt plan [--json]

Tasks & agents:
  adt task add <title> [--agent codex|claude|pi] [--deps 1,2]
  adt task list [--json]
  adt task depend <id> <depId>
  adt task move <id> <Backlog|Ready|Review|Done>
  adt agent assign <id> <codex|claude|pi>

Execution & inspection:
  adt run <id|--parallel> --yes [--local|--jev|--gemini] [--scout|--auto-scout] [--gate CMD|--no-gate] [--timeout SEC]
  adt run <id> --dry-run [--local|--jev|--gemini] [--scout|--auto-scout] [--gate CMD|--no-gate]
  adt logs <id> [--tail 80]
  adt diff <id> [--stat]
  adt cancel <id>
  adt recover [<id>] [--unlock] [--force]
  adt clean [--all] [--yes] [--force]

Configuration & context:
  adt mode [show|local|jev --yes|gemini --yes]
  adt gate [show|set <command>|clear]
  adt memory set <notes>
  adt memory show
  adt context <query> [--limit 8] [--json]
  adt route <query> [--local|--jev|--gemini] [--json]
  adt scout <query> --yes [--json]`);
}

function installSignalHandlers() {
  const onSignal = (signal) => {
    if (!activeChildren.size) process.exit(130);
    for (const [taskId, child] of activeChildren.entries()) {
      try {
        child.kill(signal);
      } catch {
        // Ignore kill failure.
      }
      console.error(`\nReceived ${signal}; stopping task #${taskId}...`);
    }
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
}

async function main() {
  const { positionals, flags, values } = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = positionals;

  if (flags.has('--version') || flags.has('-v') || cmd === 'version') {
    const pkg = JSON.parse(fs.readFileSync(path.join(TOOLKIT_DIR, 'package.json'), 'utf8'));
    console.log(pkg.version);
    return;
  }

  if (!cmd || flags.has('--help') || flags.has('-h') || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === 'init') {
    initBoard();
    console.log(dir);
    try {
      const ignored = spawnSync('git', ['check-ignore', '-q', '.adt/'], { cwd: root }).status === 0;
      if (!ignored) {
        console.warn('Note: add .adt/ to your project .gitignore to avoid committing local state or logs.');
      }
    } catch {
      // Ignore outside git.
    }
  } else if (cmd === 'doctor') {
    runDoctor(flags);
  } else if ((cmd === 'task' && sub === 'add')) {
    const title = rest.join(' ');
    const created = changeBoard((board) => addTask(board, title, values.agent || '', values.deps || []));
    if (flags.has('--json')) console.log(JSON.stringify(created, null, 2));
    else console.log(`Added task #${created.id}: ${created.title}${created.agent ? ` (${created.agent})` : ''}`);
  } else if ((cmd === 'task' && sub === 'list') || cmd === 'status') {
    const tasks = readBoard().tasks;
    if (flags.has('--json')) console.log(JSON.stringify(tasks, null, 2));
    else if (!tasks.length) console.log('No tasks yet. Use: adt task add "Your task"');
    else console.table(formatTaskRows(tasks));
  } else if (cmd === 'task' && sub === 'depend') {
    changeBoard((board) => {
      const item = getTask(board, rest[0]);
      const depId = Number(rest[1]);
      if (!['Backlog', 'Ready'].includes(item.state)) {
        throw Error(`Task #${item.id} must be Backlog or Ready to add dependencies`);
      }
      if (!Number.isInteger(depId) || depId <= 0 || depId >= item.id) {
        throw Error('Dependency must be an earlier task ID');
      }
      getTask(board, depId);
      item.deps = [...new Set([...item.deps, depId])];
    });
    console.log(`Task #${rest[0]} now depends on #${rest[1]}.`);
  } else if (cmd === 'task' && sub === 'move') {
    const moved = changeBoard((board) => moveTask(board, rest[0], rest.slice(1).join(' ')));
    console.log(`Task #${moved.id} -> ${moved.state}`);
  } else if (cmd === 'agent' && sub === 'assign') {
    changeBoard((board) => {
      const item = getTask(board, rest[0]);
      if (!['Backlog', 'Ready'].includes(item.state)) {
        throw Error(`Task #${item.id} must be Backlog or Ready to reassign`);
      }
      if (!VALID_AGENTS.includes(rest[1])) {
        throw Error(`Invalid agent "${rest[1]}". Choose one of: ${VALID_AGENTS.join(', ')}`);
      }
      item.agent = rest[1];
    });
    console.log(`Assigned task #${rest[0]} -> ${rest[1]}`);
  } else if (cmd === 'memory' && sub === 'set') {
    changeBoard((board) => {
      board.memory = rest.join(' ');
    });
    console.log('Memory updated.');
  } else if (cmd === 'memory' && sub === 'show') {
    console.log(readBoard().memory);
  } else if (cmd === 'mode') {
    if (sub === undefined || sub === 'show') {
      console.log(selectedMode(readBoard(), flags));
    } else if (['local', 'jev', 'gemini'].includes(sub)) {
      if (sub === 'jev' && !flags.has('--yes')) {
        throw Error('Jev sends task descriptions to a hosted, potentially billable service. Pass --yes to enable it.');
      }
      if (sub === 'gemini' && !flags.has('--yes')) {
        throw Error('Gemini Decision 2 sends task descriptions to Google AI (free-tier content may be used to improve products). Pass --yes to enable it.');
      }
      changeBoard((board) => {
        board.mode = sub;
      });
      console.log(`Project mode: ${sub}`);
    } else {
      throw Error('Use: adt mode [show|local|jev --yes|gemini --yes]');
    }
  } else if (cmd === 'gate') {
    if (sub === undefined || sub === 'show') {
      console.log(readBoard().gate || '(none)');
    } else if (sub === 'set') {
      const command = rest.join(' ').trim();
      if (!command) throw Error('Provide a quality gate command, e.g. adt gate set "npm test"');
      changeBoard((board) => {
        board.gate = command;
      });
      console.log(`Project quality gate: ${command}`);
    } else if (sub === 'clear') {
      changeBoard((board) => {
        delete board.gate;
      });
      console.log('Project quality gate cleared.');
    } else {
      throw Error('Use: adt gate [show|set <command>|clear]');
    }
  } else if (cmd === 'context') {
    const query = [sub, ...rest].filter(Boolean).join(' ');
    const results = context(root, query, { limit: values.limit ? Number(values.limit) : 8 });
    if (flags.has('--json')) console.log(JSON.stringify(results, null, 2));
    else console.table(results);
  } else if (cmd === 'route') {
    const query = [sub, ...rest].filter(Boolean).join(' ');
    const decision = await decide(query, { provider: selectedMode(readBoard(), flags) });
    console.log(flags.has('--json') ? JSON.stringify(decision, null, 2) : decision);
  } else if (cmd === 'scout') {
    if (!flags.has('--yes')) {
      throw Error('Pi scout sends task and possibly source contents to its configured provider; pass --yes to consent');
    }
    const query = [sub, ...rest].filter(Boolean).join(' ');
    const result = await scoutPaths(root, query);
    console.log(flags.has('--json') ? JSON.stringify(result, null, 2) : result);
  } else if (cmd === 'plan') {
    const board = readBoard();
    const runnable = board.tasks.filter((item) => ['Backlog', 'Ready'].includes(item.state) && depsReady(board, item));
    if (flags.has('--json')) console.log(JSON.stringify(runnable, null, 2));
    else if (!runnable.length) console.log('No runnable tasks right now.');
    else console.table(formatTaskRows(runnable));
  } else if (cmd === 'logs') {
    const board = readBoard();
    const item = getTask(board, sub);
    const full = resolveLogPath(item.logFile);
    const tail = values.tail !== undefined ? Number(values.tail) : 80;
    console.log(readLogTail(full, tail));
  } else if (cmd === 'diff') {
    handleDiff(sub, flags);
  } else if (cmd === 'cancel') {
    handleCancel(sub);
  } else if (cmd === 'recover') {
    handleRecover(positionals, flags);
  } else if (cmd === 'clean') {
    handleClean(flags);
  } else if (cmd === 'run') {
    if (flags.has('--dry-run')) {
      if (flags.has('--parallel')) {
        const board = readBoard();
        const ids = board.tasks
          .filter((item) => ['Backlog', 'Ready'].includes(item.state) && depsReady(board, item) && VALID_AGENTS.includes(item.agent))
          .map((item) => item.id)
          .slice(0, MAX_PARALLEL);
        if (!ids.length) {
          console.log('No eligible tasks to dry-run.');
          return;
        }
        for (const id of ids) await dryRunTask(id, { flags, values });
        return;
      }
      await dryRunTask(sub, { flags, values });
      return;
    }

    if (!flags.has('--yes')) {
      throw Error('Review tasks and explicitly pass --yes to launch agents (or use --dry-run to preview)');
    }

    const board = readBoard();
    selectedMode(board, flags);
    installSignalHandlers();

    if (!flags.has('--parallel') && sub === undefined) {
      throw Error('Specify a task ID or --parallel');
    }

    const ids = flags.has('--parallel')
      ? board.tasks
          .filter((item) => ['Backlog', 'Ready'].includes(item.state) && depsReady(board, item) && VALID_AGENTS.includes(item.agent))
          .map((item) => item.id)
          .slice(0, MAX_PARALLEL)
      : [Number(sub)];

    if (!ids.length) {
      console.log('No eligible tasks to run (need Backlog/Ready, dependencies Done, and agent assigned).');
      return;
    }

    const codes = await Promise.all(ids.map((id) => launchTask(id, { flags, values })));
    if (codes.some((code) => code !== 0)) process.exitCode = 1;
  } else if (cmd === 'start') {
    startDashboard(values);
  } else {
    throw Error(`Unknown command: ${cmd}. Run 'adt --help' for usage.`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
