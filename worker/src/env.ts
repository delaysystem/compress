// Worker bindings (mirrors wrangler.jsonc + secrets).
// Secrets are set via `wrangler secret put` (owner step), never committed.
// SPAN_KV: unprovisioned until the owner creates the namespace; absence yields
// explicit 501s (tested), never silent behavior.
export interface Env {
	// API auth & hardening (set API_KEYS via `wrangler secret put API_KEYS`)
	API_KEY?: string;
	API_KEYS?: string;
	/** Explicit opt-in for local development only ('true'). Never set in production. */
	ALLOW_UNAUTHENTICATED?: string;
	/** Comma-separated allowlist of exact browser origins (empty = deny cross-origin). */
	CORS_ALLOWED_ORIGINS?: string;
	/** Per-client requests per minute ceiling (default: 60). */
	RATE_LIMIT_RPM?: string;
	/** Maximum JSON request body size in bytes (default: 65536). */
	MAX_BODY_BYTES?: string;

	// Upstream LLM provider keys (at least one required for Tier 3 expansion)
	NIM_API_KEY?: string;
	GROQ_API_KEY?: string;
	CEREBRAS_API_KEY?: string;
	OPENROUTER_API_KEY?: string;
	OPENTYPHOON?: string;
	ROUTMY?: string;
	EXPERIMENTALLABS?: string;
	ANYAPI?: string;
	DREAMPROMPTING?: string;
	REGOLO?: string;
	FREEMODEL?: string;

	// Span storage KV namespace
	SPAN_KV?: KVNamespace;
}
