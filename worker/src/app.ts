// Request pipeline composition (pure over injected deps; runs in workerd AND node tests).
// Flow: parse+validate body -> pin versions -> load spans -> deterministic
// splice/decode -> Tier 1 deterministic fluent realizer (v3) -> Tier 2
// slot-parameterized expansion cache -> Tier 3 ladder (LLM + deterministic
// framing repair + optional SLM repair + template) -> optional wrap -> JSON/SSE.
// Single-call invariant: this path spends zero flagship calls (the one call
// is emit, upstream). No regen, no breaker, no budgets.
// Request values are never echoed into error messages.

import type { ExpansionCache } from './cache.ts';
import { FAST_LATENCY_BUDGET_MS } from './config.ts';
import type { Dictionary } from './dict.ts';
import {
	classifyLine,
	type ExpanderClient,
	expand,
	prepareExpansion,
	renderTemplateFallback,
	stripFramingLeaks,
} from './expander.ts';
import {
	listSupportedLanguages,
	normalizeLang,
	type SupportedLang,
} from './i18n.ts';
import { type LadderResult, runLadder } from './ladder.ts';
import { NO_THINK_EXTRA_BODY } from './openai.ts';
import { tryFastRealize } from './realizer.ts';
import {
	baseSecurityHeaders,
	clientRateLimitKey,
	DEFAULT_MAX_BODY_BYTES,
	rateLimitHeaders,
	readJsonBodyWithLimit,
	resolveCorsHeaders,
	resolveRequestId,
	type SecurityPolicy,
	verifyRequestAuth,
} from './security.ts';
import type { SpanStore } from './spanref.ts';
import { formatServerTiming, roundMs, type StageTimings } from './timing.ts';
import { type ValidatorVerdict, validateExpansion } from './validator.ts';
import { autofixV3, decodeV3, parseV3, type V3Segment } from './wirev3.ts';

export interface ReadinessStatus {
	authConfigured: boolean;
	llmConfigured: boolean;
	spanStoreConfigured: boolean;
}

export interface AppDeps {
	dict: Dictionary;
	dicts?: Record<string, Dictionary>;
	markers?: Record<string, string>;
	cache?: ExpansionCache;
	llm: ExpanderClient | undefined;
	loadSpans: (kbVersion: string) => Promise<SpanLoad>;
	security?: SecurityPolicy;
	readiness?: ReadinessStatus;
}

export type SpanLoad =
	| { ok: true; store: SpanStore }
	| { ok: false; reason: 'not-configured' | 'unknown-version' | 'unavailable' };

export interface ParsedExpandBody {
	ir: string;
	dictVersion: string;
	kbVersion: string;
	slotValues: string[];
	model: string;
	greeting: string | undefined;
	signoff: string | undefined;
	repairAttempts: number | undefined;
	fastMode: boolean | undefined;
	lang: SupportedLang | undefined;
	latencyBudgetMs: number | undefined;
}

/** Conservative key-safe charset (no separators/control chars). Verified against KV at provisioning follow-up. */
const KB_VERSION_RE = /^[A-Za-z0-9._-]+$/;
const MAX_IR_CHARS = 16_384;
const MAX_SLOT_VALUES = 128;
const MAX_SLOT_VALUE_CHARS = 2_048;
const MAX_WRAP_CHARS = 1_024;

export type ParseBodyResult =
	| { ok: true; value: ParsedExpandBody }
	| { ok: false; error: string };

