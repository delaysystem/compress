// Worker entry (production wiring). Secrets via env bindings (owner:
// `wrangler secret put`). Dicts: bundled versioned snapshots (v0 + ir-v3)
// plus marker-v3 alias table vendored under worker/data/. LLM: multi-provider
// failover pool across OpenAI-compatible providers. Spans: SPAN_KV binding
// (unprovisioned until owner step -> explicit 501 path, tested).
// Security: fail-closed Bearer/X-API-Key auth, per-client rate limiting,
// strict origin-allowlist CORS, body size cap, and structured request logs.

import dictV3Json from '../data/dict-ir-v3.json';
import dictJson from '../data/dict-v0.json';
import markerV3Json from '../data/marker-v3.json';
import { type AppDeps, routeRequest } from './app.ts';
import { ExpansionCache } from './cache.ts';
import { type Dictionary, dictFromJson } from './dict.ts';
import type { Env } from './env.ts';
import { ALL_PROVIDER_CONFIGS, buildProviderPoolFromEnv } from './providers.ts';
import {
	DEFAULT_MAX_BODY_BYTES,
	DEFAULT_RATE_LIMIT_RPM,
	DEFAULT_RATE_LIMIT_WINDOW_MS,
	parseCsvList,
	parsePositiveInt,
	type SecurityPolicy,
	SlidingWindowRateLimiter,
} from './security.ts';
import { spanStoreFromJson } from './spanref.ts';

let cachedDicts:
	| {
			v0: Dictionary;
			v3: Dictionary;
			byVersion: Record<string, Dictionary>;
			markers: Record<string, string>;
	  }
	| undefined;

const isolateCache = new ExpansionCache(512);
let cachedPool: ReturnType<typeof buildProviderPoolFromEnv> | undefined;
let cachedPoolFingerprint: string | undefined;
let cachedRateLimiter: SlidingWindowRateLimiter | undefined;
let cachedRateLimitRpm: number | undefined;

function providerFingerprint(env: Env): string {
	const rec = env as unknown as Record<string, unknown>;
	return ALL_PROVIDER_CONFIGS.map((c) => {
		const v = rec[c.keyName];
		return typeof v === 'string' && v.length > 0 ? c.id : '';
	})
		.filter((s) => s.length > 0)
		.join(',');
}

function getProviderPool(env: Env) {
	const fp = providerFingerprint(env);
	if (cachedPoolFingerprint !== fp) {
		cachedPool = buildProviderPoolFromEnv(env);
		cachedPoolFingerprint = fp;
	}
	return cachedPool;
}

function getRateLimiter(env: Env): SlidingWindowRateLimiter {
	const rpm = parsePositiveInt(env.RATE_LIMIT_RPM, DEFAULT_RATE_LIMIT_RPM);
	if (cachedRateLimiter === undefined || cachedRateLimitRpm !== rpm) {
		cachedRateLimiter = new SlidingWindowRateLimiter({
			limit: rpm,
			windowMs: DEFAULT_RATE_LIMIT_WINDOW_MS,
		});
		cachedRateLimitRpm = rpm;
	}
	return cachedRateLimiter;
}

function buildSecurityPolicy(env: Env): SecurityPolicy {
	const keys = [...parseCsvList(env.API_KEYS), ...parseCsvList(env.API_KEY)];
	const allowUnauth = env.ALLOW_UNAUTHENTICATED === 'true';
	return {
		auth: {
			mode: allowUnauth ? 'disabled' : 'required',
			keys,
		},
		rateLimiter: getRateLimiter(env),
		cors: {
			allowedOrigins: parseCsvList(env.CORS_ALLOWED_ORIGINS),
		},
		maxBodyBytes: parsePositiveInt(env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES),
		logRequests: true,
	};
}

function getDicts() {
	if (cachedDicts === undefined) {
		const v0 = dictFromJson(dictJson);
		const v3 = dictFromJson(dictV3Json);
		const markers = (markerV3Json as { aliases?: Record<string, string> })
			.aliases;
		cachedDicts = {
			v0,
			v3,
			byVersion: {
				[v0.version]: v0,
				[v3.version]: v3,
			},
			markers: markers ?? {},
		};
	}
	return cachedDicts;
}

function buildDeps(env: Env): AppDeps {
	const dicts = getDicts();
	const llm = getProviderPool(env);
	const security = buildSecurityPolicy(env);
	return {
		dict: dicts.v0,
		dicts: dicts.byVersion,
		markers: dicts.markers,
		cache: isolateCache,
		llm,
		security,
		readiness: {
			authConfigured:
				security.auth.mode === 'disabled' || security.auth.keys.length > 0,
			llmConfigured: llm !== undefined,
			spanStoreConfigured: env.SPAN_KV !== undefined,
		},
		loadSpans: async (kbVersion: string) => {
			if (env.SPAN_KV === undefined) {
				return { ok: false as const, reason: 'not-configured' as const };
			}
			let raw: unknown;
			try {
				raw = await env.SPAN_KV.get(`spans/${kbVersion}`, 'json');
			} catch (e) {
				console.error(
					'span store read failed:',
					e instanceof Error ? e.message : String(e),
				);
				return { ok: false as const, reason: 'unavailable' as const };
			}
			if (raw === null) {
				return { ok: false, reason: 'unknown-version' as const };
			}
			try {
				return { ok: true, store: spanStoreFromJson(kbVersion, raw) };
			} catch (e) {
				console.error(
					'span store corrupt:',
					e instanceof Error ? e.message : String(e),
				);
				return { ok: false, reason: 'unavailable' as const };
			}
		},
	};
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		let deps: AppDeps;
		try {
			deps = buildDeps(env);
		} catch (e) {
			console.error(
				'misconfigured worker:',
				e instanceof Error ? e.message : String(e),
			);
			return Response.json({ error: 'server misconfigured' }, { status: 500 });
		}
		return routeRequest(deps, request);
	},
} satisfies ExportedHandler<Env>;
