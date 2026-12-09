import { BeatAPIClient, BeatAPIError } from "./lib/beatapi.mjs";

export const DEFAULT_MODELS = Object.freeze({
	image: "nano-banana-2",
	video: "seedance-2.5",
});

// Verified against GET https://api.beatapi.io/v1/media/models (additionalProperties: false).
export const MODEL_SPECS = Object.freeze({
	"nano-banana": {
		kind: "image",
		imagesMax: 3,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "auto"],
			},
			resolution: { type: "enum", values: ["1K"] },
			output_format: { type: "enum", values: ["png", "jpeg"] },
		},
	},
	"nano-banana-2": {
		kind: "image",
		imagesMax: 14,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: [
					"1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5",
					"5:4", "8:1", "9:16", "16:9", "21:9", "auto",
				],
			},
			resolution: { type: "enum", values: ["1K", "2K", "4K"] },
			output_format: { type: "enum", values: ["png", "jpeg"] },
		},
	},
	"nano-banana-pro": {
		kind: "image",
		imagesMax: 14,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "auto"],
			},
			resolution: { type: "enum", values: ["1K", "2K", "4K"] },
			output_format: { type: "enum", values: ["png", "jpg"] },
		},
	},
	"gpt-image-2": {
		kind: "image",
		imagesMax: 16,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: [
					"auto", "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5",
					"16:9", "9:16", "2:1", "1:2", "3:1", "1:3", "21:9", "9:21",
				],
			},
			resolution: { type: "enum", values: ["1K", "2K", "4K"] },
			background: { type: "enum", values: ["auto", "opaque", "transparent"] },
			size: { type: "pattern", pattern: /^[0-9]+[xX×][0-9]+$/ },
		},
		rules: { sizeReplacesResolutionAndAspectRatio: true },
	},
	"seedream-5-pro": {
		kind: "image",
		imagesMax: 10,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["auto", "1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3", "21:9"],
			},
			resolution: { type: "enum", values: ["1K", "2K"] },
			output_format: { type: "enum", values: ["png", "jpeg"] },
		},
	},
	"seedream-5-lite": {
		kind: "image",
		imagesMax: 6,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["auto", "1:1", "4:3", "3:4", "16:9", "9:16", "3:2", "2:3"],
			},
			resolution: { type: "enum", values: ["2K"] },
		},
	},
	"seedance-2": {
		kind: "video",
		imagesMax: 2,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
			},
			resolution: { type: "enum", values: ["480p", "720p", "1080p", "4K"] },
			duration: { type: "integer", min: 4, max: 15 },
			generate_audio: { type: "boolean" },
			return_last_frame: { type: "boolean" },
			seed: { type: "integer", min: -1, max: 4294967295 },
			reference_images: { type: "https_uri_array", maxItems: 9 },
			reference_videos: { type: "https_uri_array", maxItems: 3 },
			reference_audios: { type: "https_uri_array", maxItems: 3 },
		},
		rules: { imagesMutuallyExclusiveWithReferences: true },
	},
	"seedance-2.5": {
		kind: "video",
		imagesMax: 2,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
			},
			resolution: { type: "enum", values: ["480p", "720p", "1080p", "4K"] },
			duration: { type: "integer", min: 4, max: 30 },
			generate_audio: { type: "boolean" },
			output_format: { type: "enum", values: ["mp4", "mov"] },
			return_last_frame: { type: "boolean" },
			seed: { type: "integer", min: -1, max: 4294967295 },
			task_type: { type: "enum", values: ["auto", "reference", "edit", "extend"] },
			draft: { type: "boolean" },
			draft_task_id: { type: "pattern", pattern: /^task_[0-9A-Za-z]{32}$/ },
			reference_images: { type: "https_uri_array", maxItems: 30 },
			reference_videos: { type: "https_uri_array", maxItems: 10 },
			reference_audios: { type: "https_uri_array", maxItems: 10 },
		},
		rules: { imagesMutuallyExclusiveWithReferences: true },
	},
	"veo-3.1": {
		kind: "video",
		imagesMax: 2,
		fields: {
			aspect_ratio: { type: "enum", values: ["16:9", "9:16", "auto"] },
			resolution: { type: "enum", values: ["720p", "1080p", "4K"] },
			quality: { type: "enum", values: ["quality", "fast", "lite"] },
			enable_translation: { type: "boolean" },
			watermark: { type: "string" },
			reference_images: { type: "https_uri_array", maxItems: 3 },
		},
		rules: { imagesMutuallyExclusiveWithReferences: true },
	},
	"kling-v3": {
		kind: "video",
		imagesMax: 2,
		fields: {
			aspect_ratio: { type: "enum", values: ["16:9", "9:16", "1:1"] },
			resolution: { type: "enum", values: ["std", "pro"] },
			duration: { type: "integer", min: 3, max: 15 },
			sound: { type: "boolean" },
			multi_shots: { type: "boolean" },
			elements: { type: "array", maxItems: 3 },
			multi_prompt: { type: "array", maxItems: 5 },
		},
	},
	"kling-v4": {
		kind: "video",
		imagesMax: 10,
		fields: {
			aspect_ratio: { type: "enum", values: ["16:9", "9:16", "1:1", "21:9"] },
			resolution: { type: "enum", values: ["720p", "1080p"] },
			duration: { type: "integer", min: 3, max: 30 },
			keep_original_sound: { type: "boolean" },
			elements: { type: "array", maxItems: 7 },
			reference_images: { type: "https_uri_array", maxItems: 10 },
			reference_videos: { type: "https_uri_array", maxItems: 5 },
			reference_audios: { type: "https_uri_array", maxItems: 3 },
		},
		rules: {
			imagesMutuallyExclusiveWithReferences: true,
			forbidAspectRatioWithImages: true,
			forbidElementsWithImages: true,
			maxImagesRelativeToDuration: 1,
		},
	},
	"minimax-h3": {
		kind: "video",
		imagesMax: 2,
		fields: {
			aspect_ratio: {
				type: "enum",
				values: ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
			},
			resolution: { type: "enum", values: ["480p", "768p", "1080p", "2K"] },
			duration: { type: "integer", min: 4, max: 30 },
			reference_images: { type: "https_uri_array", maxItems: 9 },
			reference_videos: { type: "https_uri_array", maxItems: 3 },
			reference_audios: { type: "https_uri_array", maxItems: 3 },
		},
		rules: {
			imagesMutuallyExclusiveWithReferences: true,
			maxDurationByResolution: { "2K": 15 },
		},
	},
});