export function parseExpandBody(body: unknown): ParseBodyResult {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return { ok: false, error: 'body must be a JSON object' };
	}
	const r = body as Record<string, unknown>;
	const req = (field: string): string | undefined => {
		const v = r[field];
		return typeof v === 'string' && v.length > 0 ? v : undefined;
	};
	const ir = req('ir');
	if (ir === undefined) {
		return { ok: false, error: 'ir: required non-empty string' };
	}
	if (ir.length > MAX_IR_CHARS) {
		return { ok: false, error: `ir: exceeds max length (${MAX_IR_CHARS})` };
	}
	const dictVersion = req('dictVersion');
	if (dictVersion === undefined) {
		return { ok: false, error: 'dictVersion: required non-empty string' };
	}
	const kbVersion = req('kbVersion');
	if (kbVersion === undefined) {
		return { ok: false, error: 'kbVersion: required non-empty string' };
	}
	const model = req('model');
	if (model === undefined) {
		return { ok: false, error: 'model: required non-empty string' };
	}
	let slotValues: string[] = [];
	const rawSlots = r.slotValues;
	if (rawSlots !== undefined) {
		if (!Array.isArray(rawSlots)) {
			return { ok: false, error: 'slotValues: must be string[]' };
		}
		if (rawSlots.length > MAX_SLOT_VALUES) {
			return {
				ok: false,
				error: `slotValues: exceeds max count (${MAX_SLOT_VALUES})`,
			};
		}
		const checked: string[] = [];
		for (const s of rawSlots) {
			if (typeof s !== 'string') {
				return { ok: false, error: 'slotValues: must be string[]' };
			}
			if (s.length > MAX_SLOT_VALUE_CHARS) {
				return {
					ok: false,
					error: `slotValues: item exceeds max length (${MAX_SLOT_VALUE_CHARS})`,
				};
			}
			checked.push(s);
		}
		slotValues = checked;
	}
	const greetRaw = r.greeting;
	if (greetRaw !== undefined && typeof greetRaw !== 'string') {
		return { ok: false, error: 'greeting: must be a string' };
	}
	if (greetRaw !== undefined && greetRaw.length > MAX_WRAP_CHARS) {
		return {
			ok: false,
			error: `greeting: exceeds max length (${MAX_WRAP_CHARS})`,
		};
	}
	const signRaw = r.signoff;
	if (signRaw !== undefined && typeof signRaw !== 'string') {
		return { ok: false, error: 'signoff: must be a string' };
	}
	if (signRaw !== undefined && signRaw.length > MAX_WRAP_CHARS) {
		return {
			ok: false,
			error: `signoff: exceeds max length (${MAX_WRAP_CHARS})`,
		};
	}
	const repairRaw = r.repairAttempts;
	if (
		repairRaw !== undefined &&
		(typeof repairRaw !== 'number' ||
			!Number.isInteger(repairRaw) ||
			repairRaw < 0 ||
			repairRaw > 5)
	) {
		return { ok: false, error: 'repairAttempts: must be an integer 0..5' };
	}
	const fastRaw = r.fastMode;
	if (fastRaw !== undefined && typeof fastRaw !== 'boolean') {
		return { ok: false, error: 'fastMode: must be a boolean' };
	}
	let lang: SupportedLang | undefined;
	const langRaw = r.lang;
	if (langRaw !== undefined) {
		if (typeof langRaw !== 'string') {
			return { ok: false, error: 'lang: must be a supported language code' };
		}
		lang = normalizeLang(langRaw);
		if (lang === undefined) {
			return { ok: false, error: 'lang: unsupported language' };
		}
	}
	const budgetRaw = r.latencyBudgetMs;
	if (
		budgetRaw !== undefined &&
		(typeof budgetRaw !== 'number' ||
			!Number.isFinite(budgetRaw) ||
			budgetRaw < 0)
	) {
		return {
			ok: false,
			error: 'latencyBudgetMs: must be a non-negative number',
		};
	}
	return {
		ok: true,
		value: {
			ir,
			dictVersion,
			kbVersion,
			slotValues,
			model,
			greeting: greetRaw,
			signoff: signRaw,
			repairAttempts: repairRaw,
			fastMode: fastRaw,
			lang,
			latencyBudgetMs: budgetRaw,
		},
	};
}

export interface ApiResponse {
	status: number;
	json: unknown;
	timings?: StageTimings;
}

function resolveDict(
	deps: AppDeps,
	dictVersion: string,
): Dictionary | undefined {
	if (dictVersion === deps.dict.version) {
		return deps.dict;
	}
	return deps.dicts?.[dictVersion];
}

function greetingOnlyRepair(
	lang: SupportedLang,
): (output: string, verdict: ValidatorVerdict) => string | null {
	return (output: string, verdict: ValidatorVerdict): string | null => {
		const failed = verdict.checks.filter((c) => !c.pass);
		if (failed.length === 1 && failed[0]?.name === 'no-greeting') {
			const fixed = stripFramingLeaks(output, lang);
			return fixed !== output ? fixed : null;
		}
		return null;
	};
}

