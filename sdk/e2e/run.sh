#!/usr/bin/env bash
# Runs every SDK against a local copy of the Worker.
#   sdk/e2e/run.sh                 all SDKs
#   sdk/e2e/run.sh js python       only some (js, python, go, php, wordpress, dart, kotlin, rust)
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PORT=${PORT:-8799}
STATE=$(mktemp -d)
cd "$ROOT"

export NM_BASE_URL="http://127.0.0.1:$PORT"
export NM_API_KEY="e2e-api-key-123456"
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="$NO_PROXY"

if curl -fs --noproxy '*' "$NM_BASE_URL/health" >/dev/null 2>&1; then
  echo "Port $PORT is already in use; stop that server or set PORT."; exit 1
fi

# A throwaway Firebase service account, so device registration (FCM) can be tested.
FCM_PEM=$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null)
FCM_JSON=$(FCM_PEM="$FCM_PEM" node -e 'console.log(JSON.stringify({type:"service_account",project_id:"e2e-project",client_email:"e2e@e2e-project.iam.gserviceaccount.com",private_key:process.env.FCM_PEM}))')

# setsid puts wrangler and its workerd children in their own process group,
# so cleanup can stop all of them.
setsid npx wrangler dev --port "$PORT" --ip 127.0.0.1 --persist-to "$STATE" \
  --var "UI_PASSWORD:e2e-password-123" --var "API_KEY:$NM_API_KEY" \
  --var "PUBLIC_RATE_LIMIT_PER_MINUTE:100000" --var "MIN_POLL_INTERVAL_SECONDS:5" \
  --var "FCM_SERVICE_ACCOUNT:$FCM_JSON" \
  >"$STATE/wrangler.log" 2>&1 &
PID=$!
cleanup() {
  kill -TERM -- "-$PID" 2>/dev/null || kill "$PID" 2>/dev/null || true
  wait "$PID" 2>/dev/null || true
  rm -rf "$STATE"
}
trap cleanup EXIT

for _ in $(seq 1 90); do
  if curl -fs --noproxy '*' "$NM_BASE_URL/health" >/dev/null; then break; fi
  sleep 1
done
if ! curl -fs --noproxy '*' "$NM_BASE_URL/health" >/dev/null; then
  echo "Worker did not start:"; cat "$STATE/wrangler.log"; exit 1
fi

targets=("$@")
[ ${#targets[@]} -eq 0 ] && targets=(js python go php wordpress dart kotlin rust)

fail() {
  echo "✘ $1 failed — last Worker log lines:"
  grep -vE "^\[custom build\]" "$STATE/wrangler.log" | tail -n 60
  exit 1
}

for t in "${targets[@]}"; do
  echo "▶ $t"
  case "$t" in
    js) node --test sdk/javascript/test/e2e.test.mjs || fail js ;;
    python) python3 -m unittest discover -s sdk/python/tests -v || fail python ;;
    go) (cd sdk/go && go vet ./... && go test -count=1 ./...) || fail go ;;
    php) php sdk/php/tests/e2e.php || fail php ;;
    wordpress) php sdk/wordpress/tests/e2e.php || fail wordpress ;;
    dart) (cd sdk/dart && dart pub get >/dev/null && dart test) || fail dart ;;
    kotlin) (cd sdk/kotlin && gradle test --rerun --console=plain -q) || fail kotlin ;;
    rust) (cd sdk/rust && cargo test --quiet) || fail rust ;;
    *) echo "unknown target: $t"; exit 2 ;;
  esac
done
echo "✔ all SDK tests passed"
