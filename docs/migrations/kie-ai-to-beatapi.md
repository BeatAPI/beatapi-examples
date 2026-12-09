# Migrating from Kie.ai to BeatAPI (Serverless & n8n Fallback Guide)

This guide is a practical reference for engineers who need to migrate media
generation jobs from Kie.ai Market APIs to BeatAPI, or wire BeatAPI as an
automatic multi-provider fallback in managed runtimes.

## Why serverless and n8n Cloud pipelines need an HTTP-level fallback

When an upstream API hostname stops resolving in public DNS (for example,
`NXDOMAIN` caused by a domain `clientHold`), local workarounds such as editing
`/etc/hosts` or pinning a static IP do not work in managed platforms:

- **Vercel Functions / Edge**, **AWS Lambda**, and **Cloudflare Workers** do
  not expose writable host-level DNS overrides.
- **n8n Cloud** and similar hosted workflow runners resolve hostnames using
  managed DNS resolvers.
- Hard-coding an IP address breaks TLS SNI/certificate validation and CDN
  routing on modern edge proxies.

The reliable fix is keeping provider configuration in environment variables
(or n8n credentials) and routing requests to a second provider over standard
HTTPS when DNS or `5xx` transport failures occur.

## Scope and capability boundaries

Before switching a production workflow, verify which workloads map cleanly:

- **Covered on BeatAPI**:
  - **Video generation** (`POST /v1/videos/tasks`): including `seedance-2.5`,
    `seedance-2`, `veo-3.1`, `kling-v3`, `kling-v4`, and `minimax-h3`.
  - **Image generation** (`POST /v1/images/tasks`): including `nano-banana-2`,
    `nano-banana-pro`, `gpt-image-2`, and `seedream-5-pro`.
  - **Text LLMs** (`POST /v1/responses` and OpenAI-compatible text routing).
- **Not a drop-in replacement for Suno-specific music workflows**:
  - This migration path focuses on image, video, and text pipelines. It does
    **not** replace Kie.ai's Suno-specific end-to-end music generation
    workflows (custom extend/cover/stem/vocal endpoints and Kie-specific Suno
    job contracts). Keep dedicated music workflows isolated until you validate
    your exact audio requirements.

Always verify live model IDs and per-model parameters via
`GET https://api.beatapi.io/v1/media/models` (anonymous, read-only) or
`POST https://api.beatapi.io/v1/capabilities/inspect` before sending paid
requests. BeatAPI enforces strict per-model schemas
(`additionalProperties: false`).

## API contract mapping: Kie.ai Market vs. BeatAPI

| Concept | Kie.ai Market | BeatAPI (`https://api.beatapi.io`) |
| --- | --- | --- |
| Authentication | `Authorization: Bearer <KIE_API_KEY>` | `Authorization: Bearer <BEATAPI_API_KEY>` |
| Create image task | `POST /api/v1/jobs/createTask` with `{ model, input: { ... }, callBackUrl }` | `POST /v1/images/tasks` with flat JSON `{ model, prompt, images?, aspect_ratio?, resolution?, output_format?, callback_url? }` |
| Create video task | `POST /api/v1/jobs/createTask` with `{ model, input: { ... }, callBackUrl }` | `POST /v1/videos/tasks` with flat JSON `{ model, prompt, images?, duration?, aspect_ratio?, resolution?, callback_url? }` |
| Input image field | Usually `input.image_url` (string) or `input.image_urls` (array) | `images`: array of public `https://` URLs (e.g. `["https://..."]`) |
| Created task ID | `data.taskId` | `data.id` (for example `task_8K2qA`) |
| Poll task status | `GET /api/v1/jobs/recordInfo?taskId=<id>` | `GET /v1/tasks/{task_id}` |
| Task status values | `waiting`, `queuing`, `generating`, `success`, `fail` | `queued`, `processing`, `succeeded`, `failed` |
| Reading output URL | `JSON.parse(data.resultJson).resultUrls[0]` (JSON-encoded string) | `data.output.url` (direct primary URL) and `data.output.media[0].url` (typed asset list) |
| Error fields | `code`, `msg`, `data.failCode`, `data.failMsg` | Real HTTP status + `error.{code,message,request_id}` on HTTP failure; `data.error_code`, `data.error_message`, `data.retryable` on failed tasks |
| Webhooks / callbacks | Arbitrary per-request `callBackUrl` | Account-level signed webhooks via `POST /v1/webhooks` (`X-BeatAPI-Event`, `X-BeatAPI-Timestamp`, `X-BeatAPI-Signature`). Optional per-task `callback_url` is also accepted, provided its scheme, host, and port match an enabled endpoint registered in `POST /v1/webhooks` so deliveries are HMAC-SHA256 signed. |
| Retry safety | Custom client logic | Optional `Idempotency-Key` header (up to 255 chars, 24h replay window) |

