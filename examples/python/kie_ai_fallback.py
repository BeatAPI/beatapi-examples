"""Minimal dependency-free Kie.ai to BeatAPI migration and fallback example.

Maps a Kie.ai Market job payload (`model`, `prompt`, `image_url`, `aspect_ratio`,
etc.) to BeatAPI's `POST /v1/images/tasks` or `POST /v1/videos/tasks`, polls
`GET /v1/tasks/{task_id}`, and reads the hosted `output.url`.
"""

from __future__ import annotations

import argparse
import asyncio
import errno
import ipaddress
import json
import os
import re
import socket
import urllib.error
import urllib.parse
import uuid
from typing import Any, Callable

from beatapi import BeatAPIClient, BeatAPIError

DEFAULT_MODELS: dict[str, str] = {
    "image": "nano-banana-2",
    "video": "seedance-2.5",
}

# Verified against GET https://api.beatapi.io/v1/media/models (additionalProperties: false).
MODEL_SPECS: dict[str, dict[str, Any]] = {
    "nano-banana": {
        "kind": "image",
        "images_max": 3,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": (
                    "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4",
                    "9:16", "16:9", "21:9", "auto",
                ),
            },
            "resolution": {"type": "enum", "values": ("1K",)},
            "output_format": {"type": "enum", "values": ("png", "jpeg")},
        },
        "rules": {},
    },
    "nano-banana-2": {
        "kind": "image",
        "images_max": 14,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": (
                    "1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3",
                    "4:5", "5:4", "8:1", "9:16", "16:9", "21:9", "auto",
                ),
            },
            "resolution": {"type": "enum", "values": ("1K", "2K", "4K")},
            "output_format": {"type": "enum", "values": ("png", "jpeg")},
        },
        "rules": {},
    },
    "nano-banana-pro": {
        "kind": "image",
        "images_max": 14,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": (
                    "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4",
                    "9:16", "16:9", "21:9", "auto",
                ),
            },
            "resolution": {"type": "enum", "values": ("1K", "2K", "4K")},
            "output_format": {"type": "enum", "values": ("png", "jpg")},
        },
        "rules": {},
    },
    "gpt-image-2": {
        "kind": "image",
        "images_max": 16,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": (
                    "auto", "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5",
                    "16:9", "9:16", "2:1", "1:2", "3:1", "1:3", "21:9", "9:21",
                ),
            },
            "resolution": {"type": "enum", "values": ("1K", "2K", "4K")},
            "background": {"type": "enum", "values": ("auto", "opaque", "transparent")},
            "size": {"type": "pattern", "pattern": re.compile(r"^[0-9]+[xX×][0-9]+$")},
        },
        "rules": {"size_replaces_resolution_and_aspect_ratio": True},
    },
    "seedream-5-pro": {
        "kind": "image",
        "images_max": 10,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": ("auto", "1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"),
            },
            "resolution": {"type": "enum", "values": ("1K", "2K")},
            "output_format": {"type": "enum", "values": ("png", "jpeg")},
        },
        "rules": {},
    },
    "seedream-5-lite": {
        "kind": "image",
        "images_max": 6,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": ("auto", "1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"),
            },
            "resolution": {"type": "enum", "values": ("2K",)},
        },
        "rules": {},
    },
    "seedance-2": {
        "kind": "video",
        "images_max": 2,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": ("adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"),
            },
            "resolution": {"type": "enum", "values": ("480p", "720p", "1080p", "4K")},
            "duration": {"type": "integer", "min": 4, "max": 15},
            "generate_audio": {"type": "boolean"},
            "return_last_frame": {"type": "boolean"},
            "seed": {"type": "integer", "min": -1, "max": 4294967295},
            "reference_images": {"type": "https_uri_array", "max_items": 9},
            "reference_videos": {"type": "https_uri_array", "max_items": 3},
            "reference_audios": {"type": "https_uri_array", "max_items": 3},
        },
        "rules": {"images_mutually_exclusive_with_references": True},
    },
    "seedance-2.5": {
        "kind": "video",
        "images_max": 2,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": ("adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"),
            },
            "resolution": {"type": "enum", "values": ("480p", "720p", "1080p", "4K")},
            "duration": {"type": "integer", "min": 4, "max": 30},
            "generate_audio": {"type": "boolean"},
            "output_format": {"type": "enum", "values": ("mp4", "mov")},
            "return_last_frame": {"type": "boolean"},
            "seed": {"type": "integer", "min": -1, "max": 4294967295},
            "task_type": {"type": "enum", "values": ("auto", "reference", "edit", "extend")},
            "draft": {"type": "boolean"},
            "draft_task_id": {
                "type": "pattern",
                "pattern": re.compile(r"^task_[0-9A-Za-z]{32}$"),
            },
            "reference_images": {"type": "https_uri_array", "max_items": 30},
            "reference_videos": {"type": "https_uri_array", "max_items": 10},
            "reference_audios": {"type": "https_uri_array", "max_items": 10},
        },
        "rules": {"images_mutually_exclusive_with_references": True},
    },
    "veo-3.1": {
        "kind": "video",
        "images_max": 2,
        "fields": {
            "aspect_ratio": {"type": "enum", "values": ("16:9", "9:16", "auto")},
            "resolution": {"type": "enum", "values": ("720p", "1080p", "4K")},
            "quality": {"type": "enum", "values": ("quality", "fast", "lite")},
            "enable_translation": {"type": "boolean"},
            "watermark": {"type": "string"},
            "reference_images": {"type": "https_uri_array", "max_items": 3},
        },
        "rules": {"images_mutually_exclusive_with_references": True},
    },
    "kling-v3": {
        "kind": "video",
        "images_max": 2,
        "fields": {
            "aspect_ratio": {"type": "enum", "values": ("16:9", "9:16", "1:1")},
            "resolution": {"type": "enum", "values": ("std", "pro")},
            "duration": {"type": "integer", "min": 3, "max": 15},
            "sound": {"type": "boolean"},
            "multi_shots": {"type": "boolean"},
            "elements": {"type": "array", "max_items": 3},
            "multi_prompt": {"type": "array", "max_items": 5},
        },
        "rules": {},
    },
    "kling-v4": {
        "kind": "video",
        "images_max": 10,
        "fields": {
            "aspect_ratio": {"type": "enum", "values": ("16:9", "9:16", "1:1", "21:9")},
            "resolution": {"type": "enum", "values": ("720p", "1080p")},
            "duration": {"type": "integer", "min": 3, "max": 30},
            "keep_original_sound": {"type": "boolean"},
            "elements": {"type": "array", "max_items": 7},
            "reference_images": {"type": "https_uri_array", "max_items": 10},
            "reference_videos": {"type": "https_uri_array", "max_items": 5},
            "reference_audios": {"type": "https_uri_array", "max_items": 3},
        },
        "rules": {
            "images_mutually_exclusive_with_references": True,
            "forbid_aspect_ratio_with_images": True,
            "forbid_elements_with_images": True,
            "max_images_relative_to_duration": 1,
        },
    },
    "minimax-h3": {
        "kind": "video",
        "images_max": 2,
        "fields": {
            "aspect_ratio": {
                "type": "enum",
                "values": ("adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"),
            },
            "resolution": {"type": "enum", "values": ("480p", "768p", "1080p", "2K")},
            "duration": {"type": "integer", "min": 4, "max": 30},
            "reference_images": {"type": "https_uri_array", "max_items": 9},
            "reference_videos": {"type": "https_uri_array", "max_items": 3},
            "reference_audios": {"type": "https_uri_array", "max_items": 3},
        },
        "rules": {
            "images_mutually_exclusive_with_references": True,
            "max_duration_by_resolution": {"2K": 15},
        },
    },
}

