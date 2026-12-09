#!/usr/bin/env bash
set -euo pipefail

# Minimal Kie.ai -> BeatAPI replacement with cURL:
#   1) Create an async video or image task (POST /v1/videos/tasks or /v1/images/tasks)
#   2) Poll task status and read data.output.url (GET /v1/tasks/{task_id})
#
# Set TASK_KIND=image to run an image task (default: video).
# Set DRY_RUN=1 to print the mapped endpoint and payload without calling the API.

TASK_KIND="${TASK_KIND:-video}"
BASE_URL="${BEATAPI_BASE_URL:-https://api.beatapi.io}"

if [[ "${TASK_KIND}" == "image" ]]; then
  ENDPOINT="${BASE_URL}/v1/images/tasks"
  PAYLOAD='{
    "model": "nano-banana-2",
    "prompt": "Editorial product photograph on a warm stone pedestal.",
    "aspect_ratio": "1:1",
    "resolution": "2K",
    "output_format": "png"
  }'
elif [[ "${TASK_KIND}" == "video" ]]; then
  ENDPOINT="${BASE_URL}/v1/videos/tasks"
  PAYLOAD='{
    "model": "seedance-2.5",
    "prompt": "A cinematic tracking shot through a rain-lit night market.",
    "duration": 5,
    "aspect_ratio": "16:9",
    "resolution": "720p",
    "generate_audio": true
  }'
else
  echo "Unsupported TASK_KIND=${TASK_KIND}. Use 'video' or 'image'." >&2
  exit 1
fi

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  echo "POST ${ENDPOINT}"
  echo "${PAYLOAD}"
  echo "Poll with: curl -H \"Authorization: Bearer \$BEATAPI_API_KEY\" ${BASE_URL}/v1/tasks/<task_id>"
  exit 0
fi

: "${BEATAPI_API_KEY:?Set BEATAPI_API_KEY before running this example.}"

# Step 1: Create the async media task (replaces POST /api/v1/jobs/createTask)
CREATED="$(curl --fail-with-body --silent --show-error \
  "${ENDPOINT}" \
  -H "Authorization: Bearer ${BEATAPI_API_KEY}" \
  -H "Content-Type: application/json" \
  --data "${PAYLOAD}")"

echo "${CREATED}"

# Step 2: Poll the task (replaces GET /api/v1/jobs/recordInfo?taskId=...)
TASK_ID="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["id"])' <<< "${CREATED}")"
echo "Polling ${BASE_URL}/v1/tasks/${TASK_ID} ..."

curl --fail-with-body --silent --show-error \
  "${BASE_URL}/v1/tasks/${TASK_ID}" \
  -H "Authorization: Bearer ${BEATAPI_API_KEY}"