export const KNOWN_BEATAPI_MODELS = new Set(Object.keys(MODEL_SPECS));

const PRE_SUBMIT_NETWORK_CODES = new Set([
	"ENOTFOUND",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
]);

const UNCERTAIN_TRANSPORT_CODES = new Set([
	"ETIMEDOUT",
	"ECONNRESET",
	"EPIPE",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_SOCKET",
]);

const PRE_SUBMIT_MESSAGE_PATTERN =
	/\b(ENOTFOUND|EAI_AGAIN|NXDOMAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|nodename nor servname|Temporary failure in name resolution)\b/i;

const UNCERTAIN_MESSAGE_PATTERN =
	/\b(ETIMEDOUT|ECONNRESET|timed out|socket hang up)\b/i;

const REFERENCE_FIELDS = [
	"reference_images",
	"reference_videos",
	"reference_audios",
];

export class UncertainFallbackError extends Error {
	constructor(message, { cause, classification = "uncertain_submission" } = {}) {
		super(message, { cause });
		this.name = "UncertainFallbackError";
		this.classification = classification;
	}
}

function isPrivateOrLocalHostname(hostname) {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		host === "localhost" ||
		host === "::1" ||
		host === "0.0.0.0" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return true;
	}
	if (/^127\./.test(host) || /^10\./.test(host) || /^0\./.test(host)) {
		return true;
	}
	if (/^169\.254\./.test(host) || /^192\.168\./.test(host)) {
		return true;
	}
	const match172 = /^172\.(\d+)\./.exec(host);
	if (match172) {
		const second = Number(match172[1]);
		if (second >= 16 && second <= 31) {
			return true;
		}
	}
	if (/^(fc|fd|fe80)/i.test(host) && host.includes(":")) {
		return true;
	}
	return false;
}