KNOWN_BEATAPI_MODELS = set(MODEL_SPECS.keys())

PRE_SUBMIT_ERRNOS = {
    errno.ECONNREFUSED,
    errno.EHOSTUNREACH,
    errno.ENETUNREACH,
}

UNCERTAIN_ERRNOS = {
    errno.ETIMEDOUT,
    errno.ECONNRESET,
    errno.EPIPE,
}

PRE_SUBMIT_MESSAGE_PATTERN = re.compile(
    r"\b(ENOTFOUND|EAI_AGAIN|NXDOMAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|"
    r"nodename nor servname|Temporary failure in name resolution)\b",
    re.IGNORECASE,
)

UNCERTAIN_MESSAGE_PATTERN = re.compile(
    r"\b(ETIMEDOUT|ECONNRESET|timed out|Connection reset by peer)\b",
    re.IGNORECASE,
)

REFERENCE_FIELDS = ("reference_images", "reference_videos", "reference_audios")


class UncertainFallbackError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        cause: BaseException | None = None,
        classification: str = "uncertain_submission",
    ) -> None:
        super().__init__(message)
        self.cause = cause
        self.classification = classification


def _is_private_or_local_host(hostname: str) -> bool:
    host = hostname.strip().lower().strip("[]")
    if (
        host in ("localhost", "::1", "0.0.0.0")
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".internal")
    ):
        return True
    try:
        ip = ipaddress.ip_address(host)
        return not ip.is_global
    except ValueError:
        return False


