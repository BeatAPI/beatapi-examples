import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import test from "node:test";
import { promisify } from "node:util";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import {
	MODEL_SPECS,
	UncertainFallbackError,
	classifyPrimaryFailure,
	extractOutputUrl,
	isNetworkOrDnsFailure,
	isPreSubmitNetworkFailure,
	mapKieInputToBeatAPI,
	runMediaTaskWithFallback,
} from "../examples/node/kie-ai-fallback.mjs";
import { BeatAPIClient, BeatAPIError } from "../examples/node/lib/beatapi.mjs";

const execFileAsync = promisify(execFile);

const contract = parseYaml(await readFile("openapi/beatapi.yaml", "utf8"));
const ajv = new Ajv2020({
	allErrors: true,
	allowUnionTypes: true,
	strict: false,
});
addFormats(ajv);

function validatorFor(schemaName) {
	return ajv.compile({
		$schema: "https://json-schema.org/draft/2020-12/schema",
		components: contract.components,
		$ref: `#/components/schemas/${schemaName}`,
	});
}

const validateImageRequest = validatorFor("ImageGenerationTaskCreateRequest");
const validateVideoRequest = validatorFor("VideoGenerationTaskCreateRequest");

function assertOpenAPIValid(kind, body) {
	const validate = kind === "image" ? validateImageRequest : validateVideoRequest;
	assert.equal(
		validate(body),
		true,
		`OpenAPI validation failed for ${body.model}: ${ajv.errorsText(validate.errors, { separator: "\n" })}`,
	);
}

function jsonResponse(status, body) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("all 12 whitelisted models produce OpenAPI-valid default requests via mapper and CLI --dry-run", async () => {
	const entries = Object.entries(MODEL_SPECS);
	assert.equal(entries.length, 12);

	for (const [model, spec] of entries) {
		const mapped = mapKieInputToBeatAPI(
			{
				model,
				input: { prompt: `Default test prompt for ${model}.` },
			},
			{ kind: spec.kind },
		);
		assert.equal(
			mapped.endpoint,
			spec.kind === "image" ? "/v1/images/tasks" : "/v1/videos/tasks",
		);
		assert.deepEqual(Object.keys(mapped.body).sort(), ["model", "prompt"]);
		assertOpenAPIValid(spec.kind, mapped.body);

		const { stdout } = await execFileAsync(
			process.execPath,
			[
				"examples/node/kie-ai-fallback.mjs",
				"--dry-run",
				"--kind",
				spec.kind,
				"--model",
				model,
			],
			{ env: { PATH: process.env.PATH } },
		);
		const cliOutput = JSON.parse(stdout);
		assert.equal(cliOutput.endpoint, mapped.endpoint);
		assert.equal(cliOutput.body.model, model);
		assertOpenAPIValid(spec.kind, cliOutput.body);
	}
});

test("preserves model-specific fields and enforces strict validation & x-beatapi-rules", () => {
	const seedance = mapKieInputToBeatAPI(
		{
			model: "seedance-2.5",
			callBackUrl: "https://kie-legacy.example.com/hook",
			input: {
				prompt: "A cinematic tracking shot through a rain-lit night market.",
				image_url: "https://cdn.beatapi.io/samples/smart-bottle.png",
				aspect_ratio: "16:9",
				resolution: "720p",
				duration: 5,
				generate_audio: true,
			},
		},
		{
			kind: "video",
			beatapiCallbackUrl: "https://webhooks.example.com/beatapi",
		},
	);
	assert.equal(seedance.endpoint, "/v1/videos/tasks");
	assert.equal(seedance.body.resolution, "720p");
	assert.equal(seedance.body.generate_audio, true);
	assert.equal(seedance.body.callback_url, "https://webhooks.example.com/beatapi");
	assertOpenAPIValid("video", seedance.body);

	// Live /v1/media/models also supports 4K on seedance-2.5
	const seedance4k = mapKieInputToBeatAPI(
		{
			model: "seedance-2.5",
			input: { prompt: "Aerial skyline at dusk.", resolution: "4K", duration: 5 },
		},
		{ kind: "video" },
	);
	assert.equal(seedance4k.body.resolution, "4K");

	const veo = mapKieInputToBeatAPI(
		{
			model: "kie-veo-3-1",
			input: {
				prompt: "A quiet coastal village at sunrise.",
				aspect_ratio: "16:9",
				resolution: "1080p",
				quality: "quality",
			},
		},
		{ kind: "video", beatapiModel: "veo-3.1" },
	);
	assert.equal(veo.body.quality, "quality");
	assertOpenAPIValid("video", veo.body);

	const klingV3 = mapKieInputToBeatAPI(
		{
			model: "kling-v3",
			input: {
				prompt: "Neon street drone shot.",
				resolution: "pro",
				duration: 6,
				sound: true,
			},
		},
		{ kind: "video" },
	);
	assert.equal(klingV3.body.sound, true);
	assert.equal(klingV3.body.resolution, "pro");
	assertOpenAPIValid("video", klingV3.body);

	const gptImage = mapKieInputToBeatAPI(
		{
			model: "gpt-image-2",
			input: {
				prompt: "Minimalist glass bottle sticker.",
				background: "transparent",
				resolution: "2K",
			},
		},
		{ kind: "image" },
	);
	assert.equal(gptImage.body.background, "transparent");
	assertOpenAPIValid("image", gptImage.body);

	const klingV4WithImage = mapKieInputToBeatAPI(
		{
			model: "kling-v4",
			input: {
				prompt: "Smooth dolly forward.",
				image_url: "https://cdn.beatapi.io/samples/smart-bottle.png",
				duration: 5,
			},
		},
		{ kind: "video" },
	);
	assert.equal(klingV4WithImage.body.aspect_ratio, undefined);
	assertOpenAPIValid("video", klingV4WithImage.body);

	const h32kValid = mapKieInputToBeatAPI(
		{
			model: "minimax-h3",
			input: { prompt: "Desert sunrise.", resolution: "2K", duration: 15 },
		},
		{ kind: "video" },
	);
	assert.equal(h32kValid.body.duration, 15);
	assertOpenAPIValid("video", h32kValid.body);
});

