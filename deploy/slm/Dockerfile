# Production SLM Expander Container (llama.cpp server + LFM3-1.7B GGUF).
# Enforces required latency flags (-rea off --jinja -fa on); omitting -rea off
# causes LFM3-v13b to generate to max_tokens (~110s/req).
#
# Build:
#   docker build -t compress-slm:v13b deploy/slm
# Run (mount GGUF model under /models):
#   docker compose -f deploy/slm/docker-compose.yml up -d

FROM ghcr.io/ggml-org/llama.cpp:server

ENV SLM_MODEL=/models/lfm3-expand-v13b-q4km.gguf \
    SLM_HOST=0.0.0.0 \
    SLM_PORT=9931 \
    SLM_THREADS=4 \
    SLM_GPU_LAYERS=99 \
    SLM_CTX_SIZE=2048

EXPOSE 9931

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${SLM_PORT}/health || exit 1

ENTRYPOINT ["/bin/sh", "-c", "test -f \"$SLM_MODEL\" || { echo \"ERROR: missing $SLM_MODEL\" >&2; exit 1; }; exec /app/llama-server -m \"$SLM_MODEL\" --host \"$SLM_HOST\" --port \"$SLM_PORT\" -c \"$SLM_CTX_SIZE\" -t \"$SLM_THREADS\" -ngl \"$SLM_GPU_LAYERS\" --jinja --temp 0 -rea off -fa on"]
