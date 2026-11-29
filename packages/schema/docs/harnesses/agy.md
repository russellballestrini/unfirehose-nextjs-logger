# Antigravity CLI (`agy`) — Harness Format

**Provider**: Google (and multi-provider models)
**Status**: Supported: ingested from Antigravity CLI's own transcripts
**Adapter**: `packages/core/agy-adapter.ts`, read by `packages/core/db/ingest-foreign.ts`

## File Location

Antigravity CLI writes one append-only JSONL transcript per conversation alongside a SQLite summary index:

```
~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl
~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
~/.gemini/antigravity-cli/conversation_summaries.db
```

`AGY_HOME` overrides `~/.gemini/antigravity-cli`. Ingest prefers `transcript_full.jsonl` (untruncated thinking and tool arguments) and falls back to `transcript.jsonl` if absent.

`conversation_summaries.db` is opened read-only to attach each conversation's workspace path (`workspace_uris`, a JSON array of `file://` URIs), title, agent name, and `parent_conversation_id` / `nesting_depth` for subagent sidechains. If the summary database is absent or unreadable, transcripts still ingest without workspace metadata.

Conversations spawned by `agy-proxy` (`agent_name = 'raw'` or workspace under `/tmp/agy-proxy-ws-*`) are skipped on ingest because the calling harness (such as `uncloseai-cli`) already logs those turns under its own session.

## Transcript Lines

Each line is one completed step with a monotonically increasing `step_index`:

| `type` | Meaning |
|---|---|
| `USER_INPUT` | User prompt (often wrapped in `<USER_REQUEST>...</USER_REQUEST>` plus metadata tags) |
| `PLANNER_RESPONSE` | Assistant turn with `model`, `thinking`, `content`, `tool_calls[]`, `input_tokens`, `cache_read_tokens`, `output_tokens` |
| `GENERIC` | Tool execution output (`content`, `status`, optional `error`), emitted in order for the preceding `PLANNER_RESPONSE`'s `tool_calls[]` |
| `CHECKPOINT` | Context compaction summary; carries `input_tokens`, `cache_read_tokens`, `output_tokens` and inherits the conversation's last `model` |
| `SYSTEM_MESSAGE` | System notice |
| `ERROR_MESSAGE` | API or transport error |

Ingest resumes from a stored byte offset with the reader's folded state (`model`, `pendingTools`, `createdAt`) persisted in `ingest_offsets`, so live sessions stream incrementally without re-reading prior steps. If a file shrinks (compaction or rewrite), reading restarts from byte 0 and deterministic message ids (`agy:<conversation_id>:<step_index>`) deduplicate via `INSERT OR IGNORE`.

## Mapping as Ingested

| Transcript | Unfirehose |
|---|---|
| `USER_INPUT` | `role: "user"`, text block with `<USER_REQUEST>` wrapper stripped |
| `PLANNER_RESPONSE` | `role: "assistant"`: `thinking` → `reasoning`, `content` → `text`, `tool_calls[]` → `tool-call` (JSON-encoded string arg values decoded) |
| `GENERIC` | `role: "user"`, `tool-result` paired with the next queued `tool-call`; `status` `ERROR`/`INVALID` or `error` sets `isError` |
| `CHECKPOINT` | `role: "system"`, `subtype: "checkpoint"`, inherits last `model` and records compaction token usage |
| `SYSTEM_MESSAGE` / `ERROR_MESSAGE` | `role: "system"`, `subtype` `"system"` or `"error"` |
| `input_tokens` | `usage.inputTokens` (already non-cached prompt tokens) |
| `cache_read_tokens` | `usage.inputTokenDetails.cacheReadTokens` |
| `output_tokens` | `usage.outputTokens` |
| `parent_conversation_id` / `nesting_depth > 0` | `is_sidechain = 1`, `delegated_from = parent_conversation_id` |

Projects are `agy:<encoded cwd>`, using the same encoding and git-root project identity as Claude Code.

## Model Pricing

Antigravity CLI logs reasoning-effort tier suffixes on model ids (for example `gemini-4-neon-high`, `gemini-4-neon-medium`, `gemini-4-neon-low`). `packages/core/pricing.ts` resolves `gemini-*` names against `google/<model>` and `gemini/<model>` in the synced price ledger, falling back to the base model without the effort suffix when the suffixed id is not separately listed.