test("rejects unknown models, cross-kind mismatches, invalid fields, bad durations/images, and rule conflicts", () => {
	// Unknown model ID is never silently rewritten
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "made-up-kie-model", input: { prompt: "test" } },
				{ kind: "video" },
			),
		/Unknown BeatAPI model/,
	);

	// Cross-kind mismatch
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "nano-banana-2", input: { prompt: "test" } },
				{ kind: "video" },
			),
		/cannot be submitted with kind="video"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "seedance-2.5", input: { prompt: "test" } },
				{ kind: "image" },
			),
		/cannot be submitted with kind="image"/,
	);

	// Unsupported explicit fields rejected rather than silently dropped
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "veo-3.1", input: { prompt: "test", duration: 8 } },
				{ kind: "video" },
			),
		/Field "duration" is not supported by model "veo-3\.1"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "seedream-5-lite", input: { prompt: "test", output_format: "png" } },
				{ kind: "image" },
			),
		/Field "output_format" is not supported by model "seedream-5-lite"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "kling-v3", input: { prompt: "test", resolution: "720p" } },
				{ kind: "video" },
			),
		/Invalid resolution "720p" for model "kling-v3"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "minimax-h3", input: { prompt: "test", resolution: "720p" } },
				{ kind: "video" },
			),
		/Invalid resolution "720p" for model "minimax-h3"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "nano-banana", input: { prompt: "test", resolution: "2K" } },
				{ kind: "image" },
			),
		/Invalid resolution "2K" for model "nano-banana"/,
	);

	// Strict duration checks (booleans, floats, strings, out-of-range, H3 2K > 15s)
	for (const badDuration of [true, false, 4.5, "", "5", 0, 31]) {
		assert.throws(
			() =>
				mapKieInputToBeatAPI(
					{ model: "seedance-2.5", input: { prompt: "test", duration: badDuration } },
					{ kind: "video" },
				),
			/duration/,
		);
	}
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "minimax-h3",
					input: { prompt: "test", resolution: "2K", duration: 16 },
				},
				{ kind: "video" },
			),
		/supports duration up to 15s/,
	);

	// kling-v4 rule: aspect_ratio cannot be sent with images
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "kling-v4",
					input: {
						prompt: "test",
						image_url: "https://cdn.beatapi.io/samples/smart-bottle.png",
						aspect_ratio: "16:9",
					},
				},
				{ kind: "video" },
			),
		/does not allow "aspect_ratio" when "images" is provided/,
	);

	// Strict images validation
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "seedance-2.5", input: { prompt: "test", image_url: "http://example.com/a.png" } },
				{ kind: "video" },
			),
		/https:\/\//,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "seedance-2.5",
					input: {
						prompt: "test",
						images: [
							"https://example.com/1.png",
							"https://example.com/2.png",
							"https://example.com/3.png",
						],
					},
				},
				{ kind: "video" },
			),
		/between 1 and 2/,
	);
});

test("does not auto-copy Kie callBackUrl and validates explicit beatapiCallbackUrl", () => {
	const omitted = mapKieInputToBeatAPI(
		{
			model: "seedance-2.5",
			callBackUrl: "https://kie-webhook.example.com/callback",
			input: { prompt: "Night market." },
		},
		{ kind: "video" },
	);
	assert.equal(omitted.body.callback_url, undefined);

	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "seedance-2.5",
					input: {
						prompt: "Night market.",
						callback_url: "https://unregistered.example.com/hook",
					},
				},
				{ kind: "video" },
			),
		/Do not pass callback_url inside kieJob/,
	);

	for (const badUrl of [
		"http://example.com/hook",
		"https://localhost/hook",
		"https://127.0.0.1/hook",
		`https://example.com/${"a".repeat(2040)}`,
	]) {
		assert.throws(
			() =>
				mapKieInputToBeatAPI(
					{ model: "seedance-2.5", input: { prompt: "Night market." } },
					{ kind: "video", beatapiCallbackUrl: badUrl },
				),
			/beatapiCallbackUrl/,
		);
	}
});

