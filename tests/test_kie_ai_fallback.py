import json
import os
import socket
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "examples", "python"))

from beatapi import BeatAPIClient
from kie_ai_fallback import (
    extract_output_url,
    is_network_or_dns_failure,
    map_kie_input_to_beatapi,
    run_media_task_with_fallback,
)


class Response:
    def __init__(self, status, body):
        self.status = status
        self._body = json.dumps(body).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class KieAiFallbackTests(unittest.TestCase):
    def test_maps_kie_video_and_image_inputs(self):
        endpoint, body = map_kie_input_to_beatapi(
            {
                "model": "seedance-2.5",
                "callBackUrl": "https://example.com/webhooks/beatapi",
                "input": {
                    "prompt": "A cinematic tracking shot through a rain-lit night market.",
                    "image_url": "https://cdn.beatapi.io/samples/smart-bottle.png",
                    "aspect_ratio": "16:9",
                    "resolution": "720p",
                    "duration": 5,
                    "generate_audio": True,
                },
            },
            kind="video",
        )
        self.assertEqual(endpoint, "/v1/videos/tasks")
        self.assertEqual(body["model"], "seedance-2.5")
        self.assertEqual(
            body["images"], ["https://cdn.beatapi.io/samples/smart-bottle.png"]
        )
        self.assertEqual(body["callback_url"], "https://example.com/webhooks/beatapi")

        img_endpoint, img_body = map_kie_input_to_beatapi(
            {
                "model": "kie-image-alias",
                "input": {
                    "prompt": "Studio bottle photo.",
                    "image_url": "https://cdn.beatapi.io/samples/smart-bottle.png",
                    "aspect_ratio": "1:1",
                    "resolution": "2K",
                    "output_format": "png",
                },
            },
            kind="image",
            beatapi_model="nano-banana-2",
        )
        self.assertEqual(img_endpoint, "/v1/images/tasks")
        self.assertEqual(img_body["model"], "nano-banana-2")
        self.assertNotIn("duration", img_body)

    def test_falls_back_on_dns_gaierror(self):
        requests = []
        statuses = iter(["queued", "succeeded"])

        def transport(request):
            requests.append((request.method, request.full_url, request.get_header("Idempotency-key")))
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
        self.assertTrue(is_network_or_dns_failure(dns_error))

        def failing_primary(_job):
            raise dns_error

        outcome = run_media_task_with_fallback(
            kie_job={
                "model": "seedance-2.5",
                "input": {"prompt": "Rain-lit night market.", "duration": 5},
            },
            kind="video",
            primary_runner=failing_primary,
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


if __name__ == "__main__":
    unittest.main()