def _validate_https_uri(
    value: Any,
    field_name: str,
    *,
    max_length: int | None = None,
    require_public_host: bool = False,
) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field_name} must be an https:// URL string.")
    trimmed = value.strip()
    if not trimmed or not trimmed.startswith("https://"):
        raise ValueError(f"{field_name} must start with 'https://'.")
    if max_length is not None and len(trimmed) > max_length:
        raise ValueError(f"{field_name} must be at most {max_length} characters.")
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme != "https" or not parsed.hostname or any(ch.isspace() for ch in trimmed):
        raise ValueError(f"{field_name} must be a valid https:// URL.")
    if require_public_host and _is_private_or_local_host(parsed.hostname):
        raise ValueError(
            f"{field_name} must be a public https:// URL (local/private hosts are not allowed)."
        )
    return trimmed


def _validate_https_uri_array(value: Any, field_name: str, max_items: int) -> list[str]:
    if not isinstance(value, list):
        raise ValueError(f"{field_name} must be a list of https:// URLs.")
    if not (1 <= len(value) <= max_items):
        raise ValueError(
            f"{field_name} must contain between 1 and {max_items} https:// URLs "
            f"(got {len(value)})."
        )
    return [
        _validate_https_uri(item, f"{field_name}[{index}]")
        for index, item in enumerate(value)
    ]


def _normalize_images(source: dict[str, Any], max_items: int) -> list[str]:
    provided = []
    if source.get("images") is not None:
        provided.append("images")
    if source.get("image_urls") is not None:
        provided.append("image_urls")
    if source.get("image_url") not in (None, ""):
        provided.append("image_url")

    if len(provided) > 1:
        raise ValueError(
            f"Provide only one image input field ({', '.join(provided)} were all set)."
        )
    if not provided:
        return []

    key = provided[0]
    if key == "image_url":
        return [_validate_https_uri(source["image_url"], "image_url")]
    return _validate_https_uri_array(source[key], key, max_items)


def _validate_field(model: str, key: str, value: Any, rule: dict[str, Any]) -> Any:
    field_type = rule["type"]
    if field_type == "enum":
        if not isinstance(value, str) or value not in rule["values"]:
            raise ValueError(
                f"Invalid {key} {value!r} for model {model!r}. "
                f"Allowed values: {', '.join(rule['values'])}."
            )
        return value
    if field_type == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(
                f"{key} for model {model!r} must be an integer (got {value!r})."
            )
        if value < rule["min"] or value > rule["max"]:
            raise ValueError(
                f"{key} for model {model!r} must be between {rule['min']} and "
                f"{rule['max']} (got {value})."
            )
        return value
    if field_type == "boolean":
        if not isinstance(value, bool):
            raise ValueError(
                f"{key} for model {model!r} must be a boolean (got {value!r})."
            )
        return value
    if field_type == "string":
        if not isinstance(value, str):
            raise ValueError(f"{key} for model {model!r} must be a string.")
        return value
    if field_type == "pattern":
        if not isinstance(value, str) or not rule["pattern"].match(value):
            raise ValueError(f"Invalid {key} {value!r} for model {model!r}.")
        return value
    if field_type == "https_uri_array":
        return _validate_https_uri_array(value, key, rule["max_items"])
    if field_type == "array":
        if not isinstance(value, list) or not (1 <= len(value) <= rule["max_items"]):
            raise ValueError(
                f"{key} for model {model!r} must be a list with 1 to "
                f"{rule['max_items']} items."
            )
        return value
    return value