test("falls back to BeatAPI only on proven pre-submit network failures (ENOTFOUND / ECONNREFUSED)", async () => {
	const requests = [];
	const statuses = ["queued", "succeeded"];
	const client = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async (url, init) => {
			requests.push({
				url,
				method: init.method,
				body: init.body ? JSON.parse(init.body) : null,
				idempotencyKey: init.headers["idempotency-key"],
			});
			if (init.method === "POST") {
				return jsonResponse(201, {
					data: { id: "task_fallback_1", status: "queued" },
				});
			}
			const status = statuses.shift();
			return jsonResponse(200, {
				data: {
					id: "task_fallback_1",
					status,
					output:
						status === "succeeded"
							? {
									url: "https://media.example.com/outputs/task_fallback_1.mp4",
									media: [
										{
											type: "video",
											url: "https://media.example.com/outputs/task_fallback_1.mp4",
											mime_type: "video/mp4",
										},
									],
								}
							: null,
				},
			});
		},
		sleep: async () => {},
		random: () => 0,
	});

	const dnsError = new TypeError("fetch failed", {
		cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.kie.ai"), {
			code: "ENOTFOUND",
		}),
	});
	assert.equal(classifyPrimaryFailure(dnsError), "pre_submit_network");
	assert.equal(isPreSubmitNetworkFailure(dnsError), true);
	assert.equal(isNetworkOrDnsFailure(dnsError), true);

	const outcome = await runMediaTaskWithFallback({
		submitPrimary: async () => {
			throw dnsError;
		},
		pollPrimary: async () => {
			throw new Error("pollPrimary must not be called when submitPrimary fails");
		},
		kieJob: {
			model: "seedance-2.5",
			input: { prompt: "A cinematic tracking shot through a rain-lit night market." },
		},
		kind: "video",
		beatapiClient: client,
		idempotencyKey: "fallback-idem-1",
		pollOptions: { intervalMs: 1, maxAttempts: 5 },
	});

	assert.equal(outcome.provider, "beatapi");
	assert.equal(
		outcome.outputUrl,
		"https://media.example.com/outputs/task_fallback_1.mp4",
	);
	assert.equal(requests[0].url, "https://api.beatapi.io/v1/videos/tasks");
	assert.equal(requests[0].idempotencyKey, "fallback-idem-1");
	assert.equal(requests[1].url, "https://api.beatapi.io/v1/tasks/task_fallback_1");
});

test("R1 legacy single-callback primaryRunner blocks unphased DNS errors by default and only fails over when phase='pre_submit'", async () => {
	let beatapiCreates = 0;
	const client = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async (_url, init) => {
			if (init.method === "POST") {
				beatapiCreates += 1;
				return jsonResponse(201, { data: { id: "task_legacy_1", status: "queued" } });
			}
			return jsonResponse(200, {
				data: {
					id: "task_legacy_1",
					status: "succeeded",
					output: { url: "https://media.example.com/legacy.mp4" },
				},
			});
		},
		sleep: async () => {},
		random: () => 0,
	});

	// 1) Legacy primaryRunner accepts upstream then hits an unphased raw DNS error -> 0 BeatAPI creates
	let primaryAccepted = 0;
	const unphasedDnsError = new TypeError("fetch failed", {
		cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.kie.ai"), {
			code: "ENOTFOUND",
		}),
	});
	await assert.rejects(
		() =>
			runMediaTaskWithFallback({
				primaryRunner: async () => {
					primaryAccepted += 1;
					throw unphasedDnsError;
				},
				kieJob: { model: "seedance-2.5", input: { prompt: "Night market." } },
				beatapiClient: client,
			}),
		UncertainFallbackError,
	);
	assert.equal(primaryAccepted, 1);
	assert.equal(beatapiCreates, 0);

	// 2) Legacy primaryRunner explicitly marks phase: 'pre_submit' + real DNS code -> 1 BeatAPI create
	const explicitPreSubmitDns = Object.assign(
		new TypeError("fetch failed", {
			cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.kie.ai"), {
				code: "ENOTFOUND",
			}),
		}),
		{ phase: "pre_submit" },
	);
	const outcome = await runMediaTaskWithFallback({
		primaryRunner: async () => {
			throw explicitPreSubmitDns;
		},
		kieJob: { model: "seedance-2.5", input: { prompt: "Night market." } },
		beatapiClient: client,
		pollOptions: { intervalMs: 1, maxAttempts: 3 },
	});
	assert.equal(outcome.provider, "beatapi");
	assert.equal(outcome.outputUrl, "https://media.example.com/legacy.mp4");
	assert.equal(beatapiCreates, 1);
});

test("never fails over on 4xx (even with 'network error' text), AbortError, or accepted upstream taskId", async () => {
	const neverCalledClient = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async () => {
			throw new Error("BeatAPI must not be called");
		},
	});

	const tricky400 = Object.assign(new Error("network error: invalid prompt"), {
		status: 400,
	});
	const rateLimited429 = Object.assign(new Error("Too Many Requests"), {
		status: 429,
	});
	const abortError = Object.assign(new Error("The operation was aborted"), {
		name: "AbortError",
	});
	const acceptedTaskError = Object.assign(new Error("Poll failed later"), {
		taskId: "kie_task_123",
	});

	assert.equal(classifyPrimaryFailure(tricky400), "non_retryable");
	assert.equal(isNetworkOrDnsFailure(tricky400), false);
	assert.equal(classifyPrimaryFailure(rateLimited429), "non_retryable");
	assert.equal(classifyPrimaryFailure(abortError), "non_retryable");
	assert.equal(classifyPrimaryFailure(acceptedTaskError), "accepted_upstream");

	for (const err of [tricky400, rateLimited429, abortError, acceptedTaskError]) {
		await assert.rejects(
			() =>
				runMediaTaskWithFallback({
					primaryRunner: async () => {
						throw err;
					},
					kieJob: { model: "seedance-2.5", input: { prompt: "test" } },
					beatapiClient: neverCalledClient,
					allowUncertainFallback: true,
				}),
			(thrown) => thrown === err,
		);
	}
});

