"""Small dependency-free BeatAPI reference client.

This module is example code, not an officially versioned SDK.
"""

from __future__ import annotations

import json
import os
import random as random_module
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable


TERMINAL_STATUSES = {"succeeded", "failed"}


def _truncate_body(text: str, max_length: int = 500) -> str:
    trimmed = text.strip()
    if len(trimmed) <= max_length:
        return trimmed
    return f"{trimmed[:max_length]}..."


class BeatAPIError(Exception):
    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str | None = None,
        request_id: str | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id
        self.details = details


class BeatAPIClient:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        transport: Callable[..., Any] = urllib.request.urlopen,
        sleep: Callable[[float], None] = time.sleep,
        random: Callable[[], float] = random_module.random,
        monotonic: Callable[[], float] = time.monotonic,
        default_timeout_seconds: float = 95.0,
    ) -> None:
        self.api_key = api_key if api_key is not None else os.getenv("BEATAPI_API_KEY")
        if not self.api_key:
            raise ValueError(
                "BEATAPI_API_KEY is required. Create a key in the BeatAPI dashboard."
            )

        self.base_url = (
            base_url or os.getenv("BEATAPI_BASE_URL") or "https://api.beatapi.io"
        ).rstrip("/")
        self.transport = transport
        self.sleep = sleep
        self.random = random
        self.monotonic = monotonic
        self.default_timeout_seconds = default_timeout_seconds

    def request(
        self,
        path: str,
        *,
        method: str = "GET",
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        raw: bool = False,
        timeout_seconds: float | None = None,
    ) -> Any:
        effective_timeout = (
            self.default_timeout_seconds
            if timeout_seconds is None
            else max(0.001, float(timeout_seconds))
        )
        data = json.dumps(body).encode() if body is not None else None
        request_headers = {
            "Accept": "application/json",
            "User-Agent": "BeatAPI-Examples/2026-10-02",
            "Authorization": f"Bearer {self.api_key}",
            **(headers or {}),
        }
        if data is not None:
            request_headers["Content-Type"] = "application/json"

        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers=request_headers,
            method=method,
        )
        request.timeout = effective_timeout  # type: ignore[attr-defined]

        raw_text = ""
        try:
            if self.transport is urllib.request.urlopen:
                class NoRedirect(urllib.request.HTTPRedirectHandler):
                    def redirect_request(self, req, fp, code, msg, headers, newurl):
                        return None

                response = urllib.request.build_opener(NoRedirect()).open(
                    request, timeout=effective_timeout
                )
            else:
                response = self.transport(request)
            with response:
                status = response.status
                raw_text = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as error:
            status = error.code
            try:
                raw_text = error.read().decode("utf-8", errors="replace")
            finally:
                error.close()

        payload: Any = None
        parsed_json = False
        if raw_text.strip():
            try:
                payload = json.loads(raw_text)
                parsed_json = True
            except json.JSONDecodeError:
                payload = None

        if status < 200 or status >= 300:
            public_error = (
                payload.get("error")
                if parsed_json and isinstance(payload, dict) and isinstance(payload.get("error"), dict)
                else {}
            )
            snippet = _truncate_body(raw_text)
            default_message = (
                f"BeatAPI request failed with HTTP {status}: {snippet}"
                if snippet
                else f"BeatAPI request failed with HTTP {status}."
            )
            details = (
                public_error.get("details")
                if "details" in public_error
                else ({"raw_body": snippet} if not parsed_json and snippet else None)
            )
            raise BeatAPIError(
                public_error.get("message", default_message),
                status=status,
                code=public_error.get("code"),
                request_id=public_error.get("request_id"),
                details=details,
            )

        if not parsed_json or not isinstance(payload, dict):
            raise BeatAPIError(
                f"BeatAPI returned a non-JSON HTTP {status} response.",
                status=status,
                code="invalid_response",
                details={"raw_body": _truncate_body(raw_text)} if raw_text else None,
            )

        if raw:
            return payload

        if "data" not in payload:
            raise BeatAPIError(
                f"BeatAPI HTTP {status} response is missing the required 'data' envelope.",
                status=status,
                code="invalid_response",
            )

        return payload["data"]

    def run_capability(self, request: dict[str, Any]) -> dict[str, Any]:
        return self.request("/v1/capabilities/run", method="POST", body=request, raw=True)

    def web_call(self, action: str, input_data: dict[str, Any]) -> dict[str, Any]:
        if action not in ("search", "read", "map", "research"):
            raise ValueError("Unknown Web action.")
        return self.request(f"/v1/web/{action}", method="POST", body=input_data, raw=True)

    def create_image_task(
        self,
        input_data: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        headers = {"Idempotency-Key": idempotency_key} if idempotency_key else None
        data = self.request(
            "/v1/images/tasks",
            method="POST",
            body=input_data,
            headers=headers,
            timeout_seconds=timeout_seconds,
        )
        if not isinstance(data, dict) or not isinstance(data.get("id"), str) or not data["id"].strip():
            raise BeatAPIError(
                "BeatAPI create_image_task response is missing a non-empty 'data.id'.",
                code="invalid_response",
            )
        return data

    def create_video_task(
        self,
        input_data: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        headers = {"Idempotency-Key": idempotency_key} if idempotency_key else None
        data = self.request(
            "/v1/videos/tasks",
            method="POST",
            body=input_data,
            headers=headers,
            timeout_seconds=timeout_seconds,
        )
        if not isinstance(data, dict) or not isinstance(data.get("id"), str) or not data["id"].strip():
            raise BeatAPIError(
                "BeatAPI create_video_task response is missing a non-empty 'data.id'.",
                code="invalid_response",
            )
        return data

    def create_music_video_task(self, input_data: dict[str, Any]) -> dict[str, Any]:
        return self.request(
            "/v1/music-video/tasks",
            method="POST",
            body=input_data,
        )

    def create_ecommerce_video_task(
        self, input_data: dict[str, Any]
    ) -> dict[str, Any]:
        return self.request(
            "/v1/ecommerce-video/tasks",
            method="POST",
            body=input_data,
        )

    def create_realtime_session(
        self,
        input_data: dict[str, Any],
        *,
        idempotency_key: str,
    ) -> dict[str, Any]:
        if not idempotency_key:
            raise ValueError("idempotency_key is required")
        return self.request(
            "/v1/realtime/sessions",
            method="POST",
            body=input_data,
            headers={"Idempotency-Key": idempotency_key},
        )

    def get_realtime_session(self, session_id: str) -> dict[str, Any]:
        encoded = urllib.parse.quote(session_id, safe="")
        return self.request(f"/v1/realtime/sessions/{encoded}")

    def close_realtime_session(self, session_id: str) -> dict[str, Any]:
        encoded = urllib.parse.quote(session_id, safe="")
        return self.request(
            f"/v1/realtime/sessions/{encoded}",
            method="DELETE",
        )

    def get_task(
        self,
        task_id: str,
        *,
        timeout_seconds: float | None = None,
    ) -> dict[str, Any]:
        return self.request(
            f"/v1/tasks/{urllib.parse.quote(task_id, safe='')}",
            timeout_seconds=timeout_seconds,
        )

    def get_usage(self) -> dict[str, Any]:
        return self.request("/v1/usage")

    def wait_for_task(
        self,
        task_id: str,
        *,
        interval_seconds: float = 5,
        max_attempts: int = 120,
        timeout_seconds: float | None = None,
        request_timeout_seconds: float | None = None,
        on_update: Callable[[dict[str, Any], int], None] | None = None,
    ) -> dict[str, Any]:
        if timeout_seconds is not None and (
            isinstance(timeout_seconds, bool) or timeout_seconds <= 0
        ):
            raise ValueError("timeout_seconds must be a positive number.")

        deadline = (
            self.monotonic() + timeout_seconds if timeout_seconds is not None else None
        )
        last_status = "unknown"

        for attempt in range(1, max_attempts + 1):
            effective_request_timeout = (
                request_timeout_seconds
                if request_timeout_seconds is not None
                else self.default_timeout_seconds
            )
            if deadline is not None:
                remaining = deadline - self.monotonic()
                if remaining <= 0:
                    raise TimeoutError(
                        f"Task {task_id} did not finish within {timeout_seconds}s "
                        f"(last status: {last_status})."
                    )
                effective_request_timeout = min(effective_request_timeout, remaining)

            task = self.get_task(task_id, timeout_seconds=effective_request_timeout)
            if not isinstance(task, dict) or not isinstance(task.get("status"), str):
                raise BeatAPIError(
                    f"BeatAPI get_task response for {task_id} is missing a valid 'status' field.",
                    code="invalid_response",
                )

            last_status = task["status"]
            if on_update:
                on_update(task, attempt)

            if task["status"] in TERMINAL_STATUSES:
                return task

            if attempt < max_attempts:
                poll_after = task.get("poll_after_seconds")
                if (
                    isinstance(poll_after, (int, float))
                    and not isinstance(poll_after, bool)
                    and poll_after > 0
                ):
                    base_delay = float(poll_after)
                else:
                    base_delay = float(interval_seconds)

                jitter = base_delay * 0.2 * self.random()
                delay = base_delay + jitter
                if deadline is not None:
                    remaining = deadline - self.monotonic()
                    if remaining <= 0:
                        raise TimeoutError(
                            f"Task {task_id} did not finish within {timeout_seconds}s "
                            f"(last status: {last_status})."
                        )
                    delay = min(delay, remaining)
                self.sleep(delay)

        raise TimeoutError(
            f"Task {task_id} did not finish after {max_attempts} attempts "
            f"(last status: {last_status})."
        )
