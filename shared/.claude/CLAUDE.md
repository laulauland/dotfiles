## Command Line Tools

- Use `fd` instead of `find`
- Use `rg` (ripgrep) instead of `grep`

## Version Control

Always use `jj` (Jujutsu), never `git`. Read-only `git` inspection (`git log`, `git diff`, `git show`, `git status`, `git blame`) is fine. Never run a `git` command that mutates the repository, worktrees, config, or remotes (`commit`, `push`, `pull`, `checkout`, `branch`, `merge`, `rebase`, `add`, `reset`, `stash`, `clone`, `init`, `fetch`, `tag`, `restore`, `switch`, `remote`, `config`, `worktree`). Use the `jj` equivalent.

Always rebase, never merge: when a branch or PR needs the latest main, rebase the stack onto `trunk()` and force-push — never create a "merge main into X" commit.

Always use non-interactive `jj` forms. Interactive commands open an editor or diff tool and hang the session:

- `jj describe`, `jj commit`, `jj squash`: always pass `-m "message"`.
- `jj split`: pass `-m` and explicit filesets.
- `jj diffedit`: never. Use `jj restore` or `jj squash` instead.
- `jj resolve`: only `jj resolve --list`; then edit conflict markers by hand.
- Never pass `-i`, `--interactive`, or `--tool`.
- To pick hunks, use `jj-hunk`. `jj-hunk list [-r <rev>] --format text` shows hunk indexes. Then `jj-hunk split [-r <rev>] '<spec>' "msg"` (selected hunks go to the first commit) or `jj-hunk squash [-r <rev>] '<spec>'` (into the parent). Spec: `{"files": {"src/a.rs": {"hunks": [0, 2]}, "src/b.rs": {"action": "keep"}}, "default": "reset"}`.

`jj` traps:

- jj snapshots every edit into `@`. Before you write files, make `@` the commit that must get them (`jj new --insert-after <rev> -m "msg"`, `jj edit <rev>`); never write while `@` is a planned placeholder commit.
- A squash that empties `@` abandons `@` and its description. To move part of `@`, use `jj split <paths>` or `jj squash --from <src> --into <dst> <paths>`; add `--keep-emptied` to keep the source.
- In revsets, `description("x")` matches only the full description. Use `description(substring:"x")`.

## Python

Use `uv` for every Python task. Never call `pip`, `poetry`, `python -m venv`, or a bare `python` interpreter directly.

- Run code and tools with `uv run` and `uvx`; never activate a virtualenv by hand.
- Manage dependencies with `uv add` and `uv remove`; start projects with `uv init`.
- Pin Python with `.python-version`. Commit `pyproject.toml`, `uv.lock`, and `.python-version`; never commit `.venv/`.
- Use `uv sync --frozen` and `uv lock --check` in CI and Docker.

## Writing style

Use ASD-STE100 Simplified Technical English to report to me.

## Rex tabs

Keep Rex sessions easy to read. Each tab you open is yours to close.

- Name each tab for its purpose (`<task>-e2e`, `<task>-mutants`), never `round2` or a generic label.
- Reuse one run tab per purpose (`rex run` into it) instead of opening a new tab for each attempt.
- Close each extra tab (`rex window close -s <session> <window>`) after you have read its result. Before your final report, close all extra tabs you opened; keep only the session's main tab.
- Do not close a tab you did not open, or one that still runs a program someone uses.
- If you run in a tab of a session that other tabs share (another agent's tab is there), do not run `rex session rename`; rename only your tab (`rex window rename`).
