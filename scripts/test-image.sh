#!/bin/sh
# Runs the image the way compose does: read-only, no capabilities, data in a volume.
set -eu
image=${1:?provide image tag}
name="tebby-smoke-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
start() {
  docker run -d --name "$name" --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges -v "$name:/app/data" -p 127.0.0.1::4111 \
    -e AKUN_AI_PROVIDER=custom -e AKUN_AI_CUSTOM_BASE__URL=http://127.0.0.1:9/v1 \
    -e AKUN_AI_CUSTOM_API__KEY=fixture -e AKUN_AI_CUSTOM_MODEL=fixture \
    -e AGENT_ALLOWED_BACKENDS=https://backend.invalid "$image" >/dev/null
  url="http://$(docker port "$name" 4111/tcp | head -1)"
  for _ in $(seq 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ] && return
    [ "$(docker inspect -f '{{.State.Running}}' "$name")" = true ] || break
    sleep 1
  done
  docker logs "$name"; echo 'The container did not become healthy'; exit 1
}
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 60 "$@"; }
expect() { [ "$2" = "$3" ] || { echo "$1: expected $3, got $2"; docker logs "$name"; exit 1; }; }

start
expect 'configuration' "$(status "$url/__akun/agent/config")" 200
expect 'anonymous history' "$(status "$url/__akun/agent/threads")" 401
expect 'unknown site' "$(status -H 'Origin: https://evil.invalid' "$url/__akun/agent/threads")" 403
expect 'malformed host' "$(status -H 'Host: a b' "$url/__akun/agent/config")" 400
expect 'unreachable model' "$(status "$url/__akun/agent/health")" 503
expect 'still running' "$(status "$url/healthz")" 200
expect 'user' "$(docker inspect -f '{{.Config.User}}' "$image")" 65532:65532
before=$(date +%s)
docker stop -t 30 "$name" >/dev/null
[ $(($(date +%s) - before)) -lt 15 ] || { echo 'Stopping took too long'; exit 1; }
expect 'clean exit' "$(docker inspect -f '{{.State.ExitCode}}' "$name")" 0
# A second container on the same data must accept the existing database.
docker rm "$name" >/dev/null
start
echo 'Image works, keeps its data and stops cleanly.'
