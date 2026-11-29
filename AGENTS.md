# Agent instructions

## Git

- Never commit, push, or create a pull request without explicit instructions
  to do so. Leave changes in the working tree and say what is ready.
- **Never commit or push directly on `main`, even if the user asks for it.**
  Create a branch first and commit there.
- **Name branches by the kind of work**, with one of these prefixes. Use the
  prefix that matches what the branch actually does; do not invent others
  (`feat/` is not a prefix — use `feature/`).
  - `feature/` — a new capability or user-visible change
  - `fix/` — a bug fix
  - `perf/` — performance work with no new behaviour
  - `chore/` — tooling, CI, dependencies or repository housekeeping
  - `docs/` — documentation only
  - `spike/` — an experiment or de-risk study, which may not ship
  Example: `feature/named-routes`, `fix/forward-tls`, `perf/proxy-cache`,
  `chore/branch-prefixes`, `docs/roadmap-v0.6`, `spike/a01-fast-agent`.
- The `feature-to-main` workflow opens a pull request for pushes to these
  prefixes; keep the branch name in step with it.
