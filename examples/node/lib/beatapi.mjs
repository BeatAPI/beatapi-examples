const TERMINAL_STATUSES = new Set(["succeeded", "failed"]);

function readEnv(name) {
	return typeof process !== "undefined" && process.env
		? process.env[name]
		: undefined;
}

function truncateBody(text, maxLength = 500) {
	if (!text) return "";
	const trimmed = text.trim();
	return trimmed.length > maxLength
		? `${trimmed.slice(0, maxLength)}...`
		: trimmed;
}

export class BeatAPIError extends Error {
	constructor(message, { status, code, requestId, details } = {}) {
		super(message);
		this.name = "BeatAPIError";
		this.status = status;
		this.code = code;
		this.requestId = requestId;
		this.details = details;
	}
}

export class BeatAPIClient {
	constructor({
		apiKey = readEnv("BEATAPI_API_KEY"),
		baseUrl = readEnv("BEATAPI_BASE_URL") || "https://api.beatapi.io",
		fetchImpl = globalThis.fetch,
		sleep = (milliseconds) =>
			new Promise((resolve) => setTimeout(resolve, milliseconds)),
		random = Math.random,
		now = Date.now,
		defaultTimeoutMs = 95_000,
	} = {}) {
		if (!apiKey) {
			throw new Error(
				"BEATAPI_API_KEY is required. Create a key in the BeatAPI dashboard.",
			);
		}
		if (typeof fetchImpl !== "function") {
			throw new Error("A fetch implementation is required.");
		}

		this.apiKey = apiKey;
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.fetch = fetchImpl;
		this.sleep = sleep;
		this.random = random;
		this.now = now;
		this.defaultTimeoutMs = defaultTimeoutMs;
	}

	async request(
		path,
		{
			method = "GET",
			body,
			headers = {},
			raw = false,
			timeoutMs = this.defaultTimeoutMs,
		} = {},
	) {
		const requestHeaders = {
			accept: "application/json",
			authorization: `Bearer ${this.apiKey}`,
			...headers,
		};
		let requestBody = body;

		if (body !== undefined && !(body instanceof FormData)) {
			requestHeaders["content-type"] = "application/json";
			requestBody = JSON.stringify(body);
		}

		const effectiveTimeoutMs = Math.max(1, Math.ceil(timeoutMs));
		const response = await this.fetch(`${this.baseUrl}${path}`, {
			method,
			redirect: "error",
			signal: AbortSignal.timeout(effectiveTimeoutMs),
			headers: requestHeaders,
			body: requestBody,
		});

		const rawText = await response.text();
		let payload = null;
		let parsedJson = false;
		if (rawText.trim() !== "") {
			try {
				payload = JSON.parse(rawText);
				parsedJson = true;
			} catch {
				payload = null;
			}
		}

		if (!response.ok) {
			const error =
				parsedJson && payload && typeof payload === "object" && payload.error
					? payload.error
					: null;
			const snippet = truncateBody(rawText);
			throw new BeatAPIError(
				error?.message ||
					(snippet
						? `BeatAPI request failed with HTTP ${response.status}: ${snippet}`
						: `BeatAPI request failed with HTTP ${response.status}.`),
				{
					status: response.status,
					code: error?.code,
					requestId: error?.request_id,
					details:
						error?.details !== undefined
							? error.details
							: !parsedJson && snippet
								? { rawBody: snippet }
								: undefined,
				},
			);
		}

		if (!parsedJson || payload === null || typeof payload !== "object") {
			throw new BeatAPIError(
				`BeatAPI returned a non-JSON HTTP ${response.status} response.`,
				{
					status: response.status,
					code: "invalid_response",
					details: rawText ? { rawBody: truncateBody(rawText) } : undefined,
				},
			);
		}

		if (raw) {
			return payload;
		}

		if (!Object.prototype.hasOwnProperty.call(payload, "data")) {
			throw new BeatAPIError(
				`BeatAPI HTTP ${response.status} response is missing the required "data" envelope.`,
				{
					status: response.status,
					code: "invalid_response",
				},
			);
		}

		return payload.data;
	}

	runCapability(request) {
		return this.request("/v1/capabilities/run", {
			method: "POST",
			body: request,
			raw: true,
		});
	}

	webCall(action, input) {
		if (!["search", "read", "map", "research"].includes(action))
			throw new TypeError("Unknown Web action.");
		return this.request(`/v1/web/${action}`, {
			method: "POST",
			body: input,
			raw: true,
		});
	}