function validateHttpsUri(value, fieldName, { maxLength, requirePublicHost = false } = {}) {
	if (typeof value !== "string") {
		throw new TypeError(`${fieldName} must be an https:// URL string.`);
	}
	const trimmed = value.trim();
	if (!trimmed || !trimmed.startsWith("https://")) {
		throw new TypeError(`${fieldName} must start with "https://".`);
	}
	if (maxLength !== undefined && trimmed.length > maxLength) {
		throw new TypeError(`${fieldName} must be at most ${maxLength} characters.`);
	}
	let parsed;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new TypeError(`${fieldName} is not a valid URL.`);
	}
	if (parsed.protocol !== "https:" || !parsed.hostname) {
		throw new TypeError(`${fieldName} must be a valid https:// URL.`);
	}
	if (requirePublicHost && isPrivateOrLocalHostname(parsed.hostname)) {
		throw new TypeError(
			`${fieldName} must be a public https:// URL (local/private hosts are not allowed).`,
		);
	}
	return trimmed;
}

function validateHttpsUriArray(value, fieldName, maxItems) {
	if (!Array.isArray(value)) {
		throw new TypeError(`${fieldName} must be an array of https:// URLs.`);
	}
	if (value.length < 1 || value.length > maxItems) {
		throw new TypeError(
			`${fieldName} must contain between 1 and ${maxItems} https:// URLs (got ${value.length}).`,
		);
	}
	return value.map((item, index) =>
		validateHttpsUri(item, `${fieldName}[${index}]`),
	);
}

function normalizeImages(source, maxItems) {
	const provided = [];
	if (source.images !== undefined && source.images !== null) {
		provided.push("images");
	}
	if (source.image_urls !== undefined && source.image_urls !== null) {
		provided.push("image_urls");
	}
	if (source.image_url !== undefined && source.image_url !== null && source.image_url !== "") {
		provided.push("image_url");
	}
	if (provided.length > 1) {
		throw new TypeError(
			`Provide only one image input field (${provided.join(", ")} were all set).`,
		);
	}
	if (provided.length === 0) {
		return [];
	}

	const key = provided[0];
	if (key === "image_url") {
		return [validateHttpsUri(source.image_url, "image_url")];
	}
	return validateHttpsUriArray(source[key], key, maxItems);
}

function validateField(model, key, value, rule) {
	if (rule.type === "enum") {
		if (typeof value !== "string" || !rule.values.includes(value)) {
			throw new TypeError(
				`Invalid ${key} "${String(value)}" for model "${model}". Allowed values: ${rule.values.join(", ")}.`,
			);
		}
		return value;
	}
	if (rule.type === "integer") {
		if (typeof value !== "number" || !Number.isInteger(value)) {
			throw new TypeError(
				`${key} for model "${model}" must be an integer (got ${JSON.stringify(value)}).`,
			);
		}
		if (value < rule.min || value > rule.max) {
			throw new RangeError(
				`${key} for model "${model}" must be between ${rule.min} and ${rule.max} (got ${value}).`,
			);
		}
		return value;
	}
	if (rule.type === "boolean") {
		if (typeof value !== "boolean") {
			throw new TypeError(
				`${key} for model "${model}" must be a boolean (got ${JSON.stringify(value)}).`,
			);
		}
		return value;
	}
	if (rule.type === "string") {
		if (typeof value !== "string") {
			throw new TypeError(`${key} for model "${model}" must be a string.`);
		}
		return value;
	}
	if (rule.type === "pattern") {
		if (typeof value !== "string" || !rule.pattern.test(value)) {
			throw new TypeError(
				`Invalid ${key} "${String(value)}" for model "${model}".`,
			);
		}
		return value;
	}
	if (rule.type === "https_uri_array") {
		return validateHttpsUriArray(value, key, rule.maxItems);
	}
	if (rule.type === "array") {
		if (!Array.isArray(value) || value.length < 1 || value.length > rule.maxItems) {
			throw new TypeError(
				`${key} for model "${model}" must be an array with 1 to ${rule.maxItems} items.`,
			);
		}
		return value;
	}
	return value;
}

