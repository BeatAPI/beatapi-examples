# Migrating from Kie.ai to BeatAPI (Serverless & n8n Fallback Guide)

This guide is a practical reference for engineers who need to migrate media
generation jobs from Kie.ai Market APIs to BeatAPI, or wire BeatAPI as a
duplicate-safe multi-provider fallback in managed runtimes.

## Why serverless and n8n Cloud pipelines need an HTTP-level fallback

When an upstream API hostname stops resolving in public DNS (for example,
`NXDOMAIN` caused by a domain `clientHold`), local host overrides do not work
in most managed runtimes:

- **Vercel Functions / Edge**, **AWS Lambda**, and **Cloudflare Workers**
  typically do not expose writable host-level `/etc/hosts` files (DNS
  resolution is controlled by the platform/network stack).
- **n8n Cloud** and similar hosted workflow runners resolve hostnames using
  managed DNS resolvers.
- Calling a raw IP address directly breaks TLS SNI, certificate hostname
  validation, and CDN routing on modern edge proxies (unlike static resolution
  that preserves the original hostname and TLS SNI).

The reliable fix is keeping provider credentials and endpoints in environment
variables (or n8n credentials) and failing over over standard HTTPS using a
strict submission state machine.

## Scope, lifecycles, and capability boundaries

BeatAPI separates media generation, text LLMs, and MCP into distinct contracts
and lifecycles—do not mix their response or webhook expectations:

- **Image & Video generation (asynchronous media tasks)**:
  - **Video** (`POST /v1/videos/tasks`): including `seedance-2.5`,
    `seedance-2`, `veo-3.1`, `kling-v3`, `kling-v4`, and `minimax-h3`.
  - **Image** (`POST /v1/images/tasks`): including `nano-banana`,
    `nano-banana-2`, `nano-banana-pro`, `gpt-image-2`, `seedream-5-pro`, and
    `seedream-5-lite`.
  - **Lifecycle**: creation returns HTTP `201` with `data.id`, followed by
    polling `GET /v1/tasks/{task_id}` and/or receiving HMAC-SHA256 signed
    completion webhooks (`task.succeeded` / `task.failed`).
- **Text LLMs (synchronous JSON or SSE streaming)**:
  - `POST /v1/responses` (and OpenAI-compatible text routing) returns HTTP
    `200 JSON` or Server-Sent Events (`SSE`) directly. It does **not** use
    media task polling or media task webhooks.
- **Hosted MCP (separate protocol entry point)**:
  - `https://beatapi.io/mcp` is a standalone Model Context Protocol endpoint
    requiring standard MCP client handshake and authentication—not a media
    task webhook or REST fallback route.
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

## Duplicate-safe failover state machine

A provider-level `Idempotency-Key` only deduplicates retries within that same
provider—it **cannot** prevent double billing if you submit the same job to two
different providers after an ambiguous error. Classify primary-provider
failures into three states before falling back:

1. **Proven pre-submit network failure** (`ENOTFOUND`, `EAI_AGAIN`,
   `ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`, connect timeout before
   request transmission): the request never reached the primary provider.
   **Automatically fail over to BeatAPI.**
2. **Upstream already returned a `taskId` (or entered the polling phase)**: the
   job was accepted on the primary provider. **Stay on the primary provider and
   keep polling**—do not create a second paid task on BeatAPI even if a later
   poll hits a DNS error. Prefer splitting `submitPrimary` + `pollPrimary`
   (`submit_primary` + `poll_primary` in Python) so the runner enforces this
   phase boundary automatically; the legacy single-callback `primaryRunner` /
   `primary_runner` conservatively treats unphased raw DNS errors as uncertain
   (no automatic failover) unless explicitly marked `phase: "pre_submit"` /
   `preSubmit: true`.
3. **Uncertain submission outcome** (HTTP `5xx`, read/response timeout
   `ETIMEDOUT`, connection reset `ECONNRESET`): the primary provider may have
   already accepted and billed the task. **Do not automatically submit a second
   job to BeatAPI by default.** Reconcile by business/idempotency key first, or
   explicitly opt in with a strict boolean (`allowUncertainFallback: true` /
   `allow_uncertain_fallback=True` / `--allow-uncertain-fallback`) only when
   you intentionally accept duplicate-billing risk. Non-boolean values such as
   the string `"false"` raise `TypeError`.
4. **Never fail over on HTTP `4xx` or caller cancellation**:
   - HTTP `400`, `401`, `403`, `404`, `422` are validation or auth errors—return
     them to the caller (even if the error message text happens to mention
     `"network error"`).
   - HTTP `429` is rate limiting—back off according to provider guidance rather
     than blindly opening a second billing stream.
   - Caller-initiated `AbortError` / cancellation must propagate immediately.

## API contract mapping: Kie.ai Market vs. BeatAPI

