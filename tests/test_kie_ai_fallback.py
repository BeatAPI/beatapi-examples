import io
import json
import os
import socket
import subprocess
import sys
import unittest
import urllib.error

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples", "python"))

from beatapi import BeatAPIClient, BeatAPIError
from kie_ai_fallback import (
    MODEL_SPECS,
    UncertainFallbackError,
    classify_primary_failure,
    extract_output_url,
    is_network_or_dns_failure,
    is_pre_submit_network_failure,
    map_kie_input_to_beatapi,
    run_media_task_with_fallback,
)


class Response:
    def __init__(self, status, body):
        self.status = status
        if isinstance(body, (bytes, bytearray)):
            self._body = bytes(body)
        elif isinstance(body, str):
            self._body = body.encode()
        else:
            self._body = json.dumps(body).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class CustomStatusError(RuntimeError):
    def __init__(self, message, *, status=None, task_id=None, aborted=False):
        super().__init__(message)
        self.status = status
        self.task_id = task_id
        self.aborted = aborted


class AbortError(RuntimeError):
    pass


class KieAiFallbackTests(unittest.TestCase):
    def test_all_12_whitelisted_models_map_cleanly_via_function_and_cli_dry_run(self):
        self.assertEqual(len(MODEL_SPECS), 12)
        script_path = os.path.join(
            os.path.dirname(__file__), "..", "examples", "python", "kie_ai_fallback.py"
        )
        for model, spec in MODEL_SPECS.items():
            endpoint, body = map_kie_input_to_beatapi(
                {"model": model, "input": {"prompt": f"Test prompt for {model}."}},
                kind=spec["kind"],
            )
            expected_ep = (
                "/v1/images/tasks" if spec["kind"] == "image" else "/v1/videos/tasks"
            )
            self.assertEqual(endpoint, expected_ep)
            self.assertEqual(sorted(body.keys()), ["model", "prompt"])

            result = subprocess.run(
                [
                    sys.executable,
                    script_path,
                    "--dry-run",
                    "--kind",
                    spec["kind"],
                    "--model",
                    model,
                ],
                capture_output=True,
                text=True,
                check=True,
                env={"PATH": os.environ.get("PATH", "")},
            )
            cli_payload = json.loads(result.stdout)
            self.assertEqual(cli_payload["endpoint"], expected_ep)
            self.assertEqual(cli_payload["body"]["model"], model)
            self.assertEqual(sorted(cli_payload["body"].keys()), ["model", "prompt"])

    def test_preserves_model_specific_fields_and_explicit_callback(self):
        endpoint, body = map_kie_input_to_beatapi(
            {
                "model": "seedance-2.5",
                "callBackUrl": "https://kie-legacy.example.com/hook",
                "input": {
                    "prompt": "A cinematic tracking shot through a rain-lit night market.",
                    "image_url": "https://cdn.beatapi.io/samples/smart-bottle.png",
                    "aspect_ratio": "16:9",
                    "resolution": "4K",
                    "duration": 5,
                    "generate_audio": True,
                },
            },
            kind="video",
            beatapi_callback_url="https://webhooks.example.com/beatapi",
        )
        self.assertEqual(endpoint, "/v1/videos/tasks")
        self.assertEqual(body["resolution"], "4K")
        self.assertIs(body["generate_audio"], True)
        self.assertEqual(body["callback_url"], "https://webhooks.example.com/beatapi")

        _, veo_body = map_kie_input_to_beatapi(
            {"model": "veo-3.1", "input": {"prompt": "Sunrise.", "quality": "quality"}},
            kind="video",
        )
        self.assertEqual(veo_body["quality"], "quality")

        _, kling_body = map_kie_input_to_beatapi(
            {
                "model": "kling-v3",
                "input": {"prompt": "Neon.", "resolution": "pro", "sound": True},
            },
            kind="video",
        )
        self.assertIs(kling_body["sound"], True)
        self.assertEqual(kling_body["resolution"], "pro")

        _, gpt_body = map_kie_input_to_beatapi(
            {
                "model": "gpt-image-2",
                "input": {"prompt": "Icon.", "background": "transparent"},
            },
            kind="image",
        )
        self.assertEqual(gpt_body["background"], "transparent")

        _, h3_body = map_kie_input_to_beatapi(
            {
                "model": "minimax-h3",
                "input": {"prompt": "Desert.", "resolution": "2K", "duration": 15},
            },
            kind="video",
        )
        self.assertEqual(h3_body["duration"], 15)

    def test_rejects_unknown_models_cross_kind_invalid_fields_and_rules(self):
        with self.assertRaisesRegex(ValueError, "Unknown BeatAPI model"):
            map_kie_input_to_beatapi(
                {"model": "made-up", "input": {"prompt": "test"}}, kind="video"
            )

        with self.assertRaisesRegex(ValueError, "cannot be submitted with kind='video'"):
            map_kie_input_to_beatapi(
                {"model": "nano-banana-2", "input": {"prompt": "test"}}, kind="video"
            )

        with self.assertRaisesRegex(ValueError, "cannot be submitted with kind='image'"):
            map_kie_input_to_beatapi(
                {"model": "seedance-2.5", "input": {"prompt": "test"}}, kind="image"
            )

        with self.assertRaisesRegex(ValueError, "not supported by model 'veo-3.1'"):
            map_kie_input_to_beatapi(
                {"model": "veo-3.1", "input": {"prompt": "test", "duration": 5}},
                kind="video",
            )

        with self.assertRaisesRegex(ValueError, "not supported by model 'seedream-5-lite'"):
            map_kie_input_to_beatapi(
                {
                    "model": "seedream-5-lite",
                    "input": {"prompt": "test", "output_format": "png"},
                },
                kind="image",
            )

        with self.assertRaisesRegex(ValueError, "Invalid resolution '720p'"):
            map_kie_input_to_beatapi(
                {"model": "kling-v3", "input": {"prompt": "test", "resolution": "720p"}},
                kind="video",
            )

        for bad_duration in (True, False, 4.5, "", "5", 0, 31):
            with self.assertRaisesRegex(ValueError, "duration"):
                map_kie_input_to_beatapi(
                    {
                        "model": "seedance-2.5",
                        "input": {"prompt": "test", "duration": bad_duration},
                    },
                    kind="video",
                )

        with self.assertRaisesRegex(ValueError, "supports duration up to 15s"):
            map_kie_input_to_beatapi(
                {
                    "model": "minimax-h3",
                    "input": {"prompt": "test", "resolution": "2K", "duration": 16},
                },
                kind="video",
            )

        with self.assertRaisesRegex(
            ValueError, "does not allow 'aspect_ratio' when 'images' is provided"
        ):
            map_kie_input_to_beatapi(
                {
                    "model": "kling-v4",
                    "input": {
                        "prompt": "test",
                        "image_url": "https://cdn.beatapi.io/samples/smart-bottle.png",
                        "aspect_ratio": "16:9",
                    },
                },
                kind="video",
            )

        with self.assertRaisesRegex(ValueError, "https://"):
            map_kie_input_to_beatapi(
                {
                    "model": "seedance-2.5",
                    "input": {"prompt": "test", "image_url": "http://example.com/a.png"},
                },
                kind="video",
            )

        # Kie callBackUrl is never copied automatically
        _, no_cb = map_kie_input_to_beatapi(
            {
                "model": "seedance-2.5",
                "callBackUrl": "https://kie-only.example.com/hook",
                "input": {"prompt": "test"},
            },
            kind="video",
        )
        self.assertNotIn("callback_url", no_cb)

        with self.assertRaisesRegex(ValueError, "Do not pass callback_url inside kie_job"):
            map_kie_input_to_beatapi(
                {
                    "model": "seedance-2.5",
                    "input": {
                        "prompt": "test",
                        "callback_url": "https://unverified.example.com/hook",
                    },
                },
                kind="video",
            )

        for bad_cb in (
            "http://example.com/hook",
            "https://localhost/hook",
            "https://127.0.0.1/hook",
            "https://example.com/" + ("a" * 2040),
        ):
            with self.assertRaisesRegex(ValueError, "beatapi_callback_url"):
                map_kie_input_to_beatapi(
                    {"model": "seedance-2.5", "input": {"prompt": "test"}},
                    kind="video",
                    beatapi_callback_url=bad_cb,
                )

    def test_falls_back_on_dns_gaierror_and_connection_refused(self):
        requests = []
        statuses = iter(["queued", "succeeded"])

        def transport(request):
            requests.append(
                (request.method, request.full_url, request.get_header("Idempotency-key"))
            )
            if request.method == "POST":
                return Response(201, {"data": {"id": "task_py_1", "status": "queued"}})
            status = next(statuses)
            return Response(
                200,
                {
                    "data": {
                        "id": "task_py_1",
                        "status": status,
                        "output": {
                            "url": "https://media.example.com/outputs/task_py_1.mp4",
                            "media": [
                                {
                                    "type": "video",
                                    "url": "https://media.example.com/outputs/task_py_1.mp4",
                                    "mime_type": "video/mp4",
                                }
                            ],
                        }
                        if status == "succeeded"
                        else None,
                    }
                },
            )

        client = BeatAPIClient(
            api_key="sk_test",
            transport=transport,
            sleep=lambda _s: None,
            random=lambda: 0,
        )

        dns_error = socket.gaierror(8, "nodename nor servname provided, or not known")
        self.assertEqual(classify_primary_failure(dns_error), "pre_submit_network")
        self.assertTrue(is_pre_submit_network_failure(dns_error))
        self.assertTrue(is_network_or_dns_failure(dns_error))
        self.assertEqual(
            classify_primary_failure(ConnectionRefusedError("refused")),
            "pre_submit_network",
        )

        outcome = run_media_task_with_fallback(
            kie_job={
                "model": "seedance-2.5",
                "input": {"prompt": "Rain-lit night market.", "duration": 5},
            },
            kind="video",
            submit_primary=lambda _job: (_ for _ in ()).throw(dns_error),
            poll_primary=lambda _tid: (_ for _ in ()).throw(
                AssertionError("poll_primary must not run after submit_primary fails")
            ),
            beatapi_client=client,
            idempotency_key="py-idem-1",
            interval_seconds=0.01,
            max_attempts=5,
        )

        self.assertEqual(outcome["provider"], "beatapi")
        self.assertEqual(
            outcome["output_url"],
            "https://media.example.com/outputs/task_py_1.mp4",
        )
        self.assertEqual(
            requests[0],
            ("POST", "https://api.beatapi.io/v1/videos/tasks", "py-idem-1"),
        )
        self.assertEqual(
            requests[1][1],
            "https://api.beatapi.io/v1/tasks/task_py_1",
        )

    def test_r1_legacy_primary_runner_requires_explicit_pre_submit_phase_for_dns_failover(self):
        creates = {"count": 0}

        def transport(request):
            if request.method == "POST":
                creates["count"] += 1
                return Response(201, {"data": {"id": "task_legacy_py", "status": "queued"}})
            return Response(
                200,
                {
                    "data": {
                        "id": "task_legacy_py",
                        "status": "succeeded",
                        "output": {"url": "https://media.example.com/legacy_py.mp4"},
                    }
                },
            )

        client = BeatAPIClient(
            api_key="sk_test",
            transport=transport,
            sleep=lambda _s: None,
            random=lambda: 0.0,
        )

        # 1) Legacy primary_runner accepts then hits unphased raw gaierror -> 0 BeatAPI creates
        primary_accepted = {"count": 0}

        def legacy_accept_then_dns(_job):
            primary_accepted["count"] += 1
            raise socket.gaierror(8, "nodename nor servname provided, or not known")

        with self.assertRaises(UncertainFallbackError):
            run_media_task_with_fallback(
                kie_job={"model": "seedance-2.5", "input": {"prompt": "Night market."}},
                primary_runner=legacy_accept_then_dns,
                beatapi_client=client,
            )
        self.assertEqual(primary_accepted["count"], 1)
        self.assertEqual(creates["count"], 0)

        # 2) Legacy primary_runner explicitly marks phase='pre_submit' + real gaierror -> 1 BeatAPI create
        pre_submit_dns = socket.gaierror(8, "nodename nor servname provided, or not known")
        setattr(pre_submit_dns, "phase", "pre_submit")
        outcome = run_media_task_with_fallback(
            kie_job={"model": "seedance-2.5", "input": {"prompt": "Night market."}},
            primary_runner=lambda _job: (_ for _ in ()).throw(pre_submit_dns),
            beatapi_client=client,
            interval_seconds=0.01,
            max_attempts=3,
        )
        self.assertEqual(outcome["provider"], "beatapi")
        self.assertEqual(outcome["output_url"], "https://media.example.com/legacy_py.mp4")
        self.assertEqual(creates["count"], 1)

    def test_blocks_4xx_abort_accepted_task_and_default_uncertain_fallback(self):
        calls = {"count": 0}

        def transport(request):
            calls["count"] += 1
            if request.method == "POST":
                return Response(201, {"data": {"id": "task_optin", "status": "queued"}})
            return Response(
                200,
                {
                    "data": {
                        "id": "task_optin",
                        "status": "succeeded",
                        "output": {"url": "https://media.example.com/optin.mp4"},
                    }
                },
            )

        client = BeatAPIClient(
            api_key="sk_test",
            transport=transport,
            sleep=lambda _s: None,
            random=lambda: 0,
        )

        tricky_400 = CustomStatusError("network error: bad prompt", status=400)
        rate_429 = CustomStatusError("rate limited", status=429)
        aborted = AbortError("cancelled")
        accepted = CustomStatusError("poll error", task_id="kie_accepted_1")

        self.assertEqual(classify_primary_failure(tricky_400), "non_retryable")
        self.assertFalse(is_network_or_dns_failure(tricky_400))
        self.assertEqual(classify_primary_failure(rate_429), "non_retryable")
        self.assertEqual(classify_primary_failure(aborted), "non_retryable")
        self.assertEqual(classify_primary_failure(accepted), "accepted_upstream")

        for err in (tricky_400, rate_429, aborted, accepted):
            with self.assertRaises(type(err)):
                run_media_task_with_fallback(
                    kie_job={"model": "seedance-2.5", "input": {"prompt": "test"}},
                    primary_runner=lambda _j, e=err: (_ for _ in ()).throw(e),
                    beatapi_client=client,
                    allow_uncertain_fallback=True,
                )

        # Uncertain outcomes (5xx, timeout, connection reset, generic URLError) blocked by default
        uncertain_errors = [
            CustomStatusError("Bad Gateway", status=502),
            TimeoutError("timed out"),
            ConnectionResetError("reset by peer"),
            urllib.error.URLError("unexpected EOF"),
        ]
        for err in uncertain_errors:
            self.assertEqual(classify_primary_failure(err), "uncertain_submission")
            with self.assertRaises(UncertainFallbackError):
                run_media_task_with_fallback(
                    kie_job={"model": "seedance-2.5", "input": {"prompt": "test"}},
                    primary_runner=lambda _j, e=err: (_ for _ in ()).throw(e),
                    beatapi_client=client,
                )
        self.assertEqual(calls["count"], 0)

        # Explicit opt-in succeeds on 502
        outcome = run_media_task_with_fallback(
            kie_job={"model": "seedance-2.5", "input": {"prompt": "test"}},
            primary_runner=lambda _j: (_ for _ in ()).throw(uncertain_errors[0]),
            beatapi_client=client,
            allow_uncertain_fallback=True,
            interval_seconds=0.01,
            max_attempts=3,
        )
        self.assertEqual(outcome["provider"], "beatapi")
        self.assertEqual(outcome["output_url"], "https://media.example.com/optin.mp4")

    def test_python_client_handles_non_json_http_errors_and_deadlines(self):
        def html_502_transport(request):
            raise urllib.error.HTTPError(
                request.full_url,
                502,
                "Bad Gateway",
                hdrs={},
                fp=io.BytesIO(b"<html>502 Bad Gateway</html>"),
            )

        client_502 = BeatAPIClient(api_key="sk_test", transport=html_502_transport)
        with self.assertRaises(BeatAPIError) as ctx:
            client_502.get_task("task_1")
        self.assertEqual(ctx.exception.status, 502)
        self.assertIn("502", str(ctx.exception))

        client_html_200 = BeatAPIClient(
            api_key="sk_test",
            transport=lambda _req: Response(200, "<html>not json</html>"),
        )
        with self.assertRaises(BeatAPIError) as ctx2:
            client_html_200.get_task("task_1")
        self.assertEqual(ctx2.exception.status, 200)
        self.assertEqual(ctx2.exception.code, "invalid_response")

        # poll_after_seconds + overall timeout_seconds deadline
        sleeps = []
        clock = {"now": 0.0}
        seq = iter(
            [
                {"id": "task_1", "status": "processing", "poll_after_seconds": 2},
                {"id": "task_1", "status": "succeeded", "output": {"url": "https://media.example.com/ok.mp4"}},
            ]
        )

        def fake_sleep(seconds):
            sleeps.append(seconds)
            clock["now"] += seconds

        poll_client = BeatAPIClient(
            api_key="sk_test",
            transport=lambda _req: Response(200, {"data": next(seq)}),
            sleep=fake_sleep,
            random=lambda: 0.0,
            monotonic=lambda: clock["now"],
        )
        done = poll_client.wait_for_task(
            "task_1", interval_seconds=5, max_attempts=5, timeout_seconds=10
        )
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(sleeps, [2.0])

        slow_clock = {"now": 0.0}
        slow_client = BeatAPIClient(
            api_key="sk_test",
            transport=lambda _req: Response(
                200, {"data": {"id": "task_slow", "status": "processing"}}
            ),
            sleep=lambda s: slow_clock.__setitem__("now", slow_clock["now"] + s),
            random=lambda: 0.0,
            monotonic=lambda: slow_clock["now"],
        )
        with self.assertRaisesRegex(TimeoutError, "did not finish within 1.0s"):
            slow_client.wait_for_task(
                "task_slow", interval_seconds=0.5, max_attempts=10, timeout_seconds=1.0
            )

    def test_extract_output_url(self):
        self.assertEqual(
            extract_output_url({"output": {"url": "https://media.example.com/a.png"}}),
            "https://media.example.com/a.png",
        )
        self.assertEqual(
            extract_output_url(
                {"output": {"media": [{"url": "https://media.example.com/b.mp4"}]}}
            ),
            "https://media.example.com/b.mp4",
        )

    def test_r1_never_fails_over_after_submit_or_on_plain_message_enotfound(self):
        creates = {"count": 0}

        def transport(request):
            if request.method == "POST":
                creates["count"] += 1
            return Response(201, {"data": {"id": "task_should_not_exist", "status": "queued"}})

        spy_client = BeatAPIClient(
            api_key="sk_test",
            transport=transport,
            sleep=lambda _s: None,
            random=lambda: 0.0,
        )

        dns_error = socket.gaierror(8, "nodename nor servname provided, or not known")
        with self.assertRaises(socket.gaierror) as ctx:
            run_media_task_with_fallback(
                kie_job={"model": "seedance-2.5", "input": {"prompt": "Night market."}},
                submit_primary=lambda _job: {"task_id": "kie_accepted_999"},
                poll_primary=lambda _tid: (_ for _ in ()).throw(dns_error),
                beatapi_client=spy_client,
                allow_uncertain_fallback=True,
            )
        self.assertEqual(getattr(ctx.exception, "task_id", None), "kie_accepted_999")
        self.assertEqual(getattr(ctx.exception, "phase", None), "poll")
        self.assertEqual(creates["count"], 0)

        plain_error = RuntimeError("unexpected ENOTFOUND in response")
        self.assertEqual(classify_primary_failure(plain_error), "non_retryable")
        self.assertFalse(is_pre_submit_network_failure(plain_error))
        with self.assertRaises(RuntimeError):
            run_media_task_with_fallback(
                kie_job={"model": "seedance-2.5", "input": {"prompt": "Night market."}},
                primary_runner=lambda _job: (_ for _ in ()).throw(plain_error),
                beatapi_client=spy_client,
                allow_uncertain_fallback=True,
            )
        self.assertEqual(creates["count"], 0)

    def test_r2_strict_boolean_allow_uncertain_fallback(self):
        creates = {"count": 0}

        def transport(request):
            if request.method == "POST":
                creates["count"] += 1
                return Response(201, {"data": {"id": "task_r2_py", "status": "queued"}})
            return Response(
                200,
                {
                    "data": {
                        "id": "task_r2_py",
                        "status": "succeeded",
                        "output": {"url": "https://media.example.com/r2_py.mp4"},
                    }
                },
            )

        spy_client = BeatAPIClient(
            api_key="sk_test",
            transport=transport,
            sleep=lambda _s: None,
            random=lambda: 0.0,
        )
        job = {"model": "seedance-2.5", "input": {"prompt": "Night market."}}

        # 1) Default (False) -> 0 creates
        with self.assertRaises(UncertainFallbackError):
            run_media_task_with_fallback(
                kie_job=job,
                primary_runner=lambda _j: (_ for _ in ()).throw(TimeoutError("read timed out")),
                beatapi_client=spy_client,
            )
        self.assertEqual(creates["count"], 0)

        # 2) Explicit False -> 0 creates
        with self.assertRaises(UncertainFallbackError):
            run_media_task_with_fallback(
                kie_job=job,
                primary_runner=lambda _j: (_ for _ in ()).throw(TimeoutError("read timed out")),
                beatapi_client=spy_client,
                allow_uncertain_fallback=False,
            )
        self.assertEqual(creates["count"], 0)

        # 3) Non-boolean values (including string "false") -> immediate TypeError, 0 creates
        for bad_flag in ("false", "true", 1, 0, None):
            with self.assertRaises(TypeError):
                run_media_task_with_fallback(
                    kie_job=job,
                    primary_runner=lambda _j: (_ for _ in ()).throw(TimeoutError("read timed out")),
                    beatapi_client=spy_client,
                    allow_uncertain_fallback=bad_flag,  # type: ignore[arg-type]
                )
        self.assertEqual(creates["count"], 0)

        # 4) Explicit True -> 1 create
        outcome = run_media_task_with_fallback(
            kie_job=job,
            primary_runner=lambda _j: (_ for _ in ()).throw(TimeoutError("read timed out")),
            beatapi_client=spy_client,
            allow_uncertain_fallback=True,
            interval_seconds=0.01,
            max_attempts=3,
        )
        self.assertEqual(outcome["provider"], "beatapi")
        self.assertEqual(creates["count"], 1)

    def test_r3_model_edge_cases(self):
        draft_id = "task_" + ("A1b2C3d4" * 4)

        # 1) seedance-2.5 draft-to-final branch
        _, draft_body = map_kie_input_to_beatapi(
            {
                "model": "seedance-2.5",
                "input": {
                    "draft_task_id": draft_id,
                    "resolution": "1080p",
                    "output_format": "mp4",
                    "return_last_frame": True,
                },
            },
            kind="video",
        )
        self.assertNotIn("prompt", draft_body)
        self.assertEqual(draft_body["draft_task_id"], draft_id)

        with self.assertRaisesRegex(ValueError, "does not accept 'prompt'"):
            map_kie_input_to_beatapi(
                {
                    "model": "seedance-2.5",
                    "input": {"draft_task_id": draft_id, "prompt": "Forbidden", "resolution": "1080p"},
                },
                kind="video",
            )
        with self.assertRaisesRegex(ValueError, "only accepts resolution 1080p or 4K"):
            map_kie_input_to_beatapi(
                {"model": "seedance-2.5", "input": {"draft_task_id": draft_id, "resolution": "720p"}},
                kind="video",
            )

        # 2) kling-v3 multi_prompt nested validation & duration sum
        _, multi_body = map_kie_input_to_beatapi(
            {
                "model": "kling-v3",
                "input": {
                    "prompt": "Two shots.",
                    "multi_shots": True,
                    "duration": 6,
                    "multi_prompt": [
                        {"prompt": "Wide shot", "duration": 2},
                        {"prompt": "Close up", "duration": 4},
                    ],
                },
            },
            kind="video",
        )
        self.assertEqual(len(multi_body["multi_prompt"]), 2)

        with self.assertRaisesRegex(ValueError, r"multi_prompt\[0\]\.duration must be an integer"):
            map_kie_input_to_beatapi(
                {
                    "model": "kling-v3",
                    "input": {"prompt": "Test", "multi_prompt": [{"prompt": "Missing duration"}]},
                },
                kind="video",
            )
        with self.assertRaisesRegex(ValueError, "Unexpected field"):
            map_kie_input_to_beatapi(
                {
                    "model": "kling-v3",
                    "input": {
                        "prompt": "Test",
                        "duration": 5,
                        "multi_prompt": [{"prompt": "Shot", "duration": 5, "extra": 1}],
                    },
                },
                kind="video",
            )
        with self.assertRaisesRegex(ValueError, "must sum to 6s"):
            map_kie_input_to_beatapi(
                {
                    "model": "kling-v3",
                    "input": {
                        "prompt": "Test",
                        "duration": 6,
                        "multi_prompt": [{"prompt": "Shot", "duration": 4}],
                    },
                },
                kind="video",
            )

        # 3) gpt-image-2 size constraints & kling-v4 keep_original_sound dependency
        _, size_body = map_kie_input_to_beatapi(
            {"model": "gpt-image-2", "input": {"prompt": "Poster.", "size": "1536x1024"}},
            kind="image",
        )
        self.assertEqual(size_body["size"], "1536x1024")
        for bad_size in ("1x1", "1000x1000", "512x512", "3840x2560", "2400x640"):
            with self.assertRaisesRegex(ValueError, "Invalid size"):
                map_kie_input_to_beatapi(
                    {"model": "gpt-image-2", "input": {"prompt": "Poster.", "size": bad_size}},
                    kind="image",
                )

        with self.assertRaisesRegex(ValueError, "requires 'reference_videos'"):
            map_kie_input_to_beatapi(
                {"model": "kling-v4", "input": {"prompt": "Test", "keep_original_sound": True}},
                kind="video",
            )

        # 4) 3000 astral Unicode code points accepted; 5001 rejected
        _, emoji_body = map_kie_input_to_beatapi(
            {"model": "seedance-2.5", "input": {"prompt": "🚀" * 3000}},
            kind="video",
        )
        self.assertEqual(len(emoji_body["prompt"]), 3000)
        with self.assertRaisesRegex(ValueError, "at most 5000 Unicode characters"):
            map_kie_input_to_beatapi(
                {"model": "seedance-2.5", "input": {"prompt": "🚀" * 5001}},
                kind="video",
            )


if __name__ == "__main__":
    unittest.main()