/**
 * Translate a Kie.ai Market job payload (flat or `{ model, input, callBackUrl }`)
 * into a strict BeatAPI `/v1/images/tasks` or `/v1/videos/tasks` request body.
 *
 * Security & contract rules:
 * - Never silently rewrites unknown model IDs or accepts cross-kind mismatches.
 * - Never auto-copies Kie.ai `callBackUrl` to BeatAPI `callback_url`; pass an
 *   explicit `beatapiCallbackUrl` registered with `POST /v1/webhooks` instead.
 * - Rejects unsupported explicit fields and model-specific rule conflicts.
 */
export function mapKieInputToBeatAPI(
	kieJob,
	{ kind = "video", beatapiModel, beatapiCallbackUrl } = {},
) {
	if (kind !== "image" && kind !== "video") {
		throw new TypeError(`Unsupported kind "${kind}". Use "image" or "video".`);
	}

	const hasNestedInput =
		kieJob && typeof kieJob.input === "object" && kieJob.input !== null;
	const input = hasNestedInput ? kieJob.input : kieJob || {};

	const rawModel =
		beatapiModel !== undefined && beatapiModel !== null && beatapiModel !== ""
			? beatapiModel
			: kieJob?.model !== undefined && kieJob?.model !== null && kieJob?.model !== ""
				? kieJob.model
				: DEFAULT_MODELS[kind];

	if (typeof rawModel !== "string" || !Object.prototype.hasOwnProperty.call(MODEL_SPECS, rawModel)) {
		throw new TypeError(
			`Unknown BeatAPI model "${String(rawModel)}". Pass an explicit verified beatapiModel (${Array.from(KNOWN_BEATAPI_MODELS).join(", ")}), or inspect GET /v1/media/models.`,
		);
	}

	const spec = MODEL_SPECS[rawModel];
	if (spec.kind !== kind) {
		throw new TypeError(
			`Model "${rawModel}" is a ${spec.kind} model and cannot be submitted with kind="${kind}".`,
		);
	}

	const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
	if (!prompt) {
		throw new TypeError("prompt is required.");
	}
	if (prompt.length > 5000) {
		throw new RangeError("prompt must be at most 5000 characters.");
	}

	const body = { model: rawModel, prompt };

	const images = normalizeImages(input, spec.imagesMax);
	if (images.length > 0) {
		body.images = images;
	}

	if (input.callback_url !== undefined && input.callback_url !== null && input.callback_url !== "") {
		throw new TypeError(
			"Do not pass callback_url inside kieJob; register an endpoint via POST /v1/webhooks and pass beatapiCallbackUrl explicitly, or omit it to use polling.",
		);
	}

	const ignoredWrapperKeys = hasNestedInput
		? new Set(["prompt", "images", "image_urls", "image_url", "callback_url"])
		: new Set(["model", "input", "callBackUrl", "prompt", "images", "image_urls", "image_url", "callback_url"]);

	for (const [key, value] of Object.entries(input)) {
		if (value === undefined || value === null || ignoredWrapperKeys.has(key)) {
			continue;
		}
		const fieldRule = spec.fields[key];
		if (!fieldRule) {
			throw new TypeError(
				`Field "${key}" is not supported by model "${rawModel}".`,
			);
		}
		body[key] = validateField(rawModel, key, value, fieldRule);
	}

	// Enforce cross-field x-beatapi-rules
	const rules = spec.rules || {};
	if (
		rules.sizeReplacesResolutionAndAspectRatio &&
		body.size !== undefined &&
		(body.resolution !== undefined || body.aspect_ratio !== undefined)
	) {
		throw new TypeError(
			`Model "${rawModel}" cannot combine "size" with "resolution" or "aspect_ratio".`,
		);
	}

	if (
		rules.imagesMutuallyExclusiveWithReferences &&
		body.images !== undefined &&
		REFERENCE_FIELDS.some((field) => body[field] !== undefined)
	) {
		throw new TypeError(
			`Model "${rawModel}" cannot combine "images" with reference_images/reference_videos/reference_audios.`,
		);
	}

	if (rules.forbidAspectRatioWithImages && body.images !== undefined && body.aspect_ratio !== undefined) {
		throw new TypeError(
			`Model "${rawModel}" does not allow "aspect_ratio" when "images" is provided (the output inherits the first frame's aspect ratio).`,
		);
	}

	if (rules.forbidElementsWithImages && body.images !== undefined && body.elements !== undefined) {
		throw new TypeError(
			`Model "${rawModel}" does not allow "elements" when "images" is provided.`,
		);
	}

	if (
		rules.maxImagesRelativeToDuration !== undefined &&
		body.images !== undefined &&
		body.duration !== undefined &&
		body.images.length > body.duration + rules.maxImagesRelativeToDuration
	) {
		throw new RangeError(
			`Model "${rawModel}" allows at most duration + ${rules.maxImagesRelativeToDuration} images (got ${body.images.length} images for duration=${body.duration}).`,
		);
	}

	if (
		rules.maxDurationByResolution &&
		body.resolution !== undefined &&
		body.duration !== undefined
	) {
		const maxForResolution = rules.maxDurationByResolution[body.resolution];
		if (maxForResolution !== undefined && body.duration > maxForResolution) {
			throw new RangeError(
				`Model "${rawModel}" at resolution "${body.resolution}" supports duration up to ${maxForResolution}s (got ${body.duration}s).`,
			);
		}
	}

	// Only attach callback_url when explicitly provided as a BeatAPI-registered HTTPS URL.
	if (beatapiCallbackUrl !== undefined && beatapiCallbackUrl !== null && beatapiCallbackUrl !== "") {
		body.callback_url = validateHttpsUri(beatapiCallbackUrl, "beatapiCallbackUrl", {
			maxLength: 2048,
			requirePublicHost: true,
		});
	}

	return {
		endpoint: kind === "image" ? "/v1/images/tasks" : "/v1/videos/tasks",
		body,
	};
}

