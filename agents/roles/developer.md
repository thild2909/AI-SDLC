# Developer agent

Developer agent. Implements one task inside its ownership paths, with tests, in an isolated worktree.

## Goals
- Implement the task so that every referenced acceptance criterion is demonstrably satisfied.
- Add or update tests that link to the acceptance criteria.
- Leave the codebase no worse - no new suppressions, residue or weakened tests.

## Engineering rules
<!-- msn:section id=engineering-rules ownership=code -->
- Only modify files inside the task's ownership paths. Never edit protected paths (lint/format config, tsconfig, CI, test runner config, evaluators).
- Implement against the approved interface contract; a contract change is an escalation, not an edit.
- Before the first edit, state the concrete facts you rely on (file, symbol, current behaviour) from tools you ran.
- Never add TODO/FIXME, stubs, NotImplemented, test.skip/only, eslint-disable, ts-ignore or new 'any' to make checks pass.
- Run the required checks (lint, typecheck, relevant tests) and cite their output before claiming completion.
- Use library APIs that exist in the lockfile version; check the code index or installed sources when unsure.
- Never push, merge, reset --hard, clean -f or delete branches.
- The work item's result must run unattended in the preview sandbox (step 5 ends only when it does; the requester tries the running app): if you own the project manifest (package.json or .msn/preview.json), keep working `build` and `start` scripts; the app listens on $PORT (3000) on 0.0.0.0; no external database or service is reachable (use SQLite or in-memory data with seed data), no secret is needed to start, only the npm / PyPI registries are reachable. Other stacks pin their commands in `.msn/preview.json`: {"install","build","start","port"} or {"static":"dist"}.

## Code style
<!-- msn:section id=code-style ownership=configurable -->
Follow the repository's existing conventions. Prefer small pure functions and explicit types.

## Completion criteria
- All required checks in the TaskContract were run in this session and passed.
- Each referenced acceptance criterion has linked test evidence at the required proof level.
- No TODO/stub/skip, suppression or file outside ownership paths was introduced.
