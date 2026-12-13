# Agentic Dev Toolkit

Local-first, MIT-licensed toolkit for coordinating AI coding agents. Early prototype v0.2.0.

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
adt task add "Implement authentication"
adt agent assign 1 codex
adt task add "Add authentication tests"
adt task depend 2 1
adt agent assign 2 claude
adt plan
adt start
```

Open http://127.0.0.1:4173. The dashboard shares project state with the terminal; use a second terminal for commands. The original standalone demo is index.html.

## Run agents (experimental)

Install and configure the official Codex or Claude Code CLI separately, using authentication permitted by the provider. No credentials are collected by this toolkit. Review the tasks before running:

```sh
adt run 1 --yes
adt run --parallel --yes
adt status
```

Requires a Git repository with an existing commit. Up to three eligible tasks run in separate worktrees from HEAD. Worktrees are not a security sandbox. Review agent permissions, logs and changes before committing or merging. The toolkit never automatically pushes or merges. Exit success sends a task to Review, not Done. Manually integrate and test changes before marking Done; dependent tasks start from current HEAD, not unmerged worktrees. On Windows, executable wrappers may require WSL or native executable installation. Live provider integration has not been validated.

```sh
adt task move 1 Done
adt memory set "Project conventions and context"
adt memory show
npm test
```

Local state, logs and worktrees live in .adt/ (ignored in this repository; add .adt/ to your own project's ignore rules). Logs and memory are plaintext; do not store secrets. A crash may leave an active task or stale lock requiring manual recovery. Never remove a lock while a writer is active.

## Current features

CLI, shared local Kanban, dependency checks, manual agent assignment, bounded parallel launch, Git worktrees, log files, project notes, explicit launch approval, reusable coordination and review instructions in skills/.

## Roadmap

Automated quality gates, structured token metrics, agent cancellation/recovery, MCP server, dependency graph, GitHub Pages demo and npm distribution. Contributions welcome.

## License

MIT.