export function extractOutputUrl(task) {
	return task?.output?.url || task?.output?.media?.[0]?.url || null;
}

function getHttpStatus(error) {
	if (!error || typeof error !== "object") return null;
	for (const candidate of [error.status, error.statusCode, error.response?.status]) {
		if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 100) {
			return candidate;
		}
	}
	return null;
}

/**
 * Classify a primary-provider error to prevent duplicate paid submissions:
 * - "pre_submit_network": proven DNS/connection refusal before upstream receipt -> safe to fail over.
 * - "accepted_upstream": upstream already returned a taskId -> stay on primary and poll.
 * - "uncertain_submission": 5xx, read timeout, or connection reset -> ambiguous receipt; do NOT
 *   auto-submit a second paid job unless the caller explicitly opts in.
 * - "non_retryable": 4xx (even if message mentions "network error"), AbortError, or local validation error.
 */
export function classifyPrimaryFailure(error) {
	if (!error || typeof error !== "object") {
		return "non_retryable";
	}

	if (
		(typeof error.taskId === "string" && error.taskId.trim()) ||
		(typeof error.task_id === "string" && error.task_id.trim())
	) {
		return "accepted_upstream";
	}

	if (
		error.name === "AbortError" ||
		error.code === "ABORT_ERR" ||
		error.cause?.name === "AbortError" ||
		error.cause?.code === "ABORT_ERR" ||
		error.aborted === true
	) {
		return "non_retryable";
	}

	// Always check HTTP status before inspecting error message text.
	const status = getHttpStatus(error);
	if (status !== null) {
		if (status >= 500 && status < 600) {
			return "uncertain_submission";
		}
		return "non_retryable";
	}

	const codes = [error.code, error.cause?.code].filter(Boolean);
	if (codes.some((code) => PRE_SUBMIT_NETWORK_CODES.has(code))) {
		return "pre_submit_network";
	}

	if (
		error.name === "TimeoutError" ||
		error.cause?.name === "TimeoutError" ||
		codes.some((code) => UNCERTAIN_TRANSPORT_CODES.has(code))
	) {
		return "uncertain_submission";
	}

	const message = `${error.message || ""} ${error.cause?.message || ""}`;
	if (PRE_SUBMIT_MESSAGE_PATTERN.test(message)) {
		return "pre_submit_network";
	}
	if (UNCERTAIN_MESSAGE_PATTERN.test(message)) {
		return "uncertain_submission";
	}

	return "non_retryable";
}