| Concept | Kie.ai Market | BeatAPI (`https://api.beatapi.io`) |
| --- | --- | --- |
| Authentication | `Authorization: Bearer <KIE_API_KEY>` | `Authorization: Bearer <BEATAPI_API_KEY>` |
| Create image task | `POST /api/v1/jobs/createTask` with `{ model, input: { ... }, callBackUrl }` | `POST /v1/images/tasks` with flat JSON `{ model, prompt, images?, aspect_ratio?, resolution?, output_format?, callback_url? }` |
| Create video task | `POST /api/v1/jobs/createTask` with `{ model, input: { ... }, callBackUrl }` | `POST /v1/videos/tasks` with flat JSON `{ model, prompt, images?, duration?, aspect_ratio?, resolution?, callback_url? }` |
| Input image field | Usually `input.image_url` (string) or `input.image_urls` (array) | `images`: array of public `https://` URLs (e.g. `["https://..."]`) |
| Created task ID | `data.taskId` | `data.id` (for example `task_8K2qA`) |
| Poll task status | `GET /api/v1/jobs/recordInfo?taskId=<id>` | `GET /v1/tasks/{task_id}` |
| Image/video task statuses | `waiting`, `queuing`, `generating`, `success`, `fail` | `queued`, `processing`, `succeeded`, `failed` *(generic workflow `TaskStatus` may include additional intermediate states)* |
| Reading output URL | `JSON.parse(data.resultJson).resultUrls[0]` (JSON-encoded string) | `data.output.url` (direct primary URL) and `data.output.media[0].url` (typed asset list) |
| Error fields | `code`, `msg`, `data.failCode`, `data.failMsg` | Real HTTP status + `error.{code,message,request_id}` on HTTP failure; `data.error_code`, `data.error_message`, `data.retryable` on failed tasks |
| Webhooks / callbacks | Per-request `callBackUrl` (with optional Kie webhook signature) | Account-level signed webhooks via `POST /v1/webhooks` (`X-BeatAPI-Event`, `X-BeatAPI-Timestamp`, `X-BeatAPI-Signature`). Optional per-task `callback_url` must be a public `https://` URL (≤ 2048 chars) whose scheme, host, and port match an enabled registered endpoint—otherwise the API returns `400 bad_request`. |
| Retry safety | Custom client logic | Optional `Idempotency-Key` header (up to 255 chars, 24h replay window; reuse the same key across retries of the same request) |

### Webhook verification & async delivery contract

- **Verify each provider independently**: BeatAPI registers endpoints at the
  account level via `POST /v1/webhooks` and signs every delivery with
  HMAC-SHA256 hex over `"{timestamp}.{raw_request_body}"` using the registered
  endpoint secret (see
  [`examples/node/webhook-server.mjs`](../../examples/node/webhook-server.mjs)).
  Kie.ai's optional webhook verification uses different fields and encoding
  (signing `taskId` and `timestamp` with Base64), so dual-provider handlers
  must run provider-specific verifiers.
- **Do not auto-copy Kie `callBackUrl` to BeatAPI `callback_url`**: Because
  BeatAPI rejects any `callback_url` whose origin does not match an enabled
  endpoint registered in `POST /v1/webhooks` (`400 bad_request`), the Node and
  Python mappers intentionally ignore `kieJob.callBackUrl` unless you pass an
  explicit, BeatAPI-registered `beatapiCallbackUrl` (or omit it and poll).
- **Acknowledge within 10 seconds, mirror asynchronously**: Your webhook HTTP
  handler must verify the signature, deduplicate by `event.id`, enqueue the
  task durably, and **return HTTP 2xx within 10 seconds**. Download the output
  asset and write it idempotently to your own S3/R2 bucket in a background
  worker—never block the webhook response on media downloads, which causes
  timeouts and redeliveries. Note that self-managed object storage only
  protects files that were successfully retrieved while the upstream asset URL
  was readable. Even with webhooks enabled, `GET /v1/tasks/{task_id}` remains
  the source of truth.

## Common model ID examples

The fields below are **common examples** for quick orientation, not exhaustive
parameter lists. Check `GET /v1/media/models` at runtime for full enums and
cross-field rules, and omit optional fields when you want each model's server
default.

