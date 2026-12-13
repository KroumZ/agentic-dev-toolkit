# Agentic Dev Toolkit

An early-stage, local-first toolkit for coordinating AI-assisted software development. No account or API key required for the initial Kanban.

## Quick start
Clone or download this repository and open `index.html` in a browser. Create tasks, assign agents by name, specify dependencies by task ID, and move tasks through the board. Data stays in browser local storage (not encrypted). Export JSON backups to keep your work portable.

## Implemented
- Five-column Kanban with task creation, editing, deletion and status changes.
- Manual agent assignments, task IDs and dependency checks.
- JSON import/export and local persistence.
- Reusable [coordination](skills/coordination.md) and [review](skills/review.md) instructions.

## Roadmap (not implemented)
- Dependency graph and parallel task planning.
- Claude Code and Codex adapters for real agent execution.
- Git integration, shared storage, project memory and token reporting.
- Automated quality gates and human approvals.

## Contributing
Open an issue or submit a pull request. Never commit secrets, proprietary code or personal data. Include reproduction steps for bugs and test changes locally.

Early prototype; not yet production-ready. MIT license.