	async createImageTask(input, { idempotencyKey, timeoutMs } = {}) {
		const data = await this.request("/v1/images/tasks", {
			method: "POST",
			body: input,
			headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {},
			timeoutMs,
		});
		if (!data || typeof data !== "object" || typeof data.id !== "string" || !data.id.trim()) {
			throw new BeatAPIError(
				'BeatAPI createImageTask response is missing a non-empty "data.id".',
				{ code: "invalid_response" },
			);
		}
		return data;
	}

	async createVideoTask(input, { idempotencyKey, timeoutMs } = {}) {
		const data = await this.request("/v1/videos/tasks", {
			method: "POST",
			body: input,
			headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {},
			timeoutMs,
		});
		if (!data || typeof data !== "object" || typeof data.id !== "string" || !data.id.trim()) {
			throw new BeatAPIError(
				'BeatAPI createVideoTask response is missing a non-empty "data.id".',
				{ code: "invalid_response" },
			);
		}
		return data;
	}

	createMusicVideoTask(input) {
		return this.request("/v1/music-video/tasks", {
			method: "POST",
			body: input,
		});
	}

	createEcommerceVideoTask(input) {
		return this.request("/v1/ecommerce-video/tasks", {
			method: "POST",
			body: input,
		});
	}

	createRealtimeSession(input, { idempotencyKey } = {}) {
		if (!idempotencyKey) {
			throw new TypeError("idempotencyKey is required.");
		}
		return this.request("/v1/realtime/sessions", {
			method: "POST",
			body: input,
			headers: { "idempotency-key": idempotencyKey },
		});
	}

	getRealtimeSession(sessionId) {
		return this.request(
			`/v1/realtime/sessions/${encodeURIComponent(sessionId)}`,
		);
	}

	closeRealtimeSession(sessionId) {
		return this.request(
			`/v1/realtime/sessions/${encodeURIComponent(sessionId)}`,
			{ method: "DELETE" },
		);
	}

	getTask(taskId, { timeoutMs } = {}) {
		return this.request(`/v1/tasks/${encodeURIComponent(taskId)}`, {
			timeoutMs,
		});
	}

	getUsage() {
		return this.request("/v1/usage");
	}

	uploadFile(file, filename = file?.name || "upload.bin") {
		const form = new FormData();
		form.append("file", file, filename);
		return this.request("/v1/files", {
			method: "POST",
			body: form,
		});
	}

	async waitForTask(
		taskId,
		{
			intervalMs = 5_000,
			maxAttempts = 120,
			timeoutMs,
			requestTimeoutMs,
			onUpdate,
		} = {},
	) {
		if (
			timeoutMs !== undefined &&
			(typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
		) {
			throw new TypeError("timeoutMs must be a positive finite number.");
		}

		const deadline = timeoutMs !== undefined ? this.now() + timeoutMs : null;
		let lastStatus = "unknown";

		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			let effectiveRequestTimeout = requestTimeoutMs ?? this.defaultTimeoutMs;
			if (deadline !== null) {
				const remaining = deadline - this.now();
				if (remaining <= 0) {
					throw new Error(
						`Task ${taskId} did not finish within ${timeoutMs}ms (last status: ${lastStatus}).`,
					);
				}
				effectiveRequestTimeout = Math.min(effectiveRequestTimeout, remaining);
			}

			const task = await this.getTask(taskId, {
				timeoutMs: effectiveRequestTimeout,
			});
			if (!task || typeof task !== "object" || typeof task.status !== "string") {
				throw new BeatAPIError(
					`BeatAPI getTask response for ${taskId} is missing a valid "status" field.`,
					{ code: "invalid_response" },
				);
			}

			lastStatus = task.status;
			onUpdate?.(task, attempt);

			if (TERMINAL_STATUSES.has(task.status)) {
				return task;
			}

			if (attempt < maxAttempts) {
				const serverPollMs =
					typeof task.poll_after_seconds === "number" &&
					Number.isFinite(task.poll_after_seconds) &&
					task.poll_after_seconds > 0
						? task.poll_after_seconds * 1000
						: null;
				const baseDelayMs = serverPollMs ?? intervalMs;
				const jitter = Math.floor(baseDelayMs * 0.2 * this.random());
				let delayMs = baseDelayMs + jitter;

				if (deadline !== null) {
					const remaining = deadline - this.now();
					if (remaining <= 0) {
						throw new Error(
							`Task ${taskId} did not finish within ${timeoutMs}ms (last status: ${lastStatus}).`,
						);
					}
					delayMs = Math.min(delayMs, remaining);
				}

				await this.sleep(delayMs);
			}
		}

		throw new Error(
			`Task ${taskId} did not finish after ${maxAttempts} attempts (last status: ${lastStatus}).`,
		);
	}
}
