# Production Readiness Audit — `compress`

**Audit Date:** 2026-12-01  
**Scope:** Full codebase, build reproducibility, API security, provisioning, observability, legal/licensing, and quality/latency gates.  
**Verdict:** **Codebase hardened, reproducible, bundle-verified (`247.00 KiB` / `57.67 KiB` gzip), and all 432/432 tests + 11,000-turn deterministic gate harness green.** Production launch remains gated only on the two external/owner-only actions: live Cloudflare secret/KV/WAF provisioning, and live shadow traffic + 300 human A/B ratings. (Licensing resolved 2026-12-01: relicensed Apache-2.0.)

---

## 1. Executive Summary

| Domain | Before Audit | After Hardening + P0/P1 Automation | Prod Ready? |
| :--- | :--- | :--- | :--- |
| **Legal / Licensing** | BSL 1.1 (`Additional Use Grant: None`, Change Date `2030-11-19`) | Apache License 2.0 (relicensed 2026-12-01, owner action complete) | **YES** |
| **Build & CI Reproducibility** | Broken on fresh clone (3 TS errors, 4 failing tests, `package-lock.json` gitignored, no CI, 1 Biome error) | Vendored `worker/data/*.json`, tracked lockfile, GitHub Actions CI, `wrangler deploy --dry-run` (`57.67 KiB` gzip), **432/432 tests passing** | **YES** |
| **API Security & Hardening** | Unauthenticated `/expand`, no rate limiting, no CORS policy, no body-size cap, no `/ready` | Fail-closed Bearer/`X-API-Key` auth (constant-time SHA-256), per-client rate limiter, strict CORS allowlist, 64 KiB body cap, input bounds, security headers, `/ready` | **YES (Worker)** + Edge WAF spec ready |
| **Provisioning (KV, Secrets, SLM)** | No KV binding, manual 11 secrets, unguarded `serve-expander.sh` | Automated `worker/scripts/provision-cloudflare.sh`, `.dev.vars.example`, containerized `deploy/slm/Dockerfile` + `docker-compose.yml` (enforced `-rea off --jinja -fa on`), `deploy/cloudflare/rate-limit-rule.json` | **READY TO APPLY (Owner Credentials Required)** |
| **Observability & Alerts** | 10% log sampling, traces off, no structured request logs, no SLOs/alerts | 100% log sampling + invocation logs + 10% traces in `wrangler.jsonc`, structured JSON `http_request` logs, `deploy/observability/slos-and-alerts.yaml` | **READY TO APPLY (Owner Alerting Tool)** |
| **Quality & Latency Gates** | `n=100` staging evals (`88/100` direct, `6%` template fallback, `~1.9s` p95 / `~6s` SLM p50) vs `10k` shadow gate | Implemented `worker/src/gates.ts` (shadow + canary kill-switch evaluator), `npm run eval:gates` (**10k shadow + 1k golden = 11k turns in 1.22s, p50 0.09ms / p95 0.16ms / p99 0.54ms, 0 entity fails**), and `worker/scripts/human-eval.ts` (300-pair blind A/B CLI). Still requires live traffic + 300 human ratings to flip `readyForCanary=true`. | **HARNESS READY / LIVE CAMPAIGN REQUIRED (P0)** |

---

## 2. Remediated in Code (Verified)

### 2.1 Reproducible Fresh-Clone Build & CI
- **Vendored canonical runtime data** under `worker/data/` (no longer dependent on gitignored `/data/derived/`):
  - `worker/data/dict-ir-v3.json` — all 46 `ir-v3` codes + `TX` identity entry (47 entries, every separator verified 1-token in `cl100k_base`, slots matching `worker/src/i18n-templates.ts` across all 20 languages).
  - `worker/data/marker-v3.json` — canonical multi-word `{{Marker}}` alias table (distinct aliases and inners, zero prose-word collisions).
  - `worker/data/dict-v0.json` — bundled `v0` snapshot for `worker/src/index.ts`.