def map_kie_input_to_beatapi(
    kie_job: dict[str, Any],
    *,
    kind: str = "video",
    beatapi_model: str | None = None,
    beatapi_callback_url: str | None = None,
) -> tuple[str, dict[str, Any]]:
    if kind not in ("image", "video"):
        raise ValueError(f"Unsupported kind {kind!r}. Use 'image' or 'video'.")

    nested_input = kie_job.get("input")
    has_nested_input = isinstance(nested_input, dict)
    source = nested_input if has_nested_input else kie_job

    raw_model = (
        beatapi_model
        if beatapi_model not in (None, "")
        else (
            kie_job.get("model")
            if kie_job.get("model") not in (None, "")
            else DEFAULT_MODELS[kind]
        )
    )
    if not isinstance(raw_model, str) or raw_model not in MODEL_SPECS:
        allowed = ", ".join(sorted(KNOWN_BEATAPI_MODELS))
        raise ValueError(
            f"Unknown BeatAPI model {raw_model!r}. Pass an explicit verified "
            f"beatapi_model ({allowed}), or inspect GET /v1/media/models."
        )

    spec = MODEL_SPECS[raw_model]
    if spec["kind"] != kind:
        raise ValueError(
            f"Model {raw_model!r} is a {spec['kind']} model and cannot be submitted "
            f"with kind={kind!r}."
        )

    raw_prompt = source.get("prompt")
    prompt = raw_prompt.strip() if isinstance(raw_prompt, str) else ""
    if not prompt:
        raise ValueError("prompt is required.")
    if len(prompt) > 5000:
        raise ValueError("prompt must be at most 5000 characters.")

    body: dict[str, Any] = {"model": raw_model, "prompt": prompt}

    images = _normalize_images(source, spec["images_max"])
    if images:
        body["images"] = images

    if source.get("callback_url") not in (None, ""):
        raise ValueError(
            "Do not pass callback_url inside kie_job; register an endpoint via "
            "POST /v1/webhooks and pass beatapi_callback_url explicitly, or omit it "
            "to use polling."
        )

    ignored_keys = (
        {"prompt", "images", "image_urls", "image_url", "callback_url"}
        if has_nested_input
        else {
            "model", "input", "callBackUrl", "prompt",
            "images", "image_urls", "image_url", "callback_url",
        }
    )

    for key, value in source.items():
        if value is None or key in ignored_keys:
            continue
        field_rule = spec["fields"].get(key)
        if field_rule is None:
            raise ValueError(f"Field {key!r} is not supported by model {raw_model!r}.")
        body[key] = _validate_field(raw_model, key, value, field_rule)

    # Cross-field x-beatapi-rules validation
    rules = spec["rules"]
    if (
        rules.get("size_replaces_resolution_and_aspect_ratio")
        and "size" in body
        and ("resolution" in body or "aspect_ratio" in body)
    ):
        raise ValueError(
            f"Model {raw_model!r} cannot combine 'size' with 'resolution' or 'aspect_ratio'."
        )

    if (
        rules.get("images_mutually_exclusive_with_references")
        and "images" in body
        and any(field in body for field in REFERENCE_FIELDS)
    ):
        raise ValueError(
            f"Model {raw_model!r} cannot combine 'images' with "
            "reference_images/reference_videos/reference_audios."
        )

    if (
        rules.get("forbid_aspect_ratio_with_images")
        and "images" in body
        and "aspect_ratio" in body
    ):
        raise ValueError(
            f"Model {raw_model!r} does not allow 'aspect_ratio' when 'images' is "
            "provided (the output inherits the first frame's aspect ratio)."
        )

    if (
        rules.get("forbid_elements_with_images")
        and "images" in body
        and "elements" in body
    ):
        raise ValueError(
            f"Model {raw_model!r} does not allow 'elements' when 'images' is provided."
        )

    max_rel = rules.get("max_images_relative_to_duration")
    if (
        max_rel is not None
        and "images" in body
        and "duration" in body
        and len(body["images"]) > body["duration"] + max_rel
    ):
        raise ValueError(
            f"Model {raw_model!r} allows at most duration + {max_rel} images "
            f"(got {len(body['images'])} images for duration={body['duration']})."
        )

    max_by_res = rules.get("max_duration_by_resolution") or {}
    if "resolution" in body and "duration" in body:
        res_limit = max_by_res.get(body["resolution"])
        if res_limit is not None and body["duration"] > res_limit:
            raise ValueError(
                f"Model {raw_model!r} at resolution {body['resolution']!r} supports "
                f"duration up to {res_limit}s (got {body['duration']}s)."
            )

    # Never auto-copy kie_job['callBackUrl']; only attach an explicitly passed BeatAPI callback URL.
    if beatapi_callback_url not in (None, ""):
        body["callback_url"] = _validate_https_uri(
            beatapi_callback_url,
            "beatapi_callback_url",
            max_length=2048,
            require_public_host=True,
        )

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


