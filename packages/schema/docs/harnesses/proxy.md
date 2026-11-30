# Key-holding Proxy — Harness Format

**Provider**: `proxy` (key-holding inference gateway routing to self-hosted or upstream endpoints)
**Status**: Ingested (`packages/core/proxy-adapter.ts`, `packages/core/proxy-energy.ts`)
**File Location**: `~/.uncloseai/proxy/**/*.jsonl` (override with `UNFIREHOSE_PROXY_DIR`)

## Overview

A key-holding inference proxy holds upstream API keys on behalf of clients (`uncloseai.js`, portals, and self-hosted vLLM nodes), stamps each forwarded call with `X-Request-Id`, and appends one JSONL record per completed request.

Ingesting these records under the `proxy` harness gives unfirehose:
- Per-lane accounting (`owner`, `keyed`, `anonymous`) so cost, Savings, and energy attribution separate our own sessions from external/public traffic on the same GPU (ticket 4012 item 15).
- Per-request prefill (`firstTokenAt - start`) and decode (`end - firstTokenAt`) timing windows for Grade B counter-measured energy attribution (ticket 4013 item 5).

## Native Event Format

One JSON object per line in `~/.uncloseai/proxy/*.jsonl` (or dated subdirectories such as `YYYY/MM/events.jsonl`):

```jsonc
{
  "id": "req_0192b8a0-4f10-7c21-9b00-000000000001",
  "lane": "owner",                     // "owner" | "keyed" | "anonymous"
  "keyId": "key_prod_01",              // string or null (null for anonymous)
  "model": "Lorbus/Qwen3.6-27B-int4-AutoRound",
  "node": "4090-ai.foxhop.net",
  "start": "2026-10-26T12:00:00.000Z",
  "firstTokenAt": "2026-10-26T12:00:00.400Z",
  "end": "2026-10-26T12:00:05.400Z",
  "promptTokens": 4000,
  "generatedTokens": 350,
  "cacheHits": 3200,
  "finishReason": "stop",
  "status": 200
}
```

Snake-case keys (`first_token_at`, `key_id`, `prompt_tokens`, `generated_tokens`, `cache_hits`, `finish_reason`) are also accepted.

## Canonical `unfirehose/1.0` Mapping

Each proxy request event normalizes to an `unfirehose/1.0` assistant message:

```json
{
  "$schema": "unfirehose/1.0",
  "type": "message",
  "role": "assistant",
  "id": "proxy:req_0192b8a0-4f10-7c21-9b00-000000000001",
  "sessionId": "proxy-owner-key_prod_01-2026-10-26",
  "timestamp": "2026-10-26T12:00:05.400Z",
  "model": "Lorbus/Qwen3.6-27B-int4-AutoRound",
  "provider": "proxy",
  "harness": "proxy",
  "durationMs": 5400,
  "usage": {
    "inputTokens": 800,
    "outputTokens": 350,
    "inputTokenDetails": {
      "cacheReadTokens": 3200,
      "cacheWriteTokens": 0
    }
  },
  "content": [
    {
      "type": "text",
      "text": "[proxy owner:key_prod_01] Lorbus/Qwen3.6-27B-int4-AutoRound on 4090-ai.foxhop.net (200, stop)"
    }
  ]
}
```

| Proxy field | `unfirehose/1.0` field | Transform |
|---|---|---|
| `id` | `id` | `"proxy:" + id` |
| `end` | `timestamp` | RFC 3339 UTC |
| `end - start` | `durationMs` | milliseconds |
| `model` | `model` | identity |
| `node` | `endpoint` | `http://<node>/v1` (unless explicit `endpoint` given) |
| `promptTokens - cacheHits` | `usage.inputTokens` | uncached prompt tokens |
| `cacheHits` | `usage.inputTokenDetails.cacheReadTokens` | prefix-cache hits |
| `generatedTokens` | `usage.outputTokens` | generated tokens |
| `lane`, `keyId`, `node`, `start`, `firstTokenAt`, `end`, `status`, `finishReason` | `proxy` | preserved as extension metadata and stored in `proxy_request_energy` |