### Webhook verification note

Unlike unsigned per-request callbacks, BeatAPI signs every webhook delivery
with HMAC-SHA256 over `"{timestamp}.{raw_request_body}"` using the secret
returned when you register the endpoint via `POST /v1/webhooks`. See
[`examples/node/webhook-server.mjs`](../../examples/node/webhook-server.mjs) for
a complete constant-time verifier. Even with webhooks enabled,
`GET /v1/tasks/{task_id}` remains the source of truth.

## Common model ID examples

Model IDs and parameters can evolve independently of this repository; inspect
`GET /v1/media/models` at runtime when building dynamic routers.

| Workload | BeatAPI endpoint | Example BeatAPI `model` | Key optional fields |
| --- | --- | --- | --- |
| Text/Image-to-Video (audio-capable) | `POST /v1/videos/tasks` | `seedance-2.5` | `images` (1–2), `duration` (`4`–`30`), `aspect_ratio`, `resolution` (`480p`/`720p`/`1080p`), `generate_audio` |
| Text/Frame-to-Video | `POST /v1/videos/tasks` | `veo-3.1` | `images` (1–2), `aspect_ratio` (`16:9`/`9:16`/`auto`), `resolution` (`720p`/`1080p`/`4K`), `quality` (`quality`/`fast`/`lite`) |
| Text/Image-to-Video | `POST /v1/videos/tasks` | `kling-v3` | `images` (1–2), `duration` (`3`–`15`), `aspect_ratio`, `resolution` (`std`/`pro`), `sound` |
| Text/Image-to-Video | `POST /v1/videos/tasks` | `minimax-h3` | `images` (1–2), `duration` (`4`–`30`), `aspect_ratio`, `resolution` (`480p`/`768p`/`1080p`/`2K`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `nano-banana-2` | `images` (1–14), `aspect_ratio`, `resolution` (`1K`/`2K`/`4K`), `output_format` (`png`/`jpeg`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `nano-banana-pro` | `images` (1–14), `aspect_ratio`, `resolution` (`1K`/`2K`/`4K`), `output_format` (`png`/`jpg`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `gpt-image-2` | `images` (1–16), `aspect_ratio`, `resolution` (`1K`/`2K`/`4K`), `background` |
| Text/Image-to-Image | `POST /v1/images/tasks` | `seedream-5-pro` | `images` (1–10), `aspect_ratio`, `resolution` (`1K`/`2K`), `output_format` (`png`/`jpeg`) |

## Runnable examples in this repository

All examples below use zero third-party runtime dependencies and read
`BEATAPI_API_KEY` from the environment:

- **Node.js (Vercel / Cloudflare Workers / AWS Lambda friendly)**:
  [`examples/node/kie-ai-fallback.mjs`](../../examples/node/kie-ai-fallback.mjs)
  - Supports `--dry-run` to inspect the mapped request without calling the API.
  - Exports `mapKieInputToBeatAPI`, `extractOutputUrl`, `isNetworkOrDnsFailure`,
    and `runMediaTaskWithFallback` for direct import into serverless handlers.
- **Python (standard library only)**:
  [`examples/python/kie_ai_fallback.py`](../../examples/python/kie_ai_fallback.py)
  - Supports `--dry-run` and `--kind video|image`.
  - Exports `map_kie_input_to_beatapi`, `extract_output_url`,
    `is_network_or_dns_failure`, and `run_media_task_with_fallback`.
- **cURL**:
  [`examples/curl/kie-ai-fallback.sh`](../../examples/curl/kie-ai-fallback.sh)
  - Clean create-task + poll-task commands (`POST /v1/videos/tasks` or
    `POST /v1/images/tasks`, followed by `GET /v1/tasks/{task_id}`).
- **n8n (built-in HTTP Request nodes, no community node install required)**:
  [`integrations/n8n/beatapi-kie-ai-migration.json`](../../integrations/n8n/beatapi-kie-ai-migration.json)
  - Importable directly into n8n Cloud or self-hosted n8n. See
    [`integrations/n8n/README.md`](../../integrations/n8n/README.md) for setup.

## Reference links

- API documentation: https://docs.beatapi.io
- Kie.ai comparison & model pricing reference:
  - English: https://beatapi.io/kie-ai-alternative
  - Russian: https://beatapi.io/ru/kie-ai-alternative
  - Japanese: https://beatapi.io/ja/kie-ai-alternative
  - Chinese: https://beatapi.io/zh/kie-ai-alternative
