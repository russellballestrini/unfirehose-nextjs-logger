# Sharing Agent Traces (`format=sft` & `format=agent-traces`)

unfirehose exports recorded coding-agent sessions as locally redacted JSONL for supervised fine-tuning (`format=sft`) or public-domain community datasets (`format=agent-traces`, compatible with Hugging Face `agent-traces` and CommonTraces CC0 bundles).

## Export Formats

### 1. Chat SFT (`format=sft`, default)

One JSONL line per session in OpenAI function-calling / Hugging Face TRL chat format:

```json
{
  "messages": [
    { "role": "user", "content": "Add pagination to /orders" },
    {
      "role": "assistant",
      "content": "Reading the route first.",
      "tool_calls": [
        {
          "id": "toolu_1",
          "type": "function",
          "function": { "name": "Read", "arguments": "{\"file_path\":\"src/orders.ts\"}" }
        }
      ]
    },
    { "role": "tool", "tool_call_id": "toolu_1", "content": "export function listOrders() { ... }" },
    { "role": "assistant", "content": "Added cursor pagination and tests." }
  ]
}
```

Pass `metadata=1` to attach a `metadata` object (`session`, `project`, `harness`, `models`, `startedAt`, `turns`, `gitBranch`, `toolErrorCount`, `recoveredErrors`). Pass `includeSealedThinking=1` to also include `sealedThinkingBlocks` and `sealedThinkingBytes` (counts and byte lengths of empty/sealed reasoning blocks, preserving the signal without revealing text).

### 2. Hugging Face `agent-traces` / CommonTraces (`format=agent-traces`)

One JSONL line per session dedicated under CC0 1.0:

```json
{
  "trace_id": "session-uuid",
  "schema": "agent-traces/v1",
  "license": "cc0-1.0",
  "source": "claude-code",
  "model": "claude-sonnet-4-6",
  "created_at": "2026-10-20T10:00:00.000Z",
  "messages": [ ... ],
  "metadata": {
    "project": "my-open-source-tool",
    "git_branch": "main",
    "turns": 4,
    "tool_error_count": 1,
    "recovered_errors": 1,
    "sealed_thinking_blocks": 0,
    "sealed_thinking_bytes": 0
  }
}
```

Bundle helpers in `@unturf/unfirehose/training-export` (and `@unturf/unfirehose/agent-traces-bundle`) produce the accompanying manifest and dataset card:

- `buildTraceIndexEntry(trace)` — one line for `index.jsonl` (`trace_id`, `source`, `model`, `turns`, `bytes`, `created_at`, `license`).
- `buildCc0DatasetCard(stats, opts)` — Hugging Face Dataset Card `README.md` with YAML frontmatter (`license: cc0-1.0`, `tags: [agent-traces, unfirehose]`), counts, and redaction summary.

## Local Redaction & Pre-Export Review

All redaction runs locally before bytes leave unfirehose:

