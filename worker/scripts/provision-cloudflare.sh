#!/usr/bin/env bash
# P1 Owner Provisioning Script for Cloudflare Workers (support-compressor).
# Usage:
#   cd worker && ./scripts/provision-cloudflare.sh [--create-kv] [--deploy]
#
# Non-interactive mode: export API_KEYS and desired provider keys (e.g. GROQ_API_KEY,
# CEREBRAS_API_KEY) before running; otherwise the script prompts via `wrangler secret put`.
# Never prints secret values to stdout/stderr.

set -euo pipefail
cd "$(dirname "$0")/.."

CREATE_KV=false
DO_DEPLOY=false
for arg in "$@"; do
	case "$arg" in
		--create-kv) CREATE_KV=true ;;
		--deploy) DO_DEPLOY=true ;;
		-h|--help)
			echo "Usage: $0 [--create-kv] [--deploy]"
			exit 0
			;;
		*)
			echo "Unknown option: $arg" >&2
			exit 1
			;;
	esac
done

if ! command -v wrangler >/dev/null 2>&1; then
	echo "ERROR: wrangler CLI not found in PATH." >&2
	exit 1
fi

echo "==> 1. Verifying Cloudflare authentication"
wrangler whoami

if [[ "$CREATE_KV" == "true" ]]; then
	echo "==> 2. Creating SPAN_KV namespace"
	wrangler kv namespace create SPAN_KV
	echo "Paste the returned kv_namespaces block into worker/wrangler.jsonc before deploying."
else
	echo "==> 2. Skipping SPAN_KV creation (pass --create-kv to create)"
fi

put_secret() {
	local name="$1"
	local val="${!name:-}"
	if [[ -n "$val" ]]; then
		printf '%s' "$val" | wrangler secret put "$name"
		echo "  ✓ Provisioned secret: $name (from env)"
	else
		echo "  - Skipping $name (not set in env; run 'wrangler secret put $name' manually if needed)"
	fi
}

echo "==> 3. Provisioning API_KEYS and LLM provider secrets"
if [[ -z "${API_KEYS:-}" ]]; then
	echo "WARNING: API_KEYS is not set in env. The Worker fails closed (503) without API_KEYS." >&2
	echo "Tip: generate one with: export API_KEYS=\$(openssl rand -hex 32)" >&2
else
	put_secret API_KEYS
fi

for key in \
	GROQ_API_KEY \
	CEREBRAS_API_KEY \
	NIM_API_KEY \
	OPENROUTER_API_KEY \
	OPENTYPHOON \
	ROUTMY \
	EXPERIMENTALLABS \
	ANYAPI \
	DREAMPROMPTING \
	REGOLO \
	FREEMODEL; do
	put_secret "$key"
done

echo "==> 4. Running bundle pre-flight (wrangler deploy --dry-run)"
wrangler deploy --dry-run

if [[ "$DO_DEPLOY" == "true" ]]; then
	echo "==> 5. Deploying Worker"
	wrangler deploy
	echo "Verify post-deploy with: curl -sS https://<your-worker-domain>/ready"
else
	echo "==> 5. Dry-run complete. Re-run with --deploy when ready."
fi