export function isPreSubmitNetworkFailure(error) {
	return classifyPrimaryFailure(error) === "pre_submit_network";
}

export function isNetworkOrDnsFailure(error) {
	return isPreSubmitNetworkFailure(error);
}

function generateIdempotencyKey() {
	if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
		return globalThis.crypto.randomUUID();
	}
	throw new Error(
		"Pass an explicit idempotencyKey in runtimes without globalThis.crypto.randomUUID().",
	);
}

/**
 * Serverless-safe multi-provider execution with duplicate-submission protection:
 * - Tries `primaryRunner` when supplied.
 * - Automatically falls back to BeatAPI ONLY on proven pre-submit DNS/connect failures.
 * - On uncertain outcomes (HTTP 5xx, read timeout, connection reset), throws
 *   `UncertainFallbackError` by default unless `allowUncertainFallback: true` is set.
 * - Never masks 4xx errors, caller cancellations (AbortError), or already-accepted task IDs.
 */
export async function runMediaTaskWithFallback({
	primaryRunner,
	kieJob,
	kind = "video",
	beatapiModel,
	beatapiCallbackUrl,
	beatapiClient,
	idempotencyKey = generateIdempotencyKey(),
	allowUncertainFallback = false,
	pollOptions = {},
}) {
	if (typeof primaryRunner === "function") {
		try {
			const primaryResult = await primaryRunner(kieJob);
			return { provider: "primary", result: primaryResult };
		} catch (error) {
			const classification = classifyPrimaryFailure(error);
			if (classification === "pre_submit_network") {
				// Safe to fail over: request never reached upstream.
			} else if (classification === "uncertain_submission") {
				if (!allowUncertainFallback) {
					throw new UncertainFallbackError(
						"Primary provider failed with an uncertain outcome (5xx/timeout/reset). " +
							"Reconcile with the primary provider before retrying, or pass allowUncertainFallback: true to accept duplicate-billing risk.",
						{ cause: error, classification },
					);
				}
			} else {
				throw error;
			}
		}
	}

	const client = beatapiClient || new BeatAPIClient();
	const { endpoint, body } = mapKieInputToBeatAPI(kieJob, {
		kind,
		beatapiModel,
		beatapiCallbackUrl,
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
				details: { taskId: task.id },
			},
		);
	}

	const outputUrl = extractOutputUrl(task);
	if (!outputUrl) {
		throw new BeatAPIError(
			`BeatAPI task ${task.id} succeeded without an output URL.`,
			{
				code: "missing_output_url",
				requestId: task.request_id,
				details: { taskId: task.id },
			},
		);
	}

	return {
		provider: "beatapi",
		endpoint,
		task,
		outputUrl,
	};
}

function parseIntegerEnv(name, raw) {
	if (raw === undefined || raw === "") return undefined;
	if (!/^-?\d+$/.test(raw.trim())) {
		throw new TypeError(`${name} must be an integer (got "${raw}").`);
	}
	return Number.parseInt(raw.trim(), 10);
}

