# Agentic Dev Toolkit

Local-first, MIT-licensed toolkit for coordinating AI coding agents. Early prototype v0.4.0.

## Try it

Requires Node.js 20+ and Git. Install from source (not published on npm yet):

```sh
git clone https://github.com/KroumZ/agentic-dev-toolkit.git
cd agentic-dev-toolkit
npm install -g .
```

From your own Git repository root:

```sh
adt init
adt doctor
adt task add "Implement authentication" --agent codex
adt task add "Add authentication tests" --agent claude --deps 1
adt plan
adt start
```

Open `http://127.0.0.1:4173` (or pass `--port <PORT>`). The dashboard shares project state with the terminal, displays project mode, quality gate, decision, exit status, duration, reported token usage, errors, and includes an inline read-only log viewer. Use a second terminal for commands. The original standalone demo is `index.html`.

## Run agents (experimental)

Install and configure the official Codex, Claude Code, or Pi CLI separately, using authentication permitted by the provider. No credentials are collected by this toolkit. Check your environment and preview before running:

```sh
adt doctor
adt run 1 --dry-run
adt run 1 --yes
adt run --parallel --yes
adt status
adt logs 1
adt diff 1 --stat
```

Requires a Git repository with an existing commit. Up to three eligible tasks run in separate worktrees from `HEAD`. Worktrees are not a security sandbox. Review agent permissions, logs, and changes before committing or merging. The toolkit never automatically pushes or merges. Exit success sends a task to `Review`, not `Done`. Manually integrate and test changes before marking `Done`; dependent tasks start from current `HEAD`, not unmerged worktrees. On Windows, executable wrappers may require WSL or native executable installation. Live provider integration has not been validated.

### Execution & recovery commands

- `adt run <id> --dry-run [--json]` — Preview branch, worktree, decision, quality gate, agent command, and prompt without modifying state.
- `adt run <id|--parallel> --yes [--timeout SEC] [--gate CMD|--no-gate]` — Run one or up to three eligible tasks (flags work in any order, e.g. `adt run --yes 1`).
- `adt logs <id> [--tail 80]` — View the tail of a task log file (`--tail 0` prints the full log).
- `adt diff <id> [--stat]` — Inspect status, committed diff, and uncommitted changes in a task worktree.
- `adt cancel <id>` — Send `SIGTERM` to a running task PID and return it to `Ready`.
- `adt recover [<id>] [--unlock] [--force]` — Recover stuck `In progress` tasks whose PID is no longer alive, and remove stale `.adt/lock` files with `--unlock` (refuses to delete a lock owned by a live PID without `--force`).
- `adt clean [--all] [--yes] [--force]` — Preview and remove `Done` task worktrees (`--all` includes other non-active tasks).
- `adt gate [show|set <cmd>|clear]` — Configure an optional default quality gate command (e.g. `npm test`). When set (or passed via `--gate`), the gate runs inside the task worktree after agent exit `0`; a failing gate returns the task to `Ready`.

```sh
adt task move 1 Done
adt clean --yes
adt memory set "Project conventions and context"
adt memory show
npm test
```

Local state, logs, and worktrees live in `.adt/` (ignored in this repository; add `.adt/` to your own project's ignore rules). Logs and memory are plaintext; do not store secrets.

## Current features

CLI (`adt`), shared local Kanban, dependency checks, manual agent assignment, bounded parallel launch, Git worktrees, persistent lock with retry and stale-PID detection, `dry-run`, `doctor`, `logs`, `diff`, `cancel`, `recover`, `clean`, optional quality gates, best-effort token/cost extraction from JSON/JSONL logs, skills guidance injected into agent prompts (`skills/`), explicit launch approval, and inline log viewer in the dashboard.

## Roadmap

Rich dependency graph, GitHub Pages demo, MCP server, measured token benchmarks, and npm distribution. Contributions welcome.

## License

MIT.

## Context optimization

`adt context "task description"` ranks tracked source paths and matching line numbers locally, without model calls. Source files containing `lock` in their name (such as `block.js`, `clock.ts`, or `unlock.py`) are preserved; lockfiles (`package-lock.json`, `yarn.lock`, `*.lock`, etc.), `.env*`, `*.min.*`, and `private.key` are excluded. Agent prompts automatically include bounded path hints; ranking is lexical, not semantic. `adt route "task description"` suggests a method and agent using local rules, not Jev. Pi can be assigned with `adt agent assign 1 pi` if its official CLI is installed and authenticated. Pi execution is experimental and may have broad tool permissions; only run trusted tasks in an isolated environment. Token benchmarks remain planned. No token savings have been measured.

## Jev + Pi (opt-in)

Install and configure Pi from https://pi.dev/ separately. Set `TYPESAFE_API_KEY` in your environment using a key from https://console.typesafe.ai/ (never commit it). Jev is a hosted, potentially billable service.

- `adt mode` / `adt mode show` — Show the active project routing mode (`local` by default).
- `adt mode local` — Persist local rule-based routing.
- `adt mode jev --yes` — Persist opt-in Jev routing for the project.
- Override per command with `--local` or `--jev` (for example `adt route "task" --jev` or `adt run 1 --yes --local`).

`adt route "task description" --jev` sends the task description to TypeSafe, not the repository contents, and returns typed method and agent suggestions plus reported token usage. Low-confidence decisions fall back to local rules; suggestions never override explicit agent assignment.

`adt scout "task description" --yes` uses Pi in a read-only tool configuration to select up to eight existing candidate paths. Pi may send source contents to its configured model provider; use only with approved data. This is not a filesystem sandbox. Extensions and session persistence are disabled for the scout. Invalid output, timeouts, and provider errors fall back to local ranking (fenced JSON arrays emitted by Pi are extracted cleanly, and bounded `stderr` details are reported on failure).

`adt run 1 --yes --jev --auto-scout` invokes Jev before execution and only runs Pi scouting if Jev judges it useful. `--scout` explicitly requests Pi scouting instead. Both are off by default. `adt status` shows stored task decisions, duration, gate status, and parsed token usage; the JSON board also records Jev usage and scout source. No automatic agent reassignment or claims of measured savings. Live API and CLI tests remain necessary.