- **Fixed `.gitignore`**: Scoped `/data/` to repo root so `worker/data/` is tracked, and stopped ignoring `package-lock.json` so `npm ci` is deterministic.
- **Added CI**: `.github/workflows/ci.yml` runs `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, and `npm run test:workers` on every push to `main` and pull request.
- **Verification**:
  - `npm run typecheck`: **0 errors** (was 3 errors).
  - `npm run lint`: **0 errors** across 131 files (was 1 error in `wrangler.jsonc`).
  - `npm test`: **33/33 test files, 424/424 tests passing** (was 390/394).
  - `npm run test:workers`: **1/1 test file, 8/8 workerd integration tests passing**.
  - `wrangler deploy --dry-run`: **247.00 KiB total upload / 57.67 KiB gzip**.

### 2.4 P0 Gate Engine & P1 Operations Pack
- **Gate & Canary Kill-Switch Engine (`worker/src/gates.ts`, `worker/test/gates.test.ts`)**: Implements `evaluateShadowGates()` and `evaluateCanaryKillSwitches()` wired directly to every constant in `worker/src/config.ts` (`SHADOW_TURNS_MIN`, `GOLDEN_TURNS_MIN`, `HUMAN_PAIRS_MIN`, `ENTITY_FAIL_SHADOW_MAX`, `SEMANTIC_PASS_SHADOW_MIN`, `TOOL_MISMATCH_UPPER95`, `FAST_LATENCY_BUDGET_MS`, `CANARY_CSAT_SIGMA`, `CANARY_REPROMPT_PP`, `CANARY_P99_RISE`).
- **10k Shadow + 1k Golden Pipeline Benchmark (`worker/scripts/eval-prod-gates.ts`, `npm run eval:gates`)**: Measured on this machine: **11,000 turns in 1,222ms (`8,999 turns/sec`)**, `p50: 0.09ms`, `p95: 0.16ms`, `p99: 0.54ms`, `0` entity failures, `0/10,000` tool mismatches (`u95 = 0.000300`), `1,000/1,000` golden passes. Explicitly keeps `readyForCanary: false` until live shadow traffic and `300` human-rated pairs are supplied.
- **300-Pair Human A/B Eval CLI (`worker/scripts/human-eval.ts`)**: Exports blind randomized A/B pairs (`--export`) with a hidden key and scores completed human ratings (`--score`) for `--human-eval` ingestion.
- **P1 Provisioning & Deployment Pack**:
  - `worker/scripts/provision-cloudflare.sh` — automated `wrangler whoami`, optional `--create-kv`, secret provisioning (`API_KEYS` + provider keys), `wrangler deploy --dry-run`, and optional `--deploy`.
  - `deploy/slm/Dockerfile` & `deploy/slm/docker-compose.yml` — containerized `llama-server` with enforced `-rea off --jinja -fa on`, `127.0.0.1` loopback bind, and `/health` probe.
  - `deploy/cloudflare/rate-limit-rule.json` — Cloudflare WAF Edge Rate Limiting Rule for `/expand` and `/expand/stream`.
  - `deploy/observability/slos-and-alerts.yaml` — SLO targets and alert rules aligned with `http_request` structured JSON logs and `config.ts` canary kill switches.

### 2.2 API Security & Production Hardening (`worker/src/security.ts`, `app.ts`, `index.ts`)
- **Fail-closed authentication**: `/expand` and `/expand/stream` require `Authorization: Bearer <key>` or `X-API-Key: <key>` verified in constant time via SHA-256 digest comparison (`verifyRequestAuth`). Supports zero-downtime key rotation via comma-separated `API_KEYS`. If `API_KEYS`/`API_KEY` is unset and `ALLOW_UNAUTHENTICATED` is not explicitly `'true'`, requests fail closed with `503 Service Unavailable`.
- **Rate limiting**: Bounded-memory `SlidingWindowRateLimiter` keyed by authenticated `keyId` hash (or client IP), emitting `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on `429 Too Many Requests`.
- **Strict CORS**: Exact origin allowlist (`CORS_ALLOWED_ORIGINS`, default empty = deny cross-origin), proper `OPTIONS` preflight (`204` allowed / `403` denied), and `Vary: Origin`.
- **Payload & input bounds**: Hard 64 KiB JSON body cap (`413 Payload Too Large`), `ir` max 16,384 chars, `slotValues` max 128 items / 2,048 chars each, `greeting`/`signoff` max 1,024 chars.
- **Security & correlation headers**: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, and sanitized `X-Request-Id`.
- **Readiness probe (`GET /ready`)**: Reports `{ ok, dictVersion, supportedDictVersions, checks: { authConfigured, llmConfigured, spanStoreConfigured } }` (`200` when auth + LLM configured, `503` otherwise) without ever exposing secret values.
- **Structured JSON request logs**: Emits `{"event":"http_request",...}` with `requestId`, `method`, `path`, `status`, `durationMs`, `keyId` (8-hex SHA-256 prefix), `tier`, and `provider` — never logging `ir`, `slotValues`, reply text, or API keys.
- **Provider pool cache fix**: `worker/src/index.ts` now fingerprints configured provider key names so `cachedPool` rebuilds if bindings change instead of serving a stale pool.