test("blocks duplicate fallback on 5xx/timeout/ECONNRESET by default and allows explicit opt-in", async () => {
	let beatapiCalls = 0;
	const client = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async (_url, init) => {
			beatapiCalls += 1;
			if (init.method === "POST") {
				return jsonResponse(201, { data: { id: "task_optin_1", status: "queued" } });
			}
			return jsonResponse(200, {
				data: {
					id: "task_optin_1",
					status: "succeeded",
					output: { url: "https://media.example.com/optin.mp4" },
				},
			});
		},
		sleep: async () => {},
		random: () => 0,
	});

	const server502 = Object.assign(new Error("Bad Gateway"), { status: 502 });
	const readTimeout = Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
	const connReset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

	for (const err of [server502, readTimeout, connReset]) {
		assert.equal(classifyPrimaryFailure(err), "uncertain_submission");
		assert.equal(isPreSubmitNetworkFailure(err), false);

		await assert.rejects(
			() =>
				runMediaTaskWithFallback({
					primaryRunner: async () => {
						throw err;
					},
					kieJob: { model: "seedance-2.5", input: { prompt: "test" } },
					beatapiClient: client,
				}),
			(thrown) => {
				assert.ok(thrown instanceof UncertainFallbackError);
				assert.equal(thrown.cause, err);
				return true;
			},
		);
	}
	assert.equal(beatapiCalls, 0);

	// Explicit opt-in permits failover on uncertain 5xx
	const outcome = await runMediaTaskWithFallback({
		primaryRunner: async () => {
			throw server502;
		},
		kieJob: { model: "seedance-2.5", input: { prompt: "test" } },
		beatapiClient: client,
		allowUncertainFallback: true,
		pollOptions: { intervalMs: 1, maxAttempts: 3 },
	});
	assert.equal(outcome.provider, "beatapi");
	assert.equal(outcome.outputUrl, "https://media.example.com/optin.mp4");
	assert.equal(beatapiCalls, 2);
});

test("BeatAPIClient rejects non-JSON 2xx, preserves status on non-JSON 5xx, and respects poll_after_seconds & deadline", async () => {
	const html200Client = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async () =>
			new Response("<html>ok</html>", {
				status: 200,
				headers: { "content-type": "text/html" },
			}),
	});
	await assert.rejects(
		() => html200Client.getTask("task_1"),
		(err) => {
			assert.ok(err instanceof BeatAPIError);
			assert.equal(err.status, 200);
			assert.equal(err.code, "invalid_response");
			return true;
		},
	);

	const html502Client = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async () =>
			new Response("<html>502 Bad Gateway</html>", {
				status: 502,
				headers: { "content-type": "text/html" },
			}),
	});
	await assert.rejects(
		() => html502Client.getTask("task_1"),
		(err) => {
			assert.ok(err instanceof BeatAPIError);
			assert.equal(err.status, 502);
			assert.match(err.message, /502/);
			return true;
		},
	);

	// poll_after_seconds + overall timeoutMs deadline
	const sleeps = [];
	let currentNow = 1_000;
	const responses = [
		{ id: "task_poll", status: "processing", poll_after_seconds: 2 },
		{ id: "task_poll", status: "succeeded", output: { url: "https://media.example.com/ok.mp4" } },
	];
	const pollClient = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async () => jsonResponse(200, { data: responses.shift() }),
		sleep: async (ms) => {
			sleeps.push(ms);
			currentNow += ms;
		},
		random: () => 0,
		now: () => currentNow,
	});
	const done = await pollClient.waitForTask("task_poll", {
		intervalMs: 5_000,
		maxAttempts: 5,
		timeoutMs: 10_000,
	});
	assert.equal(done.status, "succeeded");
	assert.deepEqual(sleeps, [2000]);

	// Deadline exceeded
	let clock = 0;
	const slowClient = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async () =>
			jsonResponse(200, { data: { id: "task_slow", status: "processing" } }),
		sleep: async (ms) => {
			clock += ms;
		},
		random: () => 0,
		now: () => clock,
	});
	await assert.rejects(
		() =>
			slowClient.waitForTask("task_slow", {
				intervalMs: 500,
				maxAttempts: 10,
				timeoutMs: 1_000,
			}),
		/did not finish within 1000ms/,
	);
});

test("extractOutputUrl supports both output.url and output.media[0].url", () => {
	assert.equal(
		extractOutputUrl({
			output: { url: "https://media.example.com/primary.png", media: [] },
		}),
		"https://media.example.com/primary.png",
	);
	assert.equal(
		extractOutputUrl({
			output: {
				media: [{ type: "image", url: "https://media.example.com/fallback.png" }],
			},
		}),
		"https://media.example.com/fallback.png",
	);
});