def _get_http_status(error: BaseException) -> int | None:
    if isinstance(error, urllib.error.HTTPError):
        return int(error.code)
    for attr in ("status", "status_code"):
        val = getattr(error, attr, None)
        if isinstance(val, int) and not isinstance(val, bool) and val >= 100:
            return val
    return None


def _is_pre_submit_os_error(error: BaseException) -> bool:
    if isinstance(error, (socket.gaierror, ConnectionRefusedError)):
        return True
    err_no = getattr(error, "errno", None)
    return err_no in PRE_SUBMIT_ERRNOS


def _is_uncertain_os_error(error: BaseException) -> bool:
    if isinstance(
        error,
        (TimeoutError, socket.timeout, ConnectionResetError, BrokenPipeError, ConnectionAbortedError),
    ):
        return True
    err_no = getattr(error, "errno", None)
    return err_no in UNCERTAIN_ERRNOS


def classify_primary_failure(error: BaseException) -> str:
    """Classify a primary-provider error to prevent duplicate paid submissions."""
    task_id = getattr(error, "task_id", None) or getattr(error, "taskId", None)
    if isinstance(task_id, str) and task_id.strip():
        return "accepted_upstream"

    if (
        isinstance(error, (KeyboardInterrupt, asyncio.CancelledError))
        or getattr(error, "aborted", False) is True
        or error.__class__.__name__ == "AbortError"
    ):
        return "non_retryable"

    # Always inspect HTTP status before matching message text.
    status = _get_http_status(error)
    if status is not None:
        if 500 <= status < 600:
            return "uncertain_submission"
        return "non_retryable"

    if _is_pre_submit_os_error(error):
        return "pre_submit_network"

    if isinstance(error, urllib.error.URLError):
        reason = error.reason
        if isinstance(reason, BaseException):
            if _is_pre_submit_os_error(reason):
                return "pre_submit_network"
            if _is_uncertain_os_error(reason):
                return "uncertain_submission"
        if PRE_SUBMIT_MESSAGE_PATTERN.search(str(reason)):
            return "pre_submit_network"
        return "uncertain_submission"

    if _is_uncertain_os_error(error):
        return "uncertain_submission"

    message = str(error)
    if PRE_SUBMIT_MESSAGE_PATTERN.search(message):
        return "pre_submit_network"
    if UNCERTAIN_MESSAGE_PATTERN.search(message):
        return "uncertain_submission"

    return "non_retryable"


def is_pre_submit_network_failure(error: BaseException) -> bool:
    return classify_primary_failure(error) == "pre_submit_network"


def is_network_or_dns_failure(error: BaseException) -> bool:
    return is_pre_submit_network_failure(error)


def run_media_task_with_fallback(
    *,
    kie_job: dict[str, Any],
    kind: str = "video",
    beatapi_model: str | None = None,
    beatapi_callback_url: str | None = None,
    primary_runner: Callable[[dict[str, Any]], Any] | None = None,
    beatapi_client: BeatAPIClient | None = None,
    idempotency_key: str | None = None,
    allow_uncertain_fallback: bool = False,
    interval_seconds: float = 5,
    max_attempts: int = 120,
    timeout_seconds: float | None = None,
    on_update: Callable[[dict[str, Any], int], None] | None = None,
) -> dict[str, Any]:
    if primary_runner is not None:
        try:
            primary_result = primary_runner(kie_job)
            return {"provider": "primary", "result": primary_result}
        except Exception as error:
            classification = classify_primary_failure(error)
            if classification == "pre_submit_network":
                pass
            elif classification == "uncertain_submission":
                if not allow_uncertain_fallback:
                    raise UncertainFallbackError(
                        "Primary provider failed with an uncertain outcome (5xx/timeout/reset). "
                        "Reconcile with the primary provider before retrying, or pass "
                        "allow_uncertain_fallback=True to accept duplicate-billing risk.",
                        cause=error,
                        classification=classification,
                    ) from error
            else:
                raise

    client = beatapi_client or BeatAPIClient()
    endpoint, body = map_kie_input_to_beatapi(
        kie_job,
        kind=kind,
        beatapi_model=beatapi_model,
        beatapi_callback_url=beatapi_callback_url,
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
        timeout_seconds=timeout_seconds,
        on_update=on_update,
    )
    if completed["status"] == "failed":
        raise BeatAPIError(
            completed.get("error_message") or "BeatAPI media generation task failed.",
            code=completed.get("error_code"),
            request_id=completed.get("request_id"),
            details={"task_id": completed.get("id")},
        )

    output_url = extract_output_url(completed)
    if not output_url:
        raise BeatAPIError(
            f"BeatAPI task {completed.get('id')} succeeded without an output URL.",
            code="missing_output_url",
            request_id=completed.get("request_id"),
            details={"task_id": completed.get("id")},
        )

    return {
        "provider": "beatapi",
        "endpoint": endpoint,
        "task": completed,
        "output_url": output_url,
    }