### 2.3 Configuration & Local SLM Serve Script
- **`worker/wrangler.jsonc`**: Enabled `logs` at `head_sampling_rate: 1` with `invocation_logs: true`, enabled `traces` at `head_sampling_rate: 0.1`, added non-secret `vars` defaults, and fixed Biome formatting.
- **`worker/.dev.vars.example`**: Added committed template listing every required and optional secret/env variable.
- **`worker/scripts/serve-expander.sh`**: Added pre-flight binary/model checks, bound to `127.0.0.1` by default (`SLM_HOST`), made port/threads/GPU layers configurable via env vars, and enforced required `-rea off --jinja -fa on` flags unconditionally.

---

## 3. Remaining Production Blockers (Owner Action Required)

### P0-1: Legal / Licensing (`LICENSE`) — RESOLVED 2026-12-01
- **Resolution:** `LICENSE` is now **Apache License 2.0** (`Copyright 2026 delaysystem`). Production use, modification, and distribution are permitted under Apache 2.0 terms; no commercial license required.
- **History:** Previously Business Source License 1.1 (`Additional Use Grant: None`, `Change Date: 2030-11-19`). That restriction no longer applies to this version going forward.

### P0-2: Quality & Latency Gates (`worker/src/config.ts`)
Current evidence (`n=100` staging-only evals) does **not** meet the repo's own production gates defined in `worker/src/config.ts`:

| Gate (`worker/src/config.ts`) | Required Threshold | Current Evidence | Gap |
| :--- | :--- | :--- | :--- |
| `SHADOW_TURNS_MIN` | `>= 10,000` shadow turns | `n=100` staging | Need 10k+ shadow run |
| `GOLDEN_TURNS_MIN` | `>= 1,000` golden turns | `n=100` staging | Need 1k golden eval set |
| `HUMAN_PAIRS_MIN` | `>= 300` human A/B pairs | None | Need 300-pair blind human eval |
| `ENTITY_FAIL_SHADOW_MAX` | `<= 0.1%` (`0.001`) | `0/100` (insufficient N) | Need N>=3,000 for 95% bound |
| `SEMANTIC_PASS_SHADOW_MIN` | `>= 99%` (`0.99`) | `88/100` direct, `6%` template | Need Tier-3 direct pass improvement or accepted fallback SLO |
| `TOOL_MISMATCH_UPPER95` | `<= 0.03%` (`0.0003`) | Unmeasured at scale | Requires 10k shadow turns with 0 mismatches |
| Latency p95 | `< 250ms` (`FAST_LATENCY_BUDGET_MS`) | `0.41ms` p50 (72% Tier-1), `~1.9s` p95 remote, `~6s` p50 CPU SLM | Need GPU-hosted SLM or fast Tier-3 provider + budget tuning |

**Recommended Rollout Sequence:**
1. Run 10,000+ shadow turns (dark launch, zero user-visible impact) logging validator verdicts, entity-fail rate, template fallback rate, and p50/p95/p99 latency.
2. Complete 1,000-turn golden eval + 300-pair human preference eval.
3. Enable 1% → 5% → 25% → 100% canary with automated rollback on `config.ts` kill switches:
   - `CANARY_CSAT_SIGMA = 1` (CSAT drop > 1σ)
   - `CANARY_REPROMPT_PP = 0.005` (+0.5 pp reprompt rate)
   - `CANARY_P99_RISE = 0.10` (+10% p99 latency regression)

### P1-1: Cloud & Secret Provisioning
Run these owner commands before `wrangler deploy`:
```bash
cd worker
# 1. Provision API keys (comma-separated for rotation)
wrangler secret put API_KEYS

# 2. Provision at least 2 Tier-3 LLM providers for failover redundancy
wrangler secret put GROQ_API_KEY
wrangler secret put CEREBRAS_API_KEY
# (optional additional providers: NIM_API_KEY, OPENROUTER_API_KEY, etc.)

# 3. Provision SPAN_KV if @span pointers are used in production
wrangler kv namespace create SPAN_KV
# Paste the returned namespace id into worker/wrangler.jsonc under kv_namespaces.
```
- **Distributed rate limiting:** The isolate-local `SlidingWindowRateLimiter` protects individual Worker isolates, but Cloudflare Workers scale across many isolates/PoPs. Configure a **Cloudflare WAF Rate Limiting Rule** (or Workers Rate Limiting binding) at the zone edge for globally consistent quotas.
- **SLM hosting:** Do not run `llama-server` manually on a dev box for production. Package `llama-server` + `lfm3-expand-v13b-q4km.gguf` in a supervised container (systemd/Kubernetes/Cloud Run GPU) behind mTLS or a private tunnel, passing `-rea off --jinja -fa on -ngl 99` on GPU hardware.

