# n8n

BeatAPI works with standard built-in n8n HTTP Request nodes (no community node
installation required). Both templates below use bounded polling: up to **120
poll attempts × 10-second waits** (plus network time) with a workflow
`executionTimeout` of **1800 seconds**.

## Available templates

- [`beatapi-music-video.json`](./beatapi-music-video.json) — Music Video
  workflow (`POST /v1/music-video/tasks`).
- [`beatapi-kie-ai-migration.json`](./beatapi-kie-ai-migration.json) —
  Standalone BeatAPI native HTTP workflow for replacing Kie.ai Market image
  (`POST /v1/images/tasks`) and video (`POST /v1/videos/tasks`) steps, with
  three-way terminal branching (`succeeded` → output check, `failed` →
  `Stop And Error`, non-terminal → continue polling). See also the
  [Kie.ai to BeatAPI migration guide](../../docs/migrations/kie-ai-to-beatapi.md).

## Downloading & importing

- **Downloading from GitHub**: If you open a JSON template on GitHub's blob
  view, click **Download raw file** (or fetch the `raw.githubusercontent.com`
  URL) rather than saving the HTML page.
- **Importing via n8n Editor UI**: Open a workflow, click **… → Import from
  File…**, and select the downloaded `.json` file.
- **Importing via n8n CLI (`n8n import:workflow`)**: The checked-in template
  JSON intentionally omits a top-level workflow `"id"` so UI imports do not
  collide with existing workflows. On self-hosted n8n 2.x CLI imports,
  `n8n import:workflow` requires a non-null unique `"id"` (otherwise SQLite /
  DB raises `SQLITE_CONSTRAINT: NOT NULL constraint failed: workflow_entity.id`).
  Generate a temporary copy with a unique ID before calling the CLI:

  ```bash
  node -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const wf = JSON.parse(fs.readFileSync("integrations/n8n/beatapi-kie-ai-migration.json", "utf8"));
    wf.id = "beatapi_" + crypto.randomUUID().slice(0, 12);
    fs.writeFileSync("/tmp/beatapi-kie-ai-migration.import.json", JSON.stringify(wf, null, 2));
  '
  n8n import:workflow --input=/tmp/beatapi-kie-ai-migration.import.json
  ```

## Credential setup (required for both templates)

Create a single n8n **Header Auth** credential in n8n's credential store:

```text
Name: Authorization
Value: Bearer <your BeatAPI API key>
```

Keep the credential in n8n's credential store—never paste a real API key into
an exported workflow JSON.

After importing either template, assign that Header Auth credential to **both**
HTTP Request nodes:

1. `Create BeatAPI Task`
2. `Poll BeatAPI Task`

---

## Template 1: Music Video (`beatapi-music-video.json`)

Use this template for BeatAPI's end-to-end music video workflow
(`POST https://api.beatapi.io/v1/music-video/tasks` with `compose_mode: "auto"`).

1. Bind your Header Auth credential to `Create BeatAPI Task` and
   `Poll BeatAPI Task`.
2. Edit `Configure Inputs` to provide:
   - `image_url`: public `https://` portrait/scene image URL
   - `audio_url`: public `https://` audio track URL
   - `prompt`: creative direction prompt
3. Run the workflow. It submits the task and polls
   `GET /v1/tasks/{{ task_id }}` until terminal state or timeout.

---

## Template 2: Kie.ai Image / Video Migration (`beatapi-kie-ai-migration.json`)

> **Important scope note:** This template is a **standalone BeatAPI native HTTP
> workflow** starting from a `Manual Trigger`—it does **not** embed a Kie.ai
> primary node or automatic dual-provider failover logic. To wire it into an
> existing production pipeline, replace `Manual Trigger` + `Configure Inputs`
> with your upstream trigger/node and map its fields into
> `Build BeatAPI Request`.

### Terminal branching & error handling

After `Poll BeatAPI Task`, the workflow splits cleanly into three paths:

- `data.status === "succeeded"` → checks that `data.output.url` or
  `data.output.media[0].url` is non-empty, then outputs `{ task_id, status,
  output_url, media, request_id }` in `Extract Output URL` (otherwise fails via
  `Missing Output URL` `Stop And Error`).
- `data.status === "failed"` → routes directly to `Task Failed Error`
  (`Stop And Error`), surfacing `task_id`, `error_code`, `error_message`, and
  `request_id` so the workflow execution exits as failed instead of silently
  succeeding.
- Other statuses (`queued`, `processing`) → loops back to `Loop Over Attempts`
  until the 120-attempt window is exhausted, then fails via `Polling Timeout`
  (`Stop And Error`) with `task_id` included for manual follow-up.

### Copy-ready `Configure Inputs` presets

By default, `Configure Inputs` leaves optional fields (`aspect_ratio`,
`resolution`, `duration`, `output_format`, `generate_audio`) blank so
`Build BeatAPI Request` sends only `model` and `prompt` and lets BeatAPI apply
each model's valid defaults. **Do not** leave a video resolution like `720p`
set when switching `endpoint_kind` to `images`.

#### Preset A — Video (`seedance-2.5`)

| Field | Value | Notes |
| --- | --- | --- |
| `endpoint_kind` | `videos` | Calls `POST /v1/videos/tasks` |
| `model` | `seedance-2.5` | Or `veo-3.1`, `kling-v3`, `kling-v4`, `minimax-h3`, `seedance-2` |
| `prompt` | `A cinematic tracking shot through a rain-lit night market.` | Required |
| `image_url` | *(leave empty, or public `https://` URL)* | Mapped to `images: [url]` |
| `aspect_ratio` | `16:9` *(or leave empty)* | Leave empty on `kling-v4` when `image_url` is set |
| `resolution` | `720p` *(or leave empty)* | `kling-v3` uses `std`/`pro`; `minimax-h3` uses `480p`/`768p`/`1080p`/`2K` |
| `duration` | `5` *(or leave empty)* | Leave empty for `veo-3.1`; max `15` for `minimax-h3` at `2K` |
| `output_format` | *(leave empty, or `mp4`/`mov` on `seedance-2.5`)* | Optional |
| `generate_audio` | `true` *(or leave empty)* | Supported on `seedance-2` and `seedance-2.5` |

#### Preset B — Image (`nano-banana-2`)

| Field | Value | Notes |
| --- | --- | --- |
| `endpoint_kind` | `images` | Calls `POST /v1/images/tasks` |
| `model` | `nano-banana-2` | Or `nano-banana`, `nano-banana-pro`, `gpt-image-2`, `seedream-5-pro`, `seedream-5-lite` |
| `prompt` | `Editorial product photograph on a warm stone pedestal.` | Required |
| `image_url` | *(leave empty, or public `https://` URL)* | Mapped to `images: [url]` |
| `aspect_ratio` | `1:1` *(or leave empty)* | Optional |
| `resolution` | `2K` *(or leave empty; never `720p`)* | `nano-banana` only accepts `1K`; `seedream-5-lite` only accepts `2K` |
| `duration` | *(leave empty)* | Not sent for `images` |
| `output_format` | `png` *(or leave empty)* | Leave empty for `gpt-image-2` and `seedream-5-lite`; `nano-banana-pro` uses `png`/`jpg` |
| `generate_audio` | *(leave empty)* | Not sent for `images` |

Polling `GET /v1/tasks/{task_id}` remains the source of truth even when a
production workflow also receives BeatAPI webhooks.