async function withMockServer(handler, fn) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	try {
		return await fn(`http://127.0.0.1:${port}`);
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

test("cURL kie-ai-fallback.sh handles succeeded, failed, missing URL, and timeout exit codes against local mock HTTP", async () => {
	// Case 1: processing -> succeeded with output.media[0].url => exit 0
	await withMockServer(
		(() => {
			let polls = 0;
			return (req, res) => {
				res.setHeader("content-type", "application/json");
				if (req.method === "POST" && req.url === "/v1/videos/tasks") {
					res.writeHead(201);
					res.end(JSON.stringify({ data: { id: "task_curl_ok", status: "queued" } }));
					return;
				}
				if (req.method === "GET" && req.url === "/v1/tasks/task_curl_ok") {
					polls += 1;
					res.writeHead(200);
					if (polls === 1) {
						res.end(JSON.stringify({ data: { id: "task_curl_ok", status: "processing" } }));
					} else {
						res.end(
							JSON.stringify({
								data: {
									id: "task_curl_ok",
									status: "succeeded",
									output: {
										media: [{ type: "video", url: "https://media.example.com/curl_ok.mp4" }],
									},
								},
							}),
						);
					}
					return;
				}
				res.writeHead(404);
				res.end("{}");
			};
		})(),
		async (baseUrl) => {
			const { stdout } = await execFileAsync("bash", ["examples/curl/kie-ai-fallback.sh"], {
				env: {
					PATH: process.env.PATH,
					BEATAPI_API_KEY: "sk_test",
					BEATAPI_BASE_URL: baseUrl,
					POLL_INTERVAL_SECONDS: "0",
					MAX_POLLS: "5",
				},
			});
			const parsed = JSON.parse(stdout);
			assert.equal(parsed.task_id, "task_curl_ok");
			assert.equal(parsed.status, "succeeded");
			assert.equal(parsed.output_url, "https://media.example.com/curl_ok.mp4");
		},
	);

	// Case 2: processing -> failed => non-zero exit with error_code & error_message
	await withMockServer(
		(() => {
			let polls = 0;
			return (req, res) => {
				res.setHeader("content-type", "application/json");
				if (req.method === "POST") {
					res.writeHead(201);
					res.end(JSON.stringify({ data: { id: "task_curl_fail", status: "queued" } }));
					return;
				}
				polls += 1;
				res.writeHead(200);
				if (polls === 1) {
					res.end(JSON.stringify({ data: { id: "task_curl_fail", status: "processing" } }));
				} else {
					res.end(
						JSON.stringify({
							data: {
								id: "task_curl_fail",
								status: "failed",
								error_code: "content_policy",
								error_message: "Prompt rejected by safety filter.",
								request_id: "req_fail_1",
							},
						}),
					);
				}
			};
		})(),
		async (baseUrl) => {
			await assert.rejects(
				() =>
					execFileAsync("bash", ["examples/curl/kie-ai-fallback.sh"], {
						env: {
							PATH: process.env.PATH,
							BEATAPI_API_KEY: "sk_test",
							BEATAPI_BASE_URL: baseUrl,
							POLL_INTERVAL_SECONDS: "0",
							MAX_POLLS: "5",
						},
					}),
				(err) => {
					assert.notEqual(err.code, 0);
					assert.match(err.stderr, /task_curl_fail/);
					assert.match(err.stderr, /content_policy/);
					assert.match(err.stderr, /Prompt rejected by safety filter/);
					return true;
				},
			);
		},
	);

	// Case 3: persistent processing => non-zero exit with resumable task_id
	await withMockServer(
		(req, res) => {
			res.setHeader("content-type", "application/json");
			if (req.method === "POST") {
				res.writeHead(201);
				res.end(JSON.stringify({ data: { id: "task_curl_timeout", status: "queued" } }));
				return;
			}
			res.writeHead(200);
			res.end(JSON.stringify({ data: { id: "task_curl_timeout", status: "processing" } }));
		},
		async (baseUrl) => {
			await assert.rejects(
				() =>
					execFileAsync("bash", ["examples/curl/kie-ai-fallback.sh"], {
						env: {
							PATH: process.env.PATH,
							BEATAPI_API_KEY: "sk_test",
							BEATAPI_BASE_URL: baseUrl,
							POLL_INTERVAL_SECONDS: "0",
							MAX_POLLS: "2",
						},
					}),
				(err) => {
					assert.notEqual(err.code, 0);
					assert.match(err.stderr, /task_curl_timeout/);
					assert.match(err.stderr, /did not finish after 2 poll attempts/);
					return true;
				},
			);
		},
	);

	// Case 4: succeeded without output URL => non-zero exit
	await withMockServer(
		(req, res) => {
			res.setHeader("content-type", "application/json");
			if (req.method === "POST") {
				res.writeHead(201);
				res.end(JSON.stringify({ data: { id: "task_curl_empty", status: "queued" } }));
				return;
			}
			res.writeHead(200);
			res.end(
				JSON.stringify({
					data: { id: "task_curl_empty", status: "succeeded", output: {} },
				}),
			);
		},
		async (baseUrl) => {
			await assert.rejects(
				() =>
					execFileAsync("bash", ["examples/curl/kie-ai-fallback.sh"], {
						env: {
							PATH: process.env.PATH,
							BEATAPI_API_KEY: "sk_test",
							BEATAPI_BASE_URL: baseUrl,
							POLL_INTERVAL_SECONDS: "0",
							MAX_POLLS: "2",
						},
					}),
				(err) => {
					assert.notEqual(err.code, 0);
					assert.match(err.stderr, /succeeded without a non-empty output URL/);
					return true;
				},
			);
		},
	);

	// Case 5: create response missing data.id => non-zero exit
	await withMockServer(
		(_req, res) => {
			res.setHeader("content-type", "application/json");
			res.writeHead(201);
			res.end(JSON.stringify({ data: {} }));
		},
		async (baseUrl) => {
			await assert.rejects(
				() =>
					execFileAsync("bash", ["examples/curl/kie-ai-fallback.sh"], {
						env: {
							PATH: process.env.PATH,
							BEATAPI_API_KEY: "sk_test",
							BEATAPI_BASE_URL: baseUrl,
							POLL_INTERVAL_SECONDS: "0",
							MAX_POLLS: "2",
						},
					}),
				(err) => {
					assert.notEqual(err.code, 0);
					assert.match(err.stderr, /missing a non-empty data\.id/);
					return true;
				},
			);
		},
	);
});

test("ships a hardened built-in-only n8n Kie.ai workflow with three-way terminal routing and safe defaults", async () => {
	const source = await readFile(
		"integrations/n8n/beatapi-kie-ai-migration.json",
		"utf8",
	);
	const workflow = JSON.parse(source);
	const nodesByName = new Map(workflow.nodes.map((node) => [node.name, node]));
	const nodeTypes = new Set(workflow.nodes.map((node) => node.type));

	for (const type of nodeTypes) {
		assert.match(
			type,
			/^n8n-nodes-base\./,
			`Expected built-in n8n node, got ${type}`,
		);
	}
	assert.doesNotMatch(source, /sk_[A-Za-z0-9_-]{8,}/);
	assert.doesNotMatch(source, /"credentials"\s*:/);

	// Verify Configure Inputs defaults do not inject 720p or duration
	const configureNode = nodesByName.get("Configure Inputs");
	const defaultValues = Object.fromEntries(
		configureNode.parameters.assignments.assignments.map((entry) => [
			entry.name,
			entry.value,
		]),
	);
	assert.equal(defaultValues.resolution, "");
	assert.equal(defaultValues.aspect_ratio, "");
	assert.equal(defaultValues.duration, "");

	// Execute Build BeatAPI Request jsCode directly against default video, image switch, and bad inputs
	const buildCode = nodesByName.get("Build BeatAPI Request").parameters.jsCode;
	const runBuild = (json) => {
		const fn = new Function("$input", buildCode);
		return fn({ first: () => ({ json }) })[0].json;
	};

	const videoDefault = runBuild(defaultValues);
	assert.equal(videoDefault.endpoint_kind, "videos");
	assert.deepEqual(Object.keys(videoDefault.body).sort(), ["model", "prompt"]);
	assertOpenAPIValid("video", videoDefault.body);

	const imageSwitched = runBuild({
		...defaultValues,
		endpoint_kind: "images",
		model: "nano-banana-2",
	});
	assert.equal(imageSwitched.endpoint_kind, "images");
	assert.equal(imageSwitched.body.resolution, undefined);
	assertOpenAPIValid("image", imageSwitched.body);

	assert.throws(
		() =>
			runBuild({
				...defaultValues,
				endpoint_kind: "images",
				model: "nano-banana-2",
				resolution: "720p",
			}),
		/not valid for image models/,
	);
	assert.throws(
		() =>
			runBuild({
				...defaultValues,
				endpoint_kind: "videos",
				model: "kling-v4",
				image_url: "https://cdn.beatapi.io/samples/smart-bottle.png",
				aspect_ratio: "16:9",
			}),
		/kling-v4 does not accept aspect_ratio when images is provided/,
	);

	// Verify three-way terminal routing graph
	const conns = workflow.connections;
	assert.equal(conns["Poll BeatAPI Task"].main[0][0].node, "Task Succeeded?");
	assert.equal(conns["Task Succeeded?"].main[0][0].node, "Has Output URL?");
	assert.equal(conns["Task Succeeded?"].main[1][0].node, "Task Failed?");
	assert.equal(conns["Has Output URL?"].main[0][0].node, "Extract Output URL");
	assert.equal(conns["Has Output URL?"].main[1][0].node, "Missing Output URL");
	assert.equal(conns["Task Failed?"].main[0][0].node, "Task Failed Error");
	assert.equal(conns["Task Failed?"].main[1][0].node, "Loop Over Attempts");
	assert.equal(conns["Loop Over Attempts"].main[0][0].node, "Polling Timeout");

	const failedErrorNode = nodesByName.get("Task Failed Error");
	assert.equal(failedErrorNode.type, "n8n-nodes-base.stopAndError");
	assert.match(failedErrorNode.parameters.errorMessage, /error_code/);
	assert.match(failedErrorNode.parameters.errorMessage, /error_message/);
	assert.match(failedErrorNode.parameters.errorMessage, /request_id/);

	const missingUrlNode = nodesByName.get("Missing Output URL");
	assert.equal(missingUrlNode.type, "n8n-nodes-base.stopAndError");

	const timeoutNode = nodesByName.get("Polling Timeout");
	assert.equal(timeoutNode.type, "n8n-nodes-base.stopAndError");
	assert.match(timeoutNode.parameters.errorMessage, /task_id/);
});

test("migration guide and n8n README document lifecycles, failover state machine, webhooks, and CLI import", async () => {
	const guide = await readFile("docs/migrations/kie-ai-to-beatapi.md", "utf8");
	const n8nReadme = await readFile("integrations/n8n/README.md", "utf8");

	assert.match(guide, /POST \/api\/v1\/jobs\/createTask/);
	assert.match(guide, /GET \/v1\/tasks\/\{task_id\}/);
	assert.match(guide, /POST \/v1\/responses/);
	assert.match(guide, /https:\/\/beatapi\.io\/mcp/);
	assert.match(guide, /10 seconds/);
	assert.match(guide, /4K/);
	assert.match(guide, /max `15` seconds at `2K`/);
	assert.match(guide, /resultJson/);
	assert.match(guide, /callBackUrl/);
	assert.match(guide, /Suno/);
	assert.doesNotMatch(guide, /Unlike unsigned per-request callbacks/);
	assert.match(guide, /https:\/\/beatapi\.io\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/ru\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/ja\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/zh\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/docs\b/);

	assert.match(n8nReadme, /Download raw file/);
	assert.match(n8nReadme, /n8n import:workflow/);
	assert.match(n8nReadme, /SQLITE_CONSTRAINT/);
	assert.match(n8nReadme, /executionTimeout/);
	assert.match(n8nReadme, /nano-banana-2/);
	assert.match(n8nReadme, /seedance-2\.5/);
});

test("R1: never fails over after primary submission succeeds (poll DNS error) or on plain message ENOTFOUND", async () => {
	let beatapiCreates = 0;
	const spyClient = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async (_url, init) => {
			if (init.method === "POST") beatapiCreates += 1;
			return jsonResponse(201, { data: { id: "task_should_not_exist", status: "queued" } });
		},
		sleep: async () => {},
		random: () => 0,
	});

	const realDnsError = new TypeError("fetch failed", {
		cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.kie.ai"), {
			code: "ENOTFOUND",
		}),
	});

	// Submit succeeds with taskId, then poll hits a real DNS ENOTFOUND -> 0 BeatAPI creates, preserves taskId
	await assert.rejects(
		() =>
			runMediaTaskWithFallback({
				submitPrimary: async () => ({ taskId: "kie_accepted_999" }),
				pollPrimary: async () => {
					throw realDnsError;
				},
				kieJob: { model: "seedance-2.5", input: { prompt: "Night market." } },
				beatapiClient: spyClient,
				allowUncertainFallback: true,
			}),
		(err) => {
			assert.equal(err, realDnsError);
			assert.equal(err.taskId, "kie_accepted_999");
			assert.equal(err.phase, "poll");
			return true;
		},
	);
	assert.equal(beatapiCreates, 0);

	// Plain application Error containing "ENOTFOUND" text without a socket code -> 0 BeatAPI creates
	const fakeMsgError = new Error("unexpected ENOTFOUND in response");
	assert.equal(classifyPrimaryFailure(fakeMsgError), "non_retryable");
	assert.equal(isPreSubmitNetworkFailure(fakeMsgError), false);
	await assert.rejects(
		() =>
			runMediaTaskWithFallback({
				primaryRunner: async () => {
					throw fakeMsgError;
				},
				kieJob: { model: "seedance-2.5", input: { prompt: "Night market." } },
				beatapiClient: spyClient,
				allowUncertainFallback: true,
			}),
		(err) => err === fakeMsgError,
	);
	assert.equal(beatapiCreates, 0);
});

