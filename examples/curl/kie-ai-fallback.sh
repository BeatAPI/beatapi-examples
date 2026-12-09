#!/usr/bin/env bash
set -euo pipefail

# Minimal Kie.ai -> BeatAPI replacement with cURL:
#   1) Create an async video or image task (POST /v1/videos/tasks or /v1/images/tasks)
#   2) Poll GET /v1/tasks/{task_id} until succeeded, failed, or poll limit reached
#
# Environment variables:
#   TASK_KIND=video|image          Media task type (default: video)
#   BEATAPI_BASE_URL               API base URL (default: https://api.beatapi.io)
#   BEATAPI_API_KEY                Required unless DRY_RUN=1
#   IDEMPOTENCY_KEY                Optional Idempotency-Key header (<= 255 chars)
#   CONNECT_TIMEOUT_SECONDS        curl --connect-timeout (> 0, default: 10; alias: CONNECT_TIMEOUT)
#   REQUEST_TIMEOUT_SECONDS        curl --max-time per request (> 0, default: 60; alias: MAX_TIME)
#   MAX_POLLS                      Maximum poll requests (default: 120)
#   POLL_INTERVAL_SECONDS          Optional fixed sleep between polls (>= 0; default: server poll_after_seconds or 5)
#   DRY_RUN=1                      Print endpoint and payload without calling the API

TASK_KIND="${TASK_KIND:-video}"
BASE_URL="${BEATAPI_BASE_URL:-https://api.beatapi.io}"
BASE_URL="${BASE_URL%/}"
CONNECT_TIMEOUT_SECONDS="${CONNECT_TIMEOUT_SECONDS:-${CONNECT_TIMEOUT:-10}}"
REQUEST_TIMEOUT_SECONDS="${REQUEST_TIMEOUT_SECONDS:-${MAX_TIME:-60}}"
MAX_POLLS="${MAX_POLLS:-120}"
USER_POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS-}"
DEFAULT_POLL_INTERVAL_SECONDS="5"

POSITIVE_NUMBER_REGEX='^([0-9]*[1-9][0-9]*([.][0-9]+)?|0+[.][0-9]*[1-9][0-9]*)$'