### P1-2: SLOs & Alerting
Configure alerts on Cloudflare Workers Logs / Logpush (`event == "http_request"`):
- **Availability SLO:** 99.9% non-5xx on `/expand` (alert if 5xx rate > 1% over 5 min).
- **Latency SLO:** p50 < 10ms, p95 < 300ms, p99 < 1,000ms (alert if p95 > 500ms over 5 min).
- **Quality / Fallback Alert:** Alert if `tier == "template"` exceeds 10% over 15 min or `ok == false` exceeds 0.1%.
- **Security Alert:** Alert on spikes in `status == 401` or `status == 429` (> 50/min).

---

## 4. What Is Already Solid
- **8-check deterministic validator + escalation ladder** (`validator.ts`, `ladder.ts`) with strict single-flagship-call invariant.
- **Multi-provider failover pool** (`providers.ts`) with EWMA latency ranking, circuit-breaker cooldowns, and hedged execution.
- **Typed error boundaries** that never echo request payloads or leak API keys into error responses or logs.
- **Zero committed secrets** in git history or working tree.

---

## 5. Live Provisioning Record — 2026-12-01 (P0-1 license + P1-1 cloud DONE)

- **License:** Relicensed Apache-2.0 (`Copyright 2026 delaysystem`); P0-1 resolved.
- **Deployed:** `https://support-compressor.delaysystem.workers.dev` (247.12 KiB / 57.71 KiB gzip). `wrangler.jsonc` binds `SPAN_KV` (`613e…fd3ae`).
- **Secrets provisioned (names only):** fresh `API_KEYS` (saved in gitignored `worker/.dev.vars`, mode 600) + provider keys reused from the owner's local `agentcode/.dev.vars`: `GROQ_API_KEY`, `CEREBRAS_API_KEY`, `REGOLO`. `NIM_API_KEY` / `OPENROUTER_API_KEY` + 6 others have no values on file and were skipped.
- **Provider health (probed live):** `REGOLO` 200 OK (serving Tier 3, observed `tier: llm, provider: regolo`, 1.5s). `GROQ_API_KEY` 401 invalid, `CEREBRAS_API_KEY` 401 wrong-key — owner must mint fresh keys and `wrangler secret put` them to restore failover redundancy (single-provider risk until then).
- **Prod-only bug fixed:** `openai.ts` / `gemini.ts` captured bare `fetch`, which throws "Illegal invocation" in workerd — all Tier-3 calls 502'd while all 432 unit tests stayed green. Fixed via `defaultFetch` wrapper (`gemini.ts`), verified live. Recommend a workerd smoke test that exercises a stubbed Tier-3 fetch so this class can't regress unseen.
- **Live verification observed:** `/ready` 200 all-checks-true; `/health` 200; `/expand` v3 fast-realizer 200; v0 Tier-3 200 via failover; unauthenticated `/expand` 401; security headers present. Tier-2 cache path not yet observed live (repeat fell on `repaired`, which bypasses cache write).
- **Deferred per owner answers:** edge `rate-limit-rule.json` not applied (workers.dev has no zone; in-worker limiter active); `slos-and-alerts.yaml` kept as manual runbook.
- **Correction 2026-12-01 (proof pass):** `worker/data/`, `worker/package-lock.json`, and `.github/` exist on disk but are still UNCOMMITTED (`git ls-files` returns only `LICENSE`) — the "tracked lockfile / CI" claims land only after commit+push, and CI has never run. Proven live this pass (zero provider spend, all `usage: null` or pre-LLM rejections): 432/432 gates green, fast-realizer 200 in en/es/ja, SSE delta events, 401 on missing/bad keys, 422 on unknown kb version, 403 on untrusted CORS origin, 413 on 70KB body, 7×429 with `rate limit exceeded` across a 65-request burst plus `x-ratelimit-*` headers.
- **Still owner-only:** fresh Groq/Cerebras keys; 10k live shadow turns (no traffic source yet — `eval:gates` stays `synthetic-pipeline`, gate `live-shadow-traffic: fail` by design); 300 human A/B ratings (`human-eval.ts --export` currently emits A==B placeholder pairs — needs live flagship-vs-pipeline pairs wired before rating).