test("R2: allowUncertainFallback enforces strict boolean type and prevents string 'false' failover", async () => {
	let beatapiCreates = 0;
	const spyClient = new BeatAPIClient({
		apiKey: "sk_test",
		fetchImpl: async (_url, init) => {
			if (init.method === "POST") {
				beatapiCreates += 1;
				return jsonResponse(201, { data: { id: "task_r2_1", status: "queued" } });
			}
			return jsonResponse(200, {
				data: {
					id: "task_r2_1",
					status: "succeeded",
					output: { url: "https://media.example.com/r2.mp4" },
				},
			});
		},
		sleep: async () => {},
		random: () => 0,
	});

	const readTimeout = Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" });
	const job = { model: "seedance-2.5", input: { prompt: "Night market." } };

	// 1) Default (undefined) -> 0 creates
	await assert.rejects(
		() =>
			runMediaTaskWithFallback({
				primaryRunner: async () => {
					throw readTimeout;
				},
				kieJob: job,
				beatapiClient: spyClient,
			}),
		UncertainFallbackError,
	);
	assert.equal(beatapiCreates, 0);

	// 2) Boolean false -> 0 creates
	await assert.rejects(
		() =>
			runMediaTaskWithFallback({
				primaryRunner: async () => {
					throw readTimeout;
				},
				kieJob: job,
				beatapiClient: spyClient,
				allowUncertainFallback: false,
			}),
		UncertainFallbackError,
	);
	assert.equal(beatapiCreates, 0);

	// 3) String "false" (or any non-boolean) -> immediate TypeError, 0 creates
	for (const badFlag of ["false", "true", 1, 0, null]) {
		await assert.rejects(
			() =>
				runMediaTaskWithFallback({
					primaryRunner: async () => {
						throw readTimeout;
					},
					kieJob: job,
					beatapiClient: spyClient,
					allowUncertainFallback: badFlag,
				}),
			TypeError,
		);
	}
	assert.equal(beatapiCreates, 0);

	// 4) Boolean true -> 1 create
	const outcome = await runMediaTaskWithFallback({
		primaryRunner: async () => {
			throw readTimeout;
		},
		kieJob: job,
		beatapiClient: spyClient,
		allowUncertainFallback: true,
		pollOptions: { intervalMs: 1, maxAttempts: 3 },
	});
	assert.equal(outcome.provider, "beatapi");
	assert.equal(beatapiCreates, 1);
});