if ! [[ "${MAX_POLLS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid MAX_POLLS=${MAX_POLLS}. Must be a positive integer." >&2
  exit 1
fi

if ! [[ "${CONNECT_TIMEOUT_SECONDS}" =~ ${POSITIVE_NUMBER_REGEX} ]]; then
  echo "Invalid CONNECT_TIMEOUT_SECONDS=${CONNECT_TIMEOUT_SECONDS}. Must be strictly greater than 0." >&2
  exit 1
fi

if ! [[ "${REQUEST_TIMEOUT_SECONDS}" =~ ${POSITIVE_NUMBER_REGEX} ]]; then
  echo "Invalid REQUEST_TIMEOUT_SECONDS=${REQUEST_TIMEOUT_SECONDS}. Must be strictly greater than 0." >&2
  exit 1
fi

if [[ -n "${USER_POLL_INTERVAL_SECONDS}" ]] && ! [[ "${USER_POLL_INTERVAL_SECONDS}" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  echo "Invalid POLL_INTERVAL_SECONDS=${USER_POLL_INTERVAL_SECONDS}. Must be a non-negative number." >&2
  exit 1
fi

if [[ "${TASK_KIND}" == "image" ]]; then
  ENDPOINT="${BASE_URL}/v1/images/tasks"
  PAYLOAD='{
    "model": "nano-banana-2",
    "prompt": "Editorial product photograph on a warm stone pedestal."
  }'
elif [[ "${TASK_KIND}" == "video" ]]; then
  ENDPOINT="${BASE_URL}/v1/videos/tasks"
  PAYLOAD='{
    "model": "seedance-2.5",
    "prompt": "A cinematic tracking shot through a rain-lit night market."
  }'
else
  echo "Unsupported TASK_KIND=${TASK_KIND}. Use 'video' or 'image'." >&2
  exit 1
fi

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  echo "POST ${ENDPOINT}"
  echo "${PAYLOAD}"
  echo "Poll with: curl --connect-timeout ${CONNECT_TIMEOUT_SECONDS} --max-time ${REQUEST_TIMEOUT_SECONDS} -H \"Authorization: Bearer \$BEATAPI_API_KEY\" ${BASE_URL}/v1/tasks/<task_id>"
  exit 0
fi

: "${BEATAPI_API_KEY:?Set BEATAPI_API_KEY before running this example.}"

http_request() {
  local method="$1"
  local url="$2"
  local data="${3:-}"
  local tmp_body
  tmp_body="$(mktemp)"

  local -a curl_args=(
    --silent
    --show-error
    --connect-timeout "${CONNECT_TIMEOUT_SECONDS}"
    --max-time "${REQUEST_TIMEOUT_SECONDS}"
    --request "${method}"
    --output "${tmp_body}"
    --write-out "%{http_code}"
    -H "Accept: application/json"
    -H "Authorization: Bearer ${BEATAPI_API_KEY}"
  )

  if [[ "${method}" == "POST" ]]; then
    curl_args+=(-H "Content-Type: application/json" --data "${data}")
    if [[ -n "${IDEMPOTENCY_KEY:-}" ]]; then
      curl_args+=(-H "Idempotency-Key: ${IDEMPOTENCY_KEY}")
    fi
  fi

  local http_code
  if ! http_code="$(curl "${curl_args[@]}" "${url}")"; then
    rm -f "${tmp_body}"
    return 1
  fi

  HTTP_STATUS="${http_code}"
  HTTP_BODY="$(cat "${tmp_body}")"
  rm -f "${tmp_body}"

  if [[ ! "${HTTP_STATUS}" =~ ^2[0-9][0-9]$ ]]; then
    echo "BeatAPI HTTP ${HTTP_STATUS} on ${method} ${url}: ${HTTP_BODY}" >&2
    return 1
  fi
}

# Step 1: Create the async media task (replaces POST /api/v1/jobs/createTask)
http_request "POST" "${ENDPOINT}" "${PAYLOAD}"
CREATED="${HTTP_BODY}"

TASK_ID="$(python3 -c '
import json, sys
try:
    payload = json.load(sys.stdin)
except Exception as exc:
    sys.stderr.write(f"Invalid JSON returned when creating task: {exc}\n")
    sys.exit(1)
data = payload.get("data") if isinstance(payload, dict) else None
task_id = data.get("id") if isinstance(data, dict) else None
if not isinstance(task_id, str) or not task_id.strip():
    sys.stderr.write("Create task response is missing a non-empty data.id.\n")
    sys.exit(1)
print(task_id.strip())
' <<< "${CREATED}")"

echo "Created task ${TASK_ID}; polling ${BASE_URL}/v1/tasks/${TASK_ID} ..." >&2

# Step 2: Bounded poll loop (replaces GET /api/v1/jobs/recordInfo?taskId=...)
LAST_STATUS="unknown"
for ((attempt = 1; attempt <= MAX_POLLS; attempt++)); do
  http_request "GET" "${BASE_URL}/v1/tasks/${TASK_ID}"
  POLL_RESPONSE="${HTTP_BODY}"

  PARSED="$(python3 -c '
import json, sys
try:
    payload = json.load(sys.stdin)
except Exception as exc:
    sys.stderr.write(f"Invalid JSON returned when polling task: {exc}\n")
    sys.exit(1)
data = payload.get("data") if isinstance(payload, dict) else None
if not isinstance(data, dict):
    sys.stderr.write("Poll response is missing object field data.\n")
    sys.exit(1)
status = data.get("status")
if not isinstance(status, str) or not status.strip():
    sys.stderr.write("Poll response is missing string field data.status.\n")
    sys.exit(1)
output = data.get("output") if isinstance(data.get("output"), dict) else {}
output_url = output.get("url") if isinstance(output.get("url"), str) and output.get("url").strip() else ""
if not output_url:
    media = output.get("media")
    if isinstance(media, list) and media and isinstance(media[0], dict):
        first_url = media[0].get("url")
        if isinstance(first_url, str) and first_url.strip():
            output_url = first_url.strip()
error_code = str(data.get("error_code") or "")
error_message = str(data.get("error_message") or "")
request_id = str(data.get("request_id") or "")
poll_after = data.get("poll_after_seconds")
poll_after_str = ""
if isinstance(poll_after, (int, float)) and not isinstance(poll_after, bool) and poll_after > 0:
    poll_after_str = str(poll_after)
for value in (status, output_url, error_code, error_message, request_id, poll_after_str):
    print(value.replace("\n", " ").replace("\r", " "))
' <<< "${POLL_RESPONSE}")"

  STATUS=""
  OUTPUT_URL=""
  ERROR_CODE=""
  ERROR_MESSAGE=""
  REQUEST_ID=""
  SERVER_POLL_AFTER=""
  {
    IFS= read -r STATUS || true
    IFS= read -r OUTPUT_URL || true
    IFS= read -r ERROR_CODE || true
    IFS= read -r ERROR_MESSAGE || true
    IFS= read -r REQUEST_ID || true
    IFS= read -r SERVER_POLL_AFTER || true
  } <<< "${PARSED}"

  if [[ -z "${STATUS}" ]]; then
    echo "Failed to parse task status for ${TASK_ID}." >&2
    exit 1
  fi

  LAST_STATUS="${STATUS}"
  echo "Attempt ${attempt}/${MAX_POLLS}: ${TASK_ID} status=${STATUS}" >&2

  if [[ "${STATUS}" == "succeeded" ]]; then
    if [[ -z "${OUTPUT_URL}" ]]; then
      echo "Task ${TASK_ID} succeeded without a non-empty output URL (request_id=${REQUEST_ID:-none})." >&2
      exit 1
    fi
    python3 -c '
import json, sys
payload = json.load(sys.stdin)
data = payload["data"]
output_url = sys.argv[1]
print(json.dumps({
    "task_id": data.get("id"),
    "status": data.get("status"),
    "output_url": output_url,
    "media": (data.get("output") or {}).get("media") or [],
}, indent=2))
' "${OUTPUT_URL}" <<< "${POLL_RESPONSE}"
    exit 0
  fi

  if [[ "${STATUS}" == "failed" ]]; then
    echo "Task ${TASK_ID} failed: error_code=${ERROR_CODE:-unknown} error_message=${ERROR_MESSAGE:-unknown} request_id=${REQUEST_ID:-none}" >&2
    exit 1
  fi

  if (( attempt < MAX_POLLS )); then
    if [[ -n "${USER_POLL_INTERVAL_SECONDS}" ]]; then
      SLEEP_SECONDS="${USER_POLL_INTERVAL_SECONDS}"
    elif [[ -n "${SERVER_POLL_AFTER}" ]]; then
      SLEEP_SECONDS="${SERVER_POLL_AFTER}"
    else
      SLEEP_SECONDS="${DEFAULT_POLL_INTERVAL_SECONDS}"
    fi
    sleep "${SLEEP_SECONDS}"
  fi
done

echo "Task ${TASK_ID} did not finish after ${MAX_POLLS} poll attempts (last_status=${LAST_STATUS}). Resume with: GET ${BASE_URL}/v1/tasks/${TASK_ID}" >&2
exit 1
