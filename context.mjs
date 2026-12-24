import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from',
  'dans', 'les', 'une', 'des', 'pour', 'sur',
  'faire', 'implement', 'add', 'fix',
]);

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|cpp|c|h|sql|md|vue|svelte|rb|php|swift)$/i;
const EXCLUDED_PATH = /(?:^|\/)(?:node_modules|vendor|dist|build|\.adt|\.git|secrets?|credentials?)(?:\/|\.|$)/i;
const EXCLUDED_FILE = /(?:(?:^|\/)\.env(?:\.|$)|\.min\.|(?:^|\/)[^/]*(?:-lock\.json|-lock\.yaml|\.lock)$|(?:^|\/)private\.key$)/i;

const MAX_FILES = 30_000;
const MAX_FILE_BYTES = 128_000;
const MAX_TOTAL_BYTES = 32_000_000;

function extractTerms(query) {
  if (typeof query !== 'string') return [];
  const normalized = query.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const tokens = normalized.match(/[\p{L}\p{N}]{3,}/gu) || [];
  return [...new Set(tokens.filter((word) => !STOP_WORDS.has(word)))].slice(0, 30);
}

export function context(root, query, { limit = 8 } = {}) {
  const terms = extractTerms(query);
  if (!terms.length) return [];

  const resolvedRoot = path.resolve(root);
  let realRoot;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return [];
  }

  const names = execFileSync('git', ['ls-files', '-z'], {
    cwd: resolvedRoot,
    maxBuffer: 16 * 1024 * 1024,
  })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  const results = [];
  let totalBytes = 0;

  for (const name of names.slice(0, MAX_FILES)) {
    if (!SOURCE_EXT.test(name) || EXCLUDED_PATH.test(name) || EXCLUDED_FILE.test(name)) {
      continue;
    }

    const fullPath = path.resolve(resolvedRoot, name);
    if (!fullPath.startsWith(resolvedRoot + path.sep)) continue;

    let stat;
    try {
      stat = fs.lstatSync(fullPath);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || totalBytes + stat.size > MAX_TOTAL_BYTES) {
        continue;
      }
      if (!fs.realpathSync(fullPath).startsWith(realRoot + path.sep)) {
        continue;
      }
    } catch {
      continue;
    }

    totalBytes += stat.size;

    let data;
    try {
      data = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    if (data.includes('\0')) continue;

    const lowerName = name.toLowerCase();
    const lines = data.split(/\r?\n/);
    let score = 0;

    for (const term of terms) {
      if (lowerName.includes(term)) score += 12;
    }

    const matchingLines = [];
    for (let i = 0; i < lines.length; i++) {
      const lowerLine = lines[i].toLowerCase();
      const hits = terms.filter((term) => lowerLine.includes(term)).length;
      if (hits) {
        score += Math.min(hits, 3);
        if (matchingLines.length < 4) matchingLines.push(i + 1);
      }
    }

    if (score > 0) {
      results.push({ path: name, score, lines: matchingLines });
    }
  }

  const clampedLimit = Math.max(1, Math.min(Number(limit) || 8, 20));
  return results
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, clampedLimit);
}

export function route(query) {
  const q = String(query ?? '').toLowerCase();
  if (/security|vulnerab|audit|sécurité/.test(q)) {
    return { method: 'security-review', agent: 'claude' };
  }
  if (/test|regression|régression/.test(q)) {
    return { method: 'test-first', agent: 'codex' };
  }
  if (/architect|design|migration/.test(q)) {
    return { method: 'design-first', agent: 'claude' };
  }
  return { method: 'targeted-implementation', agent: 'codex' };
}

export function hints(root, query) {
  try {
    return context(root, query)
      .map((entry) => (entry.lines.length ? `${entry.path} (lines ${entry.lines.join(', ')})` : entry.path))
      .join('\n')
      .slice(0, 2400);
  } catch {
    return '';
  }
}