test("R3: validates seedance-2.5 draft_task_id, kling-v3 multi_prompt, gpt-image-2 size, kling-v4 keep_original_sound, and Unicode code-point length", () => {
	const draftId = `task_${"A1b2C3d4".repeat(4)}`;

	// 1) seedance-2.5 draft-to-final without prompt passes; with prompt or invalid resolution fails
	const draftFinal = mapKieInputToBeatAPI(
		{
			model: "seedance-2.5",
			input: {
				draft_task_id: draftId,
				resolution: "1080p",
				output_format: "mp4",
				return_last_frame: true,
			},
		},
		{ kind: "video" },
	);
	assert.equal(draftFinal.body.prompt, undefined);
	assert.equal(draftFinal.body.draft_task_id, draftId);
	assert.equal(draftFinal.body.resolution, "1080p");

	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "seedance-2.5",
					input: { draft_task_id: draftId, prompt: "Should be forbidden", resolution: "1080p" },
				},
				{ kind: "video" },
			),
		/does not accept "prompt"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "seedance-2.5",
					input: { draft_task_id: draftId, resolution: "720p" },
				},
				{ kind: "video" },
			),
		/only accepts resolution 1080p or 4K/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "seedance-2.5",
					input: { draft_task_id: draftId, duration: 5 },
				},
				{ kind: "video" },
			),
		/cannot be sent with "draft_task_id"/,
	);

	// 2) kling-v3 multi_prompt nested item validation and total duration sum
	const validMultiShot = mapKieInputToBeatAPI(
		{
			model: "kling-v3",
			input: {
				prompt: "Two-shot transition.",
				multi_shots: true,
				duration: 6,
				multi_prompt: [
					{ prompt: "Opening wide establishing shot.", duration: 2 },
					{ prompt: "Close-up pan across lantern.", duration: 4 },
				],
			},
		},
		{ kind: "video" },
	);
	assert.equal(validMultiShot.body.multi_prompt.length, 2);
	assertOpenAPIValid("video", validMultiShot.body);

	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "kling-v3",
					input: { prompt: "Test", multi_prompt: [{ prompt: "Missing duration" }] },
				},
				{ kind: "video" },
			),
		/multi_prompt\[0\]\.duration must be an integer/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "kling-v3",
					input: {
						prompt: "Test",
						duration: 5,
						multi_prompt: [{ prompt: "Shot", duration: 3, extra: true }],
					},
				},
				{ kind: "video" },
			),
		/Unexpected field "extra"/,
	);
	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{
					model: "kling-v3",
					input: {
						prompt: "Test",
						duration: 6,
						multi_prompt: [{ prompt: "Shot", duration: 4 }],
					},
				},
				{ kind: "video" },
			),
		/must sum to 6s/,
	);

	// 3) gpt-image-2 size constraints and kling-v4 keep_original_sound dependency
	const validSize = mapKieInputToBeatAPI(
		{ model: "gpt-image-2", input: { prompt: "Poster.", size: "1536x1024" } },
		{ kind: "image" },
	);
	assert.equal(validSize.body.size, "1536x1024");
	assertOpenAPIValid("image", validSize.body);

	for (const badSize of ["1x1", "1000x1000", "512x512", "3840x2560", "2400x640"]) {
		assert.throws(
			() =>
				mapKieInputToBeatAPI(
					{ model: "gpt-image-2", input: { prompt: "Poster.", size: badSize } },
					{ kind: "image" },
				),
			/Invalid size/,
		);
	}

	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "kling-v4", input: { prompt: "Test", keep_original_sound: true } },
				{ kind: "video" },
			),
		/requires "reference_videos" when "keep_original_sound" is true/,
	);
	const validKeepSound = mapKieInputToBeatAPI(
		{
			model: "kling-v4",
			input: {
				prompt: "Keep @video_1 audio.",
				reference_videos: ["https://cdn.beatapi.io/samples/ref.mp4"],
				keep_original_sound: true,
			},
		},
		{ kind: "video" },
	);
	assert.equal(validKeepSound.body.keep_original_sound, true);
	assertOpenAPIValid("video", validKeepSound.body);

	// 4) Non-BMP Unicode code-point length: 3000 astral emojis have UTF-16 length 6000, code-point length 3000
	const emoji3000 = "🚀".repeat(3000);
	assert.equal(emoji3000.length, 6000);
	const mappedEmoji = mapKieInputToBeatAPI(
		{ model: "seedance-2.5", input: { prompt: emoji3000 } },
		{ kind: "video" },
	);
	assert.equal(Array.from(mappedEmoji.body.prompt).length, 3000);

	assert.throws(
		() =>
			mapKieInputToBeatAPI(
				{ model: "seedance-2.5", input: { prompt: "🚀".repeat(5001) } },
				{ kind: "video" },
			),
		/at most 5000 Unicode characters/,
	);
});

test("R4: cURL kie-ai-fallback.sh rejects zero connect/request timeouts immediately", async () => {
	const badEnvCases = [
		{ CONNECT_TIMEOUT: "0" },
		{ CONNECT_TIMEOUT_SECONDS: "0.0" },
		{ MAX_TIME: "0.0" },
		{ REQUEST_TIMEOUT_SECONDS: "0.00" },
	];

	for (const extraEnv of badEnvCases) {
		await assert.rejects(
			() =>
				execFileAsync("bash", ["examples/curl/kie-ai-fallback.sh"], {
					env: {
						PATH: process.env.PATH,
						DRY_RUN: "1",
						...extraEnv,
					},
				}),
			(err) => {
				assert.notEqual(err.code, 0);
				assert.match(err.stderr, /strictly greater than 0/);
				return true;
			},
		);
	}
});
