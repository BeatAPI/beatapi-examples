import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import {
	extractOutputUrl,
	isNetworkOrDnsFailure,
	mapKieInputToBeatAPI,
	runMediaTaskWithFallback,
} from "../examples/node/kie-ai-fallback.mjs";
import { BeatAPIClient } from "../examples/node/lib/beatapi.mjs";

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

function jsonResponse(status, body) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("maps Kie.ai video and image payloads into OpenAPI-valid BeatAPI requests", () => {
	const videoMapped = mapKieInputToBeatAPI(
		{
			model: "seedance-2.5",
			callBackUrl: "https://example.com/webhooks/beatapi",
			input: {
				prompt: "A cinematic tracking shot through a rain-lit night market.",
				image_url: "https://cdn.beatapi.io/samples/smart-bottle.png",
				aspect_ratio: "16:9",
				resolution: "720p",
				duration: 5,
				generate_audio: true,
			},
		},
		{ kind: "video" },
	);

	assert.equal(videoMapped.endpoint, "/v1/videos/tasks");
	assert.equal(
		validateVideoRequest(videoMapped.body),
		true,
		ajv.errorsText(validateVideoRequest.errors, { separator: "\n" }),
	);

	const veoMapped = mapKieInputToBeatAPI(
		{
			model: "kie-veo-3-1",
			input: {
				prompt: "A quiet coastal village at sunrise.",
				aspect_ratio: "16:9",
				resolution: "720p",
				duration: 8,
			},
		},
		{ kind: "video", beatapiModel: "veo-3.1" },
	);

	assert.equal(veoMapped.body.duration, undefined);
	assert.equal(
		validateVideoRequest(veoMapped.body),
		true,
		ajv.errorsText(validateVideoRequest.errors, { separator: "\n" }),
	);

	const imageMapped = mapKieInputToBeatAPI(
		{
			model: "kie-nano-banana",
			input: {
				prompt: "Editorial product photograph on a warm stone pedestal.",
				image_url: "https://cdn.beatapi.io/samples/smart-bottle.png",
				aspect_ratio: "4:5",
				resolution: "2K",
				output_format: "png",
			},
		},
		{ kind: "image", beatapiModel: "nano-banana-2" },
	);

	assert.equal(imageMapped.endpoint, "/v1/images/tasks");
	assert.deepEqual(imageMapped.body.images, [
		"https://cdn.beatapi.io/samples/smart-bottle.png",
	]);
	assert.equal(
		validateImageRequest(imageMapped.body),
		true,
		ajv.errorsText(validateImageRequest.errors, { separator: "\n" }),
	);
});

test("falls back to BeatAPI when the primary provider fails with DNS ENOTFOUND", async () => {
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
									r2_url: "https://media.example.com/outputs/task_fallback_1.mp4",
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
	assert.equal(isNetworkOrDnsFailure(dnsError), true);

	const outcome = await runMediaTaskWithFallback({
		primaryRunner: async () => {
			throw dnsError;
		},
		kieJob: {
			model: "seedance-2.5",
			input: {
				prompt: "A cinematic tracking shot through a rain-lit night market.",
				aspect_ratio: "16:9",
				resolution: "720p",
				duration: 5,
			},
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

test("does not mask 4xx validation errors from the primary provider", async () => {
	const clientError = Object.assign(new Error("Invalid prompt"), { status: 400 });
	assert.equal(isNetworkOrDnsFailure(clientError), false);

	await assert.rejects(
		() =>
			runMediaTaskWithFallback({
				primaryRunner: async () => {
					throw clientError;
				},
				kieJob: { input: { prompt: "test" } },
				beatapiClient: new BeatAPIClient({
					apiKey: "sk_test",
					fetchImpl: async () => {
						throw new Error("BeatAPI should not be called on 400");
					},
				}),
			}),
		/Invalid prompt/,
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

test("ships a built-in-only n8n Kie.ai migration workflow without credentials", async () => {
	const source = await readFile(
		"integrations/n8n/beatapi-kie-ai-migration.json",
		"utf8",
	);
	const workflow = JSON.parse(source);
	const nodeTypes = new Set(workflow.nodes.map((node) => node.type));

	for (const type of nodeTypes) {
		assert.match(
			type,
			/^n8n-nodes-base\./,
			`Expected built-in n8n node, got ${type}`,
		);
	}
	assert.ok(nodeTypes.has("n8n-nodes-base.httpRequest"));
	assert.ok(nodeTypes.has("n8n-nodes-base.wait"));
	assert.ok(nodeTypes.has("n8n-nodes-base.splitInBatches"));
	assert.ok(nodeTypes.has("n8n-nodes-base.if"));
	assert.match(source, /https:\/\/api\.beatapi\.io\/v1\/\{\{ \$json\.endpoint_kind \}\}\/tasks/);
	assert.match(source, /https:\/\/api\.beatapi\.io\/v1\/tasks\//);
	assert.match(source, /Extract Output URL/);
	assert.doesNotMatch(source, /sk_[A-Za-z0-9_-]{8,}/);
	assert.doesNotMatch(source, /"credentials"\s*:/);
});

test("migration guide documents field mappings, links, and Suno scope boundary", async () => {
	const guide = await readFile("docs/migrations/kie-ai-to-beatapi.md", "utf8");

	assert.match(guide, /POST \/api\/v1\/jobs\/createTask/);
	assert.match(guide, /GET \/v1\/tasks\/\{task_id\}/);
	assert.match(guide, /resultJson/);
	assert.match(guide, /callBackUrl/);
	assert.match(guide, /Suno/);
	assert.match(guide, /https:\/\/beatapi\.io\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/ru\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/ja\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/beatapi\.io\/zh\/kie-ai-alternative/);
	assert.match(guide, /https:\/\/docs\.beatapi\.io/);
});