| Workload | BeatAPI endpoint | Example BeatAPI `model` | Common optional fields & key limits |
| --- | --- | --- | --- |
| Text/Image-to-Video (audio-capable) | `POST /v1/videos/tasks` | `seedance-2.5` | `images` (1–2), `duration` (`4`–`30`), `aspect_ratio`, `resolution` (`480p`/`720p`/`1080p`/`4K`), `generate_audio`, `output_format` (`mp4`/`mov`) |
| Text/Frame-to-Video | `POST /v1/videos/tasks` | `veo-3.1` | `images` (1–2), `aspect_ratio` (`16:9`/`9:16`/`auto`), `resolution` (`720p`/`1080p`/`4K`), `quality` (`quality`/`fast`/`lite`). *Does not accept `duration`.* |
| Text/Image-to-Video | `POST /v1/videos/tasks` | `kling-v3` | `images` (1–2), `duration` (`3`–`15`), `aspect_ratio`, `resolution` (`std`/`pro`), `sound` |
| Text/Image-to-Video | `POST /v1/videos/tasks` | `kling-v4` | `images` (1–10), `duration` (`3`–`30`), `aspect_ratio` *(omit when `images` is provided)*, `resolution` (`720p`/`1080p`), `keep_original_sound` |
| Text/Image-to-Video | `POST /v1/videos/tasks` | `minimax-h3` | `images` (1–2), `duration` (`4`–`30` for `480p`/`768p`/`1080p`; **max `15` seconds at `2K`**), `aspect_ratio`, `resolution` (`480p`/`768p`/`1080p`/`2K`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `nano-banana-2` | `images` (1–14), `aspect_ratio`, `resolution` (`1K`/`2K`/`4K`), `output_format` (`png`/`jpeg`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `nano-banana-pro` | `images` (1–14), `aspect_ratio`, `resolution` (`1K`/`2K`/`4K`), `output_format` (`png`/`jpg`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `gpt-image-2` | `images` (1–16), `aspect_ratio`, `resolution` (`1K`/`2K`/`4K`), `background` (`auto`/`opaque`/`transparent`), `size` *(replaces `resolution`/`aspect_ratio`)*. *Does not accept `output_format`.* |
| Text/Image-to-Image | `POST /v1/images/tasks` | `seedream-5-pro` | `images` (1–10), `aspect_ratio`, `resolution` (`1K`/`2K`), `output_format` (`png`/`jpeg`) |
| Text/Image-to-Image | `POST /v1/images/tasks` | `seedream-5-lite` | `images` (1–6), `aspect_ratio`, `resolution` (`2K`). *Does not accept `output_format`.* |

## Runnable examples in this repository

All examples below use zero third-party runtime dependencies and read
`BEATAPI_API_KEY` from the environment (or explicit constructor options):

- **Node.js (Vercel Functions / AWS Lambda / Cloudflare Workers compatible)**:
  [`examples/node/kie-ai-fallback.mjs`](../../examples/node/kie-ai-fallback.mjs)
  - Supports `--dry-run`, `--kind video|image`, `--model <id>`, and
    `--allow-uncertain-fallback`.
  - Exports `mapKieInputToBeatAPI`, `extractOutputUrl`,
    `classifyPrimaryFailure`, `isPreSubmitNetworkFailure`,
    `isNetworkOrDnsFailure`, `UncertainFallbackError`, and
    `runMediaTaskWithFallback`.
  - **Edge / Cloudflare Workers note**: Importing the exported functions does
    not load Node-only modules at top level (it uses global `fetch` and
    `crypto.randomUUID()`, and isolates CLI argument parsing to Node
    entrypoints). Pass `apiKey` explicitly into `new BeatAPIClient({ apiKey })`
    when running in Workers/Edge where `process.env` is unavailable, and enable
    `nodejs_compat` if your bundler resolves `node:*` imports statically.
- **Python (standard library only)**:
  [`examples/python/kie_ai_fallback.py`](../../examples/python/kie_ai_fallback.py)
  - Supports `--dry-run`, `--kind video|image`, `--model <id>`, and
    `--allow-uncertain-fallback`.
  - Exports `map_kie_input_to_beatapi`, `extract_output_url`,
    `classify_primary_failure`, `is_pre_submit_network_failure`,
    `is_network_or_dns_failure`, `UncertainFallbackError`, and
    `run_media_task_with_fallback`.
- **cURL**:
  [`examples/curl/kie-ai-fallback.sh`](../../examples/curl/kie-ai-fallback.sh)
  - Bounded create-task + poll loop with `--connect-timeout`, `--max-time`,
    HTTP status validation, `succeeded`/`failed`/timeout exit codes, and
    `output_url` extraction.
- **n8n (built-in HTTP Request nodes, no community node install required)**:
  [`integrations/n8n/beatapi-kie-ai-migration.json`](../../integrations/n8n/beatapi-kie-ai-migration.json)
  - Standalone BeatAPI native HTTP workflow with three-way terminal branching.
    Click **Download raw file** when downloading from GitHub's blob view, and
    see [`integrations/n8n/README.md`](../../integrations/n8n/README.md) for UI
    vs. CLI (`n8n import:workflow`) import instructions and copy-ready
    video/image presets.

## Reference links

- API documentation: https://docs.beatapi.io
- Webhook delivery & signing contract: https://docs.beatapi.io/webhooks
- Kie.ai comparison & model pricing reference:
  - English: https://beatapi.io/kie-ai-alternative
  - Russian: https://beatapi.io/ru/kie-ai-alternative
  - Japanese: https://beatapi.io/ja/kie-ai-alternative
  - Chinese: https://beatapi.io/zh/kie-ai-alternative