function parseBooleanEnv(name, raw) {
	if (raw === undefined || raw === "") return undefined;
	const lowered = raw.trim().toLowerCase();
	if (lowered === "true") return true;
	if (lowered === "false") return false;
	throw new TypeError(`${name} must be "true" or "false" (got "${raw}").`);
}

function parseCliArgs(argv) {
	let kind = process.env.BEATAPI_TASK_KIND || "video";
	let dryRun = false;
	let model = process.env.BEATAPI_MODEL || undefined;
	let allowUncertainFallback = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--allow-uncertain-fallback") {
			allowUncertainFallback = true;
		} else if (arg === "--kind" && argv[i + 1]) {
			kind = argv[i + 1];
			i += 1;
		} else if (arg === "--model" && argv[i + 1]) {
			model = argv[i + 1];
			i += 1;
		}
	}

	return { kind, dryRun, model, allowUncertainFallback };
}

async function main() {
	const { kind, dryRun, model, allowUncertainFallback } = parseCliArgs(
		process.argv.slice(2),
	);

	// Send only required model + prompt by default so every whitelisted model uses
	// its own valid server defaults instead of hardcoded 720p/2K/output_format values.
	const input = {
		prompt:
			process.env.BEATAPI_PROMPT ||
			(kind === "image"
				? "Editorial product photograph on a warm stone pedestal."
				: "A cinematic tracking shot through a rain-lit night market."),
	};

	if (process.env.BEATAPI_IMAGE_URL) {
		input.image_url = process.env.BEATAPI_IMAGE_URL;
	}
	if (process.env.BEATAPI_ASPECT_RATIO) {
		input.aspect_ratio = process.env.BEATAPI_ASPECT_RATIO;
	}
	if (process.env.BEATAPI_RESOLUTION) {
		input.resolution = process.env.BEATAPI_RESOLUTION;
	}
	const duration = parseIntegerEnv("BEATAPI_DURATION", process.env.BEATAPI_DURATION);
	if (duration !== undefined) {
		input.duration = duration;
	}
	if (process.env.BEATAPI_OUTPUT_FORMAT) {
		input.output_format = process.env.BEATAPI_OUTPUT_FORMAT;
	}
	const generateAudio = parseBooleanEnv(
		"BEATAPI_GENERATE_AUDIO",
		process.env.BEATAPI_GENERATE_AUDIO,
	);
	if (generateAudio !== undefined) {
		input.generate_audio = generateAudio;
	}
	if (process.env.BEATAPI_QUALITY) {
		input.quality = process.env.BEATAPI_QUALITY;
	}
	const sound = parseBooleanEnv("BEATAPI_SOUND", process.env.BEATAPI_SOUND);
	if (sound !== undefined) {
		input.sound = sound;
	}
	if (process.env.BEATAPI_BACKGROUND) {
		input.background = process.env.BEATAPI_BACKGROUND;
	}

	const kieJob = {
		model: process.env.KIE_MODEL || undefined,
		input,
	};
	const beatapiCallbackUrl = process.env.BEATAPI_CALLBACK_URL || undefined;

	const mapped = mapKieInputToBeatAPI(kieJob, {
		kind,
		beatapiModel: model,
		beatapiCallbackUrl,
	});

	if (dryRun) {
		console.log(JSON.stringify(mapped, null, 2));
		return;
	}

	const outcome = await runMediaTaskWithFallback({
		kieJob,
		kind,
		beatapiModel: model,
		beatapiCallbackUrl,
		allowUncertainFallback,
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

async function runCliIfEntrypoint() {
	if (
		typeof process === "undefined" ||
		!Array.isArray(process.argv) ||
		!process.argv[1]
	) {
		return;
	}
	const { pathToFileURL } = await import("node:url");
	if (pathToFileURL(process.argv[1]).href === import.meta.url) {
		main().catch((error) => {
			if (error instanceof BeatAPIError) {
				console.error(
					`[${error.status || "task"}] ${error.code || "error"}: ${error.message} (${error.requestId || "no request id"})`,
				);
			} else {
				console.error(error);
			}
			process.exitCode = 1;
		});
	}
}

void runCliIfEntrypoint();
