import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { BeatAPIClient, BeatAPIError } from "./lib/beatapi.mjs";

const DEFAULT_MODELS = {
	image: "nano-banana-2",
	video: "seedance-2.5",
};

const KNOWN_BEATAPI_MODELS = new Set([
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
]);

const DNS_OR_TRANSPORT_CODES = new Set([
	"ENOTFOUND",
	"EAI_AGAIN",
	"ECONNRESET",
	"ECONNREFUSED",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
]);

function normalizeImages(source) {
	if (Array.isArray(source.images) && source.images.length > 0) {
		return source.images.filter(Boolean);
	}
	if (Array.isArray(source.image_urls) && source.image_urls.length > 0) {
		return source.image_urls.filter(Boolean);
	}
	if (typeof source.image_url === "string" && source.image_url.trim()) {
		return [source.image_url.trim()];
	}
	return [];
}

/**
 * Translate a Kie.ai Market job payload (flat or `{ model, input, callBackUrl }`)
 * into a strict BeatAPI `/v1/images/tasks` or `/v1/videos/tasks` request body.
 */
export function mapKieInputToBeatAPI(
	kieJob,
	{ kind = "video", beatapiModel } = {},
) {
	if (kind !== "image" && kind !== "video") {
		throw new TypeError(`Unsupported kind "${kind}". Use "image" or "video".`);
	}

	const input =
		kieJob && typeof kieJob.input === "object" && kieJob.input !== null
			? kieJob.input
			: kieJob || {};

	const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
	if (!prompt) {
		throw new TypeError("prompt is required.");
	}

	const model =
		beatapiModel ||
		(KNOWN_BEATAPI_MODELS.has(kieJob?.model)
			? kieJob.model
			: DEFAULT_MODELS[kind]);

	const body = { model, prompt };
	const images = normalizeImages(input);
	if (images.length > 0) {
		body.images = images;
	}

	if (input.aspect_ratio) {
		body.aspect_ratio = input.aspect_ratio;
	}
	if (input.resolution) {
		body.resolution = input.resolution;
	}

	if (kind === "video") {
		// Models such as veo-3.1 reject a duration property (additionalProperties: false).
		if (input.duration !== undefined && input.duration !== "" && model !== "veo-3.1") {
			body.duration = Number(input.duration);
		}
		if (
			typeof input.generate_audio === "boolean" &&
			(model === "seedance-2.5" || model === "seedance-2")
		) {
			body.generate_audio = input.generate_audio;
		}
	} else if (kind === "image") {
		if (input.output_format && model !== "gpt-image-2") {
			body.output_format = input.output_format;
		}
	}

	const callbackUrl = kieJob?.callBackUrl || input.callback_url;
	if (typeof callbackUrl === "string" && callbackUrl.startsWith("https://")) {
		body.callback_url = callbackUrl;
	}

	return {
		endpoint: kind === "image" ? "/v1/images/tasks" : "/v1/videos/tasks",
		body,
	};
}

export function extractOutputUrl(task) {
	return task?.output?.url || task?.output?.media?.[0]?.url || null;
}

export function isNetworkOrDnsFailure(error) {
	if (!error) return false;
	const code = error.code || error.cause?.code;
	if (code && DNS_OR_TRANSPORT_CODES.has(code)) {
		return true;
	}
	if (error.name === "TimeoutError" || error.name === "AbortError") {
		return true;
	}
	if (typeof error.status === "number" && error.status >= 500) {
		return true;
	}
	const message = `${error.message || ""} ${error.cause?.message || ""}`;
	return /\b(ENOTFOUND|EAI_AGAIN|NXDOMAIN|fetch failed|network error)\b/i.test(
		message,
	);
}

/**
 * Serverless-safe multi-provider execution:
 * - Tries `primaryRunner` when supplied.
 * - Falls back to BeatAPI automatically on DNS/network/5xx transport errors.
 * - Re-throws 4xx validation or authentication errors without masking them.
 */
export async function runMediaTaskWithFallback({
	primaryRunner,
	kieJob,
	kind = "video",
	beatapiModel,
	beatapiClient,
	idempotencyKey = crypto.randomUUID(),
	pollOptions = {},
}) {
	if (typeof primaryRunner === "function") {
		try {
			const primaryResult = await primaryRunner(kieJob);
			return { provider: "primary", result: primaryResult };
		} catch (error) {
			if (!isNetworkOrDnsFailure(error)) {
				throw error;
			}
		}
	}

	const client = beatapiClient || new BeatAPIClient();
	const { endpoint, body } = mapKieInputToBeatAPI(kieJob, {
		kind,
		beatapiModel,
	});

	const created =
		kind === "image"
			? await client.createImageTask(body, { idempotencyKey })
			: await client.createVideoTask(body, { idempotencyKey });

	const task = await client.waitForTask(created.id, pollOptions);
	if (task.status === "failed") {
		throw new BeatAPIError(
			task.error_message || "BeatAPI media generation task failed.",
			{
				code: task.error_code,
				requestId: task.request_id,
			},
		);
	}

	return {
		provider: "beatapi",
		endpoint,
		task,
		outputUrl: extractOutputUrl(task),
	};
}

function parseCliArgs(argv) {
	let kind = process.env.BEATAPI_TASK_KIND || "video";
	let dryRun = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--kind" && argv[i + 1]) {
			kind = argv[i + 1];
			i += 1;
		}
	}

	return { kind, dryRun };
}

async function main() {
	const { kind, dryRun } = parseCliArgs(process.argv.slice(2));
	const kieJob = {
		model: process.env.KIE_MODEL || (kind === "image" ? "nano-banana-2" : "seedance-2.5"),
		input: {
			prompt:
				process.env.BEATAPI_PROMPT ||
				(kind === "image"
					? "Editorial product photograph on a warm stone pedestal."
					: "A cinematic tracking shot through a rain-lit night market."),
			image_url: process.env.BEATAPI_IMAGE_URL || undefined,
			aspect_ratio: process.env.BEATAPI_ASPECT_RATIO || (kind === "image" ? "1:1" : "16:9"),
			resolution: process.env.BEATAPI_RESOLUTION || (kind === "image" ? "2K" : "720p"),
			duration: kind === "video" ? Number(process.env.BEATAPI_DURATION || 5) : undefined,
			output_format: kind === "image" ? "png" : undefined,
		},
	};

	const mapped = mapKieInputToBeatAPI(kieJob, {
		kind,
		beatapiModel: process.env.BEATAPI_MODEL || undefined,
	});

	if (dryRun) {
		console.log(JSON.stringify(mapped, null, 2));
		return;
	}

	const outcome = await runMediaTaskWithFallback({
		kieJob,
		kind,
		beatapiModel: process.env.BEATAPI_MODEL || undefined,
		pollOptions: {
			onUpdate: (task) => console.log(`${task.id}: ${task.status}`),
		},
	});

	console.log(
		JSON.stringify(
			{
				provider: outcome.provider,
				task_id: outcome.task.id,
				status: outcome.task.status,
				output_url: outcome.outputUrl,
				media: outcome.task.output?.media || [],
			},
			null,
			2,
		),
	);
}

if (
	process.argv[1] &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	main().catch((error) => {
		if (error instanceof BeatAPIError) {
			console.error(
				`[${error.status || "task"}] ${error.code}: ${error.message} (${error.requestId || "no request id"})`,
			);
		} else {
			console.error(error);
		}
		process.exitCode = 1;
	});
}
