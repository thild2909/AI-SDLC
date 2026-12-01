# Module: Workspace assistant (AI agent in the console)

Console `/workspace` chat. One agent turn per user message, run server-side by the **Claude Agent SDK** (Claude Code
harness) against Claude or DeepSeek's Anthropic-compatible API. Code: `apps/console/lib/server/assistant.ts`,
`assistant-backend.ts`, `assistant-memory-store.ts`, `lib/assistant-memory.ts`, `lib/chat.ts`,
`components/workspace/**`, settings in `lib/settings-assistant.ts` (Settings → Workspace assistant).

## Agent architecture

```
User goal ──► Agent / LLM brain (reasoning · planning · decisions)
                 │  uses: Memory · Tools · Planning · Guardrails
                 ▼
             Action / execution ──► Observation & evaluation ──┐
                 ▲                                              │
                 └──────── loop until goal met or a limit ◄─────┘
```

| Component | Implementation |
|---|---|
| **User goal** | The latest user message (+ attachments) with the selected project / work item as context; earlier turns replayed as a quoted transcript. The system prompt's *agent loop* makes the model restate the goal and ask one question when it is ambiguous. |
| **Agent / LLM brain** | Claude (Opus/Sonnet/Haiku/Fable) or DeepSeek (`deepseek-flash`, `deepseek-v4-pro`) with adaptive thinking and an admin-set effort, driven by the Agent SDK `query()` loop. |
| **Memory** | *Short-term:* the conversation (browser, per tenant + user). *Personal long-term:* `remember` / `forget` notes per user (`.data/assistant-memory.json`, ≤ 30 × 300 chars, secrets refused, framed as data in the prompt; users see and delete them under Settings → Workspace assistant). *Project memory:* `search_memory` / `read_memory` over the agents' governed memory (AI service). |
| **Tools** | In-process MCP server `msn`: platform tools (projects, work items, tasks, inbox, KPIs; grouped as plugins), memory tools, optional `WebSearch` (Claude only). Claude Code's built-in tools are disabled. |
| **Planning** | `update_plan` — goal + 2–7 steps with statuses (pending / in_progress / done / blocked / skipped), streamed as a `plan` event and shown as a live checklist. Required by the prompt for any request with ≥ 2 tool calls or any change. |
| **Guardrails** | Supervised mode (writes become proposals a person confirms; proposals expire after 24 h); Autonomous only if an admin allows it; inbox approvals are never a tool; platform RBAC/PDP on every call with the user's own token; tool/file/web content treated as data; tool isolation (`tools: []`, `strictMcpConfig`, `permissionMode: 'dontAsk'`, no settings/CLAUDE.md); verified session on `/api/chat`; secrets refused by personal memory. |
| **Action / execution** | Tool calls through the platform tRPC API (`tool_start` / `tool_result` events in the UI). |
| **Observation & evaluation** | Every tool result is read before the next step; errors are fed back (`isError`) so the plan adapts. After an autonomous write the entity is **read back** (`verifyWrite`) and the platform's real state is appended to the tool result. Before the final answer the agent calls `report_outcome` (achieved / partially_achieved / blocked / needs_user, what was verified, open issues), shown as an outcome card. |
| **Loop & limits** | Agent SDK loop until the model stops; hard limits: max tool rounds (`maxIterations`, default 16), cost cap per message (`maxCostUsd`, default $1 → `maxBudgetUsd`), 3 API retries, immediate stop on 401/403. Limit hits surface as `MAX_ITERATIONS` / `MAX_COST` errors. |

## Known limits
- Cost estimates come from Claude Code's price table; for DeepSeek models they may be missing, so only the step cap applies.
- Personal memory and console settings are files on the console server (one replica assumed).
- Project memory over HTTP needs the AI service to accept the console's credentials outside dev (see the AI service README).
