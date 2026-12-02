#!/usr/bin/env bash
# Canonical local expander server (latency-tuned, measured 2026-11-21).
# Run from repo root: worker/scripts/serve-expander.sh [model.gguf]
#
# Required flags (enforced unconditionally; omitting -rea off causes ~110s/req):
#   -rea off   REQUIRED. Without it LFM3-v13b never emits EOS and generates to
#              max_tokens (measured ~110s/request vs ~6-7s with it on).
#   --jinja    Applies the model chat template; pairs with -rea off.
#   -fa on     Flash attention: measured 6.8s vs 9.2-9.8s bracketed baseline.
#   -c 2048    Expander prompts are ~50-180 tokens, replies <512; larger ctx
#              only grows the KV pool.
#
# Environment overrides:
#   LLAMA_SERVER_BIN  Path to llama-server binary
#   SLM_HOST          Bind address (default: 127.0.0.1; never expose unauthenticated)
#   SLM_PORT          Listen port (default: 9931)
#   SLM_THREADS       CPU threads (default: 4)
#   SLM_GPU_LAYERS    GPU offload layers (default: 0; set 99 on GPU hosts)
#   SLM_CTX_SIZE      Context window (default: 2048)

set -euo pipefail
cd "$(dirname "$0")/../.."

MODEL="${1:-vendor/models/lfm3-expand-v13b-q4km.gguf}"
BIN="${LLAMA_SERVER_BIN:-vendor/llama-old/b12000-vk/llama-b12000/llama-server}"
HOST="${SLM_HOST:-127.0.0.1}"
PORT="${SLM_PORT:-9931}"
THREADS="${SLM_THREADS:-4}"
GPU_LAYERS="${SLM_GPU_LAYERS:-0}"
CTX_SIZE="${SLM_CTX_SIZE:-2048}"

if [[ ! -x "$BIN" ]]; then
	echo "ERROR: llama-server binary not found or not executable at: $BIN" >&2
	echo "Set LLAMA_SERVER_BIN or install llama.cpp under vendor/." >&2
	exit 1
fi

if [[ ! -f "$MODEL" ]]; then
	echo "ERROR: GGUF model file not found at: $MODEL" >&2
	echo "Download red-ware/lfm3-expand-v13b (lfm3-expand-v13b-q4km.gguf) or pass model path as \$1." >&2
	exit 1
fi

echo "Starting llama-server on http://${HOST}:${PORT} (model=${MODEL}, threads=${THREADS}, ngl=${GPU_LAYERS}, ctx=${CTX_SIZE})" >&2
exec "$BIN" \
	-m "$MODEL" \
	--host "$HOST" \
	--port "$PORT" \
	-c "$CTX_SIZE" \
	-t "$THREADS" \
	-ngl "$GPU_LAYERS" \
	--jinja \
	--temp 0 \
	-rea off \
	-fa on