def _parse_int_env(name: str, raw: str | None) -> int | None:
    if raw is None or raw == "":
        return None
    stripped = raw.strip()
    if not re.match(r"^-?\d+$", stripped):
        raise ValueError(f"{name} must be an integer (got {raw!r}).")
    return int(stripped)


def _parse_bool_env(name: str, raw: str | None) -> bool | None:
    if raw is None or raw == "":
        return None
    lowered = raw.strip().lower()
    if lowered == "true":
        return True
    if lowered == "false":
        return False
    raise ValueError(f"{name} must be 'true' or 'false' (got {raw!r}).")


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
        "--model",
        default=os.getenv("BEATAPI_MODEL") or None,
        help="Explicit verified BeatAPI model ID.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the mapped endpoint and JSON payload without calling the API.",
    )
    parser.add_argument(
        "--allow-uncertain-fallback",
        action="store_true",
        help="Allow fallback on uncertain 5xx/timeout primary errors (accepts duplicate-billing risk).",
    )
    args = parser.parse_args()

    default_prompt = (
        "Editorial product photograph on a warm stone pedestal."
        if args.kind == "image"
        else "A cinematic tracking shot through a rain-lit night market."
    )

    # Send only required model + prompt by default so every whitelisted model uses
    # its own valid server defaults instead of hardcoded 720p/2K/output_format values.
    input_data: dict[str, Any] = {
        "prompt": os.getenv("BEATAPI_PROMPT", default_prompt),
    }
    if os.getenv("BEATAPI_IMAGE_URL"):
        input_data["image_url"] = os.getenv("BEATAPI_IMAGE_URL")
    if os.getenv("BEATAPI_ASPECT_RATIO"):
        input_data["aspect_ratio"] = os.getenv("BEATAPI_ASPECT_RATIO")
    if os.getenv("BEATAPI_RESOLUTION"):
        input_data["resolution"] = os.getenv("BEATAPI_RESOLUTION")
    duration = _parse_int_env("BEATAPI_DURATION", os.getenv("BEATAPI_DURATION"))
    if duration is not None:
        input_data["duration"] = duration
    if os.getenv("BEATAPI_OUTPUT_FORMAT"):
        input_data["output_format"] = os.getenv("BEATAPI_OUTPUT_FORMAT")
    generate_audio = _parse_bool_env(
        "BEATAPI_GENERATE_AUDIO", os.getenv("BEATAPI_GENERATE_AUDIO")
    )
    if generate_audio is not None:
        input_data["generate_audio"] = generate_audio
    if os.getenv("BEATAPI_QUALITY"):
        input_data["quality"] = os.getenv("BEATAPI_QUALITY")
    sound = _parse_bool_env("BEATAPI_SOUND", os.getenv("BEATAPI_SOUND"))
    if sound is not None:
        input_data["sound"] = sound
    if os.getenv("BEATAPI_BACKGROUND"):
        input_data["background"] = os.getenv("BEATAPI_BACKGROUND")

    kie_job: dict[str, Any] = {
        "model": os.getenv("KIE_MODEL") or None,
        "input": input_data,
    }
    beatapi_callback_url = os.getenv("BEATAPI_CALLBACK_URL") or None

    endpoint, body = map_kie_input_to_beatapi(
        kie_job,
        kind=args.kind,
        beatapi_model=args.model,
        beatapi_callback_url=beatapi_callback_url,
    )

    if args.dry_run:
        print(json.dumps({"endpoint": endpoint, "body": body}, indent=2))
        return

    outcome = run_media_task_with_fallback(
        kie_job=kie_job,
        kind=args.kind,
        beatapi_model=args.model,
        beatapi_callback_url=beatapi_callback_url,
        allow_uncertain_fallback=args.allow_uncertain_fallback,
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
            f"[{error.status or 'task'}] {error.code or 'error'}: {error} "
            f"({error.request_id or 'no request id'})"
        )
        raise SystemExit(1) from error