export async function handleExpand(
	deps: AppDeps,
	body: unknown,
): Promise<ApiResponse> {
	const tTotal0 = performance.now();
	const tParse0 = performance.now();
	const parsed = parseExpandBody(body);
	const parseBodyMs = roundMs(performance.now() - tParse0);
	if (!parsed.ok) {
		return { status: 400, json: { error: parsed.error } };
	}
	const req = parsed.value;
	const dict = resolveDict(deps, req.dictVersion);
	if (dict === undefined) {
		return {
			status: 422,
			json: { error: `dict version mismatch: have ${deps.dict.version}` },
		};
	}
	if (!KB_VERSION_RE.test(req.kbVersion)) {
		return { status: 400, json: { error: 'kbVersion: invalid characters' } };
	}

	const isV3 = req.dictVersion.startsWith('ir-v3');
	let loadSpansMs = 0;
	let decodeIrMs = 0;
	let preparedIr = '';
	let v3Segments: V3Segment[] = [];

	if (isV3) {
		const tDec0 = performance.now();
		const markers = deps.markers ?? {};
		const rawSegs = parseV3(req.ir, dict, markers);
		const fixed = autofixV3(rawSegs, dict);
		v3Segments = fixed.segments;
		const decoded = decodeV3(v3Segments, dict);
		decodeIrMs = roundMs(performance.now() - tDec0);
		if (!decoded.ok) {
			return { status: 422, json: { error: decoded.error } };
		}
		preparedIr = decoded.text;
	} else {
		// Spanless requests skip the store entirely: no KV read on the common path.
		const needsSpans = req.ir
			.split('\n')
			.some((line) => classifyLine(line) === 'span');
		let store: SpanStore | undefined;
		if (needsSpans) {
			const tSpan0 = performance.now();
			let loaded: SpanLoad;
			try {
				loaded = await deps.loadSpans(req.kbVersion);
			} catch (e) {
				console.error(
					'span store read failed:',
					e instanceof Error ? e.message : String(e),
				);
				return { status: 502, json: { error: 'span store unavailable' } };
			}
			loadSpansMs = roundMs(performance.now() - tSpan0);
			if (!loaded.ok) {
				if (loaded.reason === 'not-configured') {
					return { status: 501, json: { error: 'span store not configured' } };
				}
				if (loaded.reason === 'unknown-version') {
					return { status: 422, json: { error: 'unknown kb version' } };
				}
				return { status: 502, json: { error: 'span store unavailable' } };
			}
			if (loaded.store.version !== req.kbVersion) {
				return { status: 422, json: { error: 'kb store version mismatch' } };
			}
			store = loaded.store;
		}
		const tDec0 = performance.now();
		const prepared = prepareExpansion(req.ir, {
			dict,
			dictVersion: req.dictVersion,
			store: store ?? {
				version: req.kbVersion,
				documents: new Map<string, Map<string, string>>(),
			},
			kbVersion: req.kbVersion,
		});
		decodeIrMs = roundMs(performance.now() - tDec0);
		if (!prepared.ok) {
			const status = prepared.error.kind === 'malformed' ? 400 : 422;
			return { status, json: { error: prepared.error.message } };
		}
		preparedIr = prepared.value.expandedIr;
	}

	const allowFast = req.fastMode !== false;
	const lang: SupportedLang = req.lang ?? 'en';

	// Tier 1: Sub-millisecond deterministic fluent realizer (v3 IR, 20 languages).
	let fastPathMs = 0;
	if (isV3 && allowFast) {
		const tFast0 = performance.now();
		const fast = tryFastRealize({
			segments: v3Segments,
			preparedIr,
			slotValues: req.slotValues,
			dict,
			lang,
		});
		fastPathMs = roundMs(performance.now() - tFast0);
		if (fast.ok) {
			const tWrap0 = performance.now();
			const text =
				req.greeting === undefined && req.signoff === undefined
					? fast.text
					: wrapWithCopy(fast.text, req.greeting, req.signoff);
			const wrapMs = roundMs(performance.now() - tWrap0);
			const timings: StageTimings = {
				parseBodyMs,
				loadSpansMs,
				decodeIrMs,
				fastPathMs,
				cacheMs: 0,
				buildPromptMs: 0,
				llmExpandMs: 0,
				postProcessMs: 0,
				validateMs: fastPathMs,
				repairMs: 0,
				wrapMs,
				totalMs: roundMs(performance.now() - tTotal0),
				tier: 'fast-realizer',
			};
			return {
				status: 200,
				timings,
				json: {
					ok: true,
					text,
					path: 'fast-realizer',
					lang,
					usage: null,
					versions: { dict: req.dictVersion, kb: req.kbVersion },
					verdicts: [fast.verdict],
					timings,
				},
			};
		}
	}

	// Tier 2: Slot-parameterized expansion cache (namespaced by language).
	let cacheMs = 0;
	if (deps.cache !== undefined && allowFast) {
		const tCache0 = performance.now();
		const hit = deps.cache.get(preparedIr, req.slotValues, lang);
		cacheMs = roundMs(performance.now() - tCache0);
		if (hit !== undefined) {
			const tWrap0 = performance.now();
			const text =
				req.greeting === undefined && req.signoff === undefined
					? hit.text
					: wrapWithCopy(hit.text, req.greeting, req.signoff);
			const wrapMs = roundMs(performance.now() - tWrap0);
			const timings: StageTimings = {
				parseBodyMs,
				loadSpansMs,
				decodeIrMs,
				fastPathMs,
				cacheMs,
				buildPromptMs: 0,
				llmExpandMs: 0,
				postProcessMs: 0,
				validateMs: cacheMs,
				repairMs: 0,
				wrapMs,
				totalMs: roundMs(performance.now() - tTotal0),
				tier: 'cache',
			};
			return {
				status: 200,
				timings,
				json: {
					ok: true,
					text,
					path: 'cached',
					lang,
					usage: null,
					versions: { dict: req.dictVersion, kb: req.kbVersion },
					verdicts: [hit.verdict],
					timings,
				},
			};
		}
	}

	// Tier 3: LLM expansion + deterministic greeting repair + fallback ladder.
	const llm = deps.llm;
	if (llm === undefined) {
		return {
			status: 500,
			json: {
				error: 'server misconfigured: no LLM provider binding configured',
			},
		};
	}
	let result: LadderResult;
	const budgetMs =
		req.latencyBudgetMs ??
		(isV3 && allowFast ? FAST_LATENCY_BUDGET_MS : undefined);
	const ladderPromise = runLadder(preparedIr, {
		expandPrepared: async (irText: string, hint?: string) => {
			const r =
				hint === undefined
					? await expand(
							llm,
							req.model,
							irText,
							undefined,
							NO_THINK_EXTRA_BODY,
							lang,
						)
					: await expand(
							llm,
							req.model,
							irText,
							hint,
							NO_THINK_EXTRA_BODY,
							lang,
						);
			return {
				text: r.text,
				finishReason: r.finishReason,
				usage: r.usage ?? null,
			};
		},
		templateRender: (irText: string) => renderTemplateFallback(irText),
		slotValues: req.slotValues,
		...(req.repairAttempts === undefined
			? {}
			: { repairAttempts: req.repairAttempts }),
		skipStyleRepair: req.fastMode ?? isV3,
		...(allowFast ? { fastRepair: greetingOnlyRepair(lang) } : {}),
		lang,
	});

	try {
		if (budgetMs !== undefined && budgetMs > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timedOut = Symbol('budget');
			const race = await Promise.race([
				ladderPromise.finally(() => {
					if (timer !== undefined) {
						clearTimeout(timer);
					}
				}),
				new Promise<typeof timedOut>((resolve) => {
					timer = setTimeout(() => resolve(timedOut), budgetMs);
				}),
			]);
			if (race === timedOut) {
				// Prevent unhandled rejection if the background LLM call later fails.
				void ladderPromise.catch(() => {});
				const rendered = renderTemplateFallback(preparedIr);
				const vBudget = validateExpansion({
					splicedIr: preparedIr,
					slotValues: req.slotValues,
					output: rendered,
					finishReason: null,
					source: 'template',
					lang,
				});
				result = {
					ok: vBudget.pass,
					text: rendered,
					path: 'template',
					verdicts: [vBudget],
					usage: null,
					timings: { llmMs: budgetMs, validateMs: 0, repairMs: 0 },
				};
			} else {
				result = race;
			}
		} else {
			result = await ladderPromise;
		}
	} catch (e) {
		console.error(
			'expander upstream error:',
			e instanceof Error ? e.message : String(e),
		);
		return { status: 502, json: { error: 'expander upstream error' } };
	}

	if (result.ok && result.path === 'direct' && deps.cache !== undefined) {
		deps.cache.set(preparedIr, req.slotValues, result.text, lang);
	}

	const tWrap0 = performance.now();
	const text =
		req.greeting === undefined && req.signoff === undefined
			? result.text
			: wrapWithCopy(result.text, req.greeting, req.signoff);
	const wrapMs = roundMs(performance.now() - tWrap0);
	const provider = (llm as { lastProvider?: string }).lastProvider;
	const timings: StageTimings = {
		parseBodyMs,
		loadSpansMs,
		decodeIrMs,
		fastPathMs,
		cacheMs,
		buildPromptMs: 0,
		llmExpandMs: roundMs(result.timings?.llmMs ?? 0),
		postProcessMs: 0,
		validateMs: roundMs(result.timings?.validateMs ?? 0),
		repairMs: roundMs(result.timings?.repairMs ?? 0),
		wrapMs,
		totalMs: roundMs(performance.now() - tTotal0),
		tier: result.path === 'template' ? 'template' : 'llm',
		...(provider === undefined ? {} : { provider }),
	};
	return {
		status: 200,
		timings,
		json: {
			ok: result.ok,
			text,
			path: result.path,
			usage: result.usage,
			versions: { dict: req.dictVersion, kb: req.kbVersion },
			verdicts: result.verdicts,
			timings,
		},
	};
}

