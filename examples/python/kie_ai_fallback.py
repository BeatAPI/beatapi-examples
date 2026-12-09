"""Minimal dependency-free Kie.ai to BeatAPI migration and fallback example.

Maps a Kie.ai Market job payload (`model`, `prompt`, `image_url`, `aspect_ratio`,
etc.) to BeatAPI's `POST /v1/images/tasks` or `POST /v1/videos/tasks`, polls
`GET /v1/tasks/{task_id}`, and reads the hosted `output.url`.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import urllib.error
import uuid
from typing import Any, Callable

from beatapi import BeatAPIClient, BeatAPIError

DEFAULT_MODELS = {
    "image": "nano-banana-2",
    "video": "seedance-2.5",
}

KNOWN_BEATAPI_MODELS = {
    "nano-banana",
    "nano-banana-2",
    "nano-banana-pro",
    "gpt-image-2",
    "seedream-5-pro",
    "seedream-5-lite",
    "seedance-2",
    "seedance-2.5",
    "veo-3.1",
    "kling-v3",
    "kling-v4",
    "minimax-h3",
}

NETWORK_ERROR_PATTERN = re.compile(
    r"\b(ENOTFOUND|EAI_AGAIN|NXDOMAIN|nodename nor servname|Temporary failure in name resolution|timed out)\b",
    re.IGNORECASE,
)


def _normalize_images(source: dict[str, Any]) -> list[str]:
    if isinstance(source.get("images"), list) and source["images"]:
        return [url for url in source["images"] if isinstance(url, str) and url.strip()]
    if isinstance(source.get("image_urls"), list) and source["image_urls"]:
        return [
            url for url in source["image_urls"] if isinstance(url, str) and url.strip()
        ]
    image_url = source.get("image_url")
    if isinstance(image_url, str) and image_url.strip():
        return [image_url.strip()]
    return []


def map_kie_input_to_beatapi(
    kie_job: dict[str, Any],
    *,
    kind: str = "video",
    beatapi_model: str | None = None,
) -> tuple[str, dict[str, Any]]:
    if kind not in ("image", "video"):
        raise ValueError(f"Unsupported kind {kind!r}. Use 'image' or 'video'.")

    nested_input = kie_job.get("input")
    source = nested_input if isinstance(nested_input, dict) else kie_job

    prompt = str(source.get("prompt") or "").strip()
    if not prompt:
        raise ValueError("prompt is required.")

    raw_model = kie_job.get("model")
    model = (
        beatapi_model
        or (raw_model if raw_model in KNOWN_BEATAPI_MODELS else DEFAULT_MODELS[kind])
    )

    body: dict[str, Any] = {"model": model, "prompt": prompt}

    images = _normalize_images(source)
    if images:
        body["images"] = images

    if source.get("aspect_ratio"):
        body["aspect_ratio"] = source["aspect_ratio"]
    if source.get("resolution"):
        body["resolution"] = source["resolution"]

    if kind == "video":
        duration = source.get("duration")
        if duration not in (None, "") and model != "veo-3.1":
            body["duration"] = int(duration)
        if isinstance(source.get("generate_audio"), bool) and model in (
            "seedance-2.5",
            "seedance-2",
        ):
            body["generate_audio"] = source["generate_audio"]
    else:
        output_format = source.get("output_format")
        if output_format and model != "gpt-image-2":
            body["output_format"] = output_format

    callback_url = kie_job.get("callBackUrl") or source.get("callback_url")
    if isinstance(callback_url, str) and callback_url.startswith("https://"):
        body["callback_url"] = callback_url

    endpoint = "/v1/images/tasks" if kind == "image" else "/v1/videos/tasks"
    return endpoint, body


def extract_output_url(task: dict[str, Any]) -> str | None:
    output = task.get("output") or {}
    if isinstance(output, dict):
        if output.get("url"):
            return str(output["url"])
        media = output.get("media")
        if isinstance(media, list) and media and isinstance(media[0], dict):
            url = media[0].get("url")
            if url:
                return str(url)
    return None


def is_network_or_dns_failure(error: BaseException) -> bool:
    if isinstance(error, (socket.gaierror, TimeoutError, ConnectionError)):
        return True
    if isinstance(error, urllib.error.HTTPError):
        return error.code >= 500
    if isinstance(error, urllib.error.URLError):
        return True
    status = getattr(error, "status", None)
    if isinstance(status, int) and status >= 500:
        return True
    return bool(NETWORK_ERROR_PATTERN.search(str(error)))


def run_media_task_with_fallback(
    *,
    kie_job: dict[str, Any],
    kind: str = "video",
    beatapi_model: str | None = None,
    primary_runner: Callable[[dict[str, Any]], Any] | None = None,
    beatapi_client: BeatAPIClient | None = None,
    idempotency_key: str | None = None,
    interval_seconds: float = 5,
    max_attempts: int = 120,
    on_update: Callable[[dict[str, Any], int], None] | None = None,
) -> dict[str, Any]:
    if primary_runner is not None:
        try:
            primary_result = primary_runner(kie_job)
            return {"provider": "primary", "result": primary_result}
        except Exception as error:
            if not is_network_or_dns_failure(error):
                raise

    client = beatapi_client or BeatAPIClient()
    endpoint, body = map_kie_input_to_beatapi(
        kie_job, kind=kind, beatapi_model=beatapi_model
    )
    idem_key = idempotency_key or str(uuid.uuid4())

    if kind == "image":
        created = client.create_image_task(body, idempotency_key=idem_key)
    else:
        created = client.create_video_task(body, idempotency_key=idem_key)

    completed = client.wait_for_task(
        created["id"],
        interval_seconds=interval_seconds,
        max_attempts=max_attempts,
        on_update=on_update,
    )
    if completed["status"] == "failed":
        raise BeatAPIError(
            completed.get("error_message") or "BeatAPI media generation task failed.",
            code=completed.get("error_code"),
            request_id=completed.get("request_id"),
        )

    return {
        "provider": "beatapi",
        "endpoint": endpoint,
        "task": completed,
        "output_url": extract_output_url(completed),
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Run a Kie.ai-shaped image or video job against BeatAPI."
    )
    parser.add_argument(
        "--kind",
        choices=("video", "image"),
        default=os.getenv("BEATAPI_TASK_KIND", "video"),
        help="Media task type to submit (default: video).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the mapped endpoint and JSON payload without calling the API.",
    )
    args = parser.parse_args()

    default_prompt = (
        "Editorial product photograph on a warm stone pedestal."
        if args.kind == "image"
        else "A cinematic tracking shot through a rain-lit night market."
    )

    kie_job: dict[str, Any] = {
        "model": os.getenv("KIE_MODEL") or DEFAULT_MODELS[args.kind],
        "input": {
            "prompt": os.getenv("BEATAPI_PROMPT", default_prompt),
            "image_url": os.getenv("BEATAPI_IMAGE_URL") or None,
            "aspect_ratio": os.getenv(
                "BEATAPI_ASPECT_RATIO", "1:1" if args.kind == "image" else "16:9"
            ),
            "resolution": os.getenv(
                "BEATAPI_RESOLUTION", "2K" if args.kind == "image" else "720p"
            ),
            "duration": int(os.getenv("BEATAPI_DURATION", "5"))
            if args.kind == "video"
            else None,
            "output_format": "png" if args.kind == "image" else None,
        },
    }

    endpoint, body = map_kie_input_to_beatapi(
        kie_job,
        kind=args.kind,
        beatapi_model=os.getenv("BEATAPI_MODEL") or None,
    )

    if args.dry_run:
        print(json.dumps({"endpoint": endpoint, "body": body}, indent=2))
        return

    outcome = run_media_task_with_fallback(
        kie_job=kie_job,
        kind=args.kind,
        beatapi_model=os.getenv("BEATAPI_MODEL") or None,
        on_update=lambda task, _attempt: print(f"{task['id']}: {task['status']}"),
    )
    task = outcome["task"]
    print(
        json.dumps(
            {
                "provider": outcome["provider"],
                "task_id": task["id"],
                "status": task["status"],
                "output_url": outcome["output_url"],
                "media": (task.get("output") or {}).get("media", []),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    try:
        main()
    except BeatAPIError as error:
        print(
            f"[{error.status or 'task'}] {error.code}: {error} "
            f"({error.request_id or 'no request id'})"
        )
        raise SystemExit(1) from error