1. **Secrets & credentials** — API keys (Anthropic, OpenAI, GitHub, AWS, Google, Slack, unsandbox), JWTs, bearer tokens, URL credentials, `KEY=value` secret assignments, and PEM private keys are replaced with numbered placeholders (`__API_KEY_1__`, `__PRIVATE_KEY_1__`, etc.).
2. **PII & home paths** — emails, phone numbers, IPs, and usernames inside `/home/<user>/`, `/Users/<user>/`, and `C:\Users\<user>\` paths are replaced while keeping JSON tool arguments parseable.
3. **Path obfuscation (`obfuscatePaths=1`)** — strips or neutralizes local repository root paths across prompts, tool arguments, and outputs.
4. **Custom blocklist terms (`customTerms=acme,internal-host`)** — adds project-specific terms (internal domains, customer names, codenames) to the local redaction pass.
5. **Smart session triage (`candidates=1`)** — `rankExportCandidates(db, opts)` excludes private/hidden projects, penalizes any session with secret alerts, rewards multi-turn sessions with execution evidence (tool calls + recovered errors), and routes prose-only / sycophancy-risk loops into separate calibration buckets.
6. **Dry-run preview (`dryRun=1`)** — streams through the exact redaction pipeline and returns counts, redaction totals by type, masked context previews, high-entropy suspicious findings, byte size, and a redacted sample line without writing a bundle.
7. **Offline external-roster shadow reconciliation (`scripts/reconcile-traces.ts`)** — verifies `traces.jsonl` and `index.jsonl` against an independently exported roster (`exit 0` `BALANCED`, `exit 1` `REVIEW` for per-trace discrepancies including zero-sum offsetting errors, `exit 2` `HOLD` for omitted IDs, mutated-ID collisions, or malformed JSONL):
   ```bash
   npx tsx scripts/reconcile-traces.ts traces.jsonl index.jsonl roster.json
   ```

> **Honest redaction boundary:** Pattern and entropy scanning is defense-in-depth, not a guarantee of zero leakage. Always inspect the dry-run masked previews and high-entropy findings before sharing any bundle externally, and never export sessions containing regulated personal, child, or tax-return data.

## Agentic Flight Recorder & Incident Readiness

Unfirehose's local-first hash-chained session log, rewrite witness, file/git/network action ledger, secret-leak alerts, and external-roster reconciliation provide an auditable trail of autonomous agent behavior without shipping raw telemetry to third-party clouds. Operators can substantiate monitoring and safeguarding practices, detect silent history rewrites, and support rapid incident review (e.g., 72-hour cyber incident reporting) from their own SQLite database.

## Reading Community Traces Back In

`@unturf/unfirehose/agent-traces-adapter` provides a read-only normalizer:

- `parseAgentTraceLine(raw)` parses one `agent-traces/v1` (or ShareGPT-style) JSONL line.
- `agentTraceToUnfirehoseEntries(trace)` converts it into canonical `unfirehose/1.0` `session` and `message` entries.

## Agent Skill Prompt: `share-traces`

Drop the following prompt into a coding agent session to triage, review, and package a CC0 trace bundle interactively with a human in the loop:

```markdown
# Skill: share-traces

Help the human select, review, and export clean coding-agent traces from their local unfirehose instance (`http://127.0.0.1:3000`) as a CC0 1.0 bundle ready for Hugging Face `agent-traces` or CommonTraces.

## Rules
- Never upload or publish anything without explicit human approval.
- Never include sessions from private or hidden repositories, or sessions with secret alerts.
- Always show redacted previews and redaction counts before downloading the final bundle.

## Workflow

1. **Discover export candidates**
   Fetch ranked candidates:
   ```bash
   curl -s "http://127.0.0.1:3000/api/training-export?candidates=1&publicOnly=1&limit=25"
   ```
   Present a concise table of recommended sessions (`sessionUuid`, `projectDisplay`, `harness`, `model`, `turns`, `recoveredErrors`, `secretAlerts`, `score`). Ask the human which `sessionIds` to include and whether to add any `customTerms` (internal names, domains) or `obfuscatePaths=1`.

2. **Dry-run & inspect redacted preview**
   Run a dry-run on the selected sessions:
   ```bash
   curl -s "http://127.0.0.1:3000/api/training-export?dryRun=1&format=agent-traces&toolErrors=keep&obfuscatePaths=1&sessionIds=<ID1>,<ID2>&customTerms=<TERM1>,<TERM2>"
   ```
   Show the human:
   - Total traces, turns, messages, and byte size
   - Redaction counts by category (`stats.redactions`)
   - The redacted `sample` trace so they can verify no sensitive terms remain

3. **Download the CC0 JSONL bundle**
   Once the human approves the preview, download the traces:
   ```bash
   curl -sS "http://127.0.0.1:3000/api/training-export?format=agent-traces&toolErrors=keep&obfuscatePaths=1&sessionIds=<ID1>,<ID2>&customTerms=<TERM1>,<TERM2>" \
     -o traces.jsonl
   ```
   Generate `index.jsonl` (using `buildTraceIndexEntry`) and `README.md` (using `buildCc0DatasetCard`) in an output folder alongside `traces.jsonl`.

4. **Final handoff**
   Verify every line in `traces.jsonl` parses as JSON and carries `"license":"cc0-1.0"`, report the output folder path, and wait for the human to decide if and where to publish (e.g., `huggingface-cli upload` or CommonTraces submission).
```