function wrapWithCopy(
	text: string,
	greeting: string | undefined,
	signoff: string | undefined,
): string {
	const parts = [greeting ?? '', text, signoff ?? '']
		.map((p) => p.trim())
		.filter((p) => p.length > 0);
	return parts.join('\n\n');
}

function emitRequestLog(
	enabled: boolean | undefined,
	entry: Record<string, unknown>,
): void {
	if (enabled !== true) {
		return;
	}
	console.info(JSON.stringify({ event: 'http_request', ...entry }));
}

export async function routeRequest(
	deps: AppDeps,
	request: Request,
): Promise<Response> {
	const t0 = performance.now();
	const url = new URL(request.url);
	const requestId = resolveRequestId(request);
	const sec = deps.security;
	const cors = resolveCorsHeaders(request, sec?.cors ?? { allowedOrigins: [] });
	const commonHeaders: Record<string, string> = {
		...baseSecurityHeaders(requestId),
		...cors.headers,
	};

	const respondJson = (
		body: unknown,
		status: number,
		extraHeaders?: Record<string, string>,
		logMeta?: Record<string, unknown>,
	): Response => {
		emitRequestLog(sec?.logRequests, {
			requestId,
			method: request.method,
			path: url.pathname,
			status,
			durationMs: roundMs(performance.now() - t0),
			...logMeta,
		});
		return Response.json(body, {
			status,
			headers: { ...commonHeaders, ...extraHeaders },
		});
	};

	if (request.method === 'OPTIONS') {
		if (!cors.allowed) {
			return respondJson({ error: 'origin not allowed' }, 403);
		}
		emitRequestLog(sec?.logRequests, {
			requestId,
			method: request.method,
			path: url.pathname,
			status: 204,
			durationMs: roundMs(performance.now() - t0),
		});
		return new Response(null, { status: 204, headers: commonHeaders });
	}

	if (url.pathname === '/health' && request.method === 'GET') {
		return respondJson({ ok: true, dictVersion: deps.dict.version }, 200, {
			'Cache-Control': 'no-store',
		});
	}
	if (url.pathname === '/ready' && request.method === 'GET') {
		const checks = deps.readiness ?? {
			authConfigured:
				sec === undefined ||
				sec.auth.mode === 'disabled' ||
				sec.auth.keys.length > 0,
			llmConfigured: deps.llm !== undefined,
			spanStoreConfigured: false,
		};
		const ready = checks.authConfigured && checks.llmConfigured;
		return respondJson(
			{
				ok: ready,
				dictVersion: deps.dict.version,
				supportedDictVersions: Object.keys(
					deps.dicts ?? { [deps.dict.version]: deps.dict },
				),
				checks,
			},
			ready ? 200 : 503,
			{ 'Cache-Control': 'no-store' },
		);
	}
	if (url.pathname === '/languages' && request.method === 'GET') {
		return respondJson({ languages: listSupportedLanguages() }, 200);
	}

	if (url.pathname === '/expand' || url.pathname === '/expand/stream') {
		if (request.method !== 'POST') {
			return respondJson({ error: 'method not allowed' }, 405, {
				Allow: 'POST, OPTIONS',
			});
		}

		// 1. Authenticate caller before parsing body or touching rate-limited LLM budget.
		let keyId: string | undefined;
		if (sec !== undefined) {
			const auth = await verifyRequestAuth(request, sec.auth);
			if (!auth.ok) {
				return respondJson(
					{ error: auth.error },
					auth.status,
					auth.status === 401
						? { 'WWW-Authenticate': 'Bearer realm="compress"' }
						: undefined,
					{ authReason: auth.reason },
				);
			}
			keyId = auth.keyId;
		}

		// 2. Enforce per-key / per-IP rate limit.
		let rlHeaders: Record<string, string> = {};
		if (sec?.rateLimiter !== undefined) {
			const decision = sec.rateLimiter.check(
				clientRateLimitKey(request, keyId),
			);
			rlHeaders = rateLimitHeaders(decision);
			if (!decision.allowed) {
				return respondJson(
					{ error: 'rate limit exceeded' },
					429,
					{ ...rlHeaders, 'Cache-Control': 'no-store' },
					{ rateLimited: true, keyId },
				);
			}
		}

		// 3. Enforce hard body size cap before JSON parsing.
		const parsedBody = await readJsonBodyWithLimit(
			request,
			sec?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
		);
		if (!parsedBody.ok) {
			return respondJson(
				{ error: parsedBody.error },
				parsedBody.status,
				{ ...rlHeaders, 'Cache-Control': 'no-store' },
				{ keyId },
			);
		}

		const r = await handleExpand(deps, parsedBody.body);
		const extraHeaders: Record<string, string> = {
			...rlHeaders,
			'Cache-Control': 'no-store',
		};
		if (r.timings !== undefined) {
			extraHeaders['Server-Timing'] = formatServerTiming(r.timings);
		}

		if (url.pathname === '/expand') {
			return respondJson(r.json, r.status, extraHeaders, {
				keyId,
				tier: r.timings?.tier,
				provider: r.timings?.provider,
			});
		}

		// /expand/stream SSE response
		if (r.status !== 200) {
			return respondJson(r.json, r.status, extraHeaders, { keyId });
		}
		const payload = r.json as { text?: string };
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				if (typeof payload.text === 'string' && payload.text.length > 0) {
					controller.enqueue(
						encoder.encode(
							`event: delta\ndata: ${JSON.stringify({ text: payload.text })}\n\n`,
						),
					);
				}
				controller.enqueue(
					encoder.encode(`event: done\ndata: ${JSON.stringify(r.json)}\n\n`),
				);
				controller.close();
			},
		});
		emitRequestLog(sec?.logRequests, {
			requestId,
			method: request.method,
			path: url.pathname,
			status: 200,
			durationMs: roundMs(performance.now() - t0),
			keyId,
			tier: r.timings?.tier,
			provider: r.timings?.provider,
		});
		return new Response(stream, {
			status: 200,
			headers: {
				...commonHeaders,
				...extraHeaders,
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache, no-store',
			},
		});
	}

	return respondJson({ error: 'not found' }, 404);
}
