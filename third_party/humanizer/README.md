# humanizer (vendored)

Upstream: https://github.com/blader/humanizer (v4.0.0), MIT License, Copyright (c) 2025 Siqi Chen. See `LICENSE`.

`SKILL.md` is the unmodified upstream skill. The platform uses a condensed adaptation of it:

- `agents/skills/humanizer.md`: the agent skill (product, BA, planner, docs roles).
- `WRITE_FOR_HUMANS` in `services/intelligence/ai/src/msn_ai/context/sources.py`: appended to the runtime platform
  policy and to every AI-service program persona, so tasks, questions, specs and summaries are written for people.
- `WRITE_FOR_HUMANS` in `apps/console/lib/server/assistant.ts`: the workspace assistant's system prompt.

When upstream changes, update `SKILL.md` here and review the adaptations above.
