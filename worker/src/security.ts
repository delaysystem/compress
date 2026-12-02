// Production API security primitives (runs in both workerd and Node.js 22+).
// Provides constant-time Bearer/API-key verification, bounded-memory sliding
// window rate limiting, strict origin-allowlist CORS, and safe request IDs.
// Secret values and request payloads are never logged or returned in errors.

export interface AuthConfig {
	/** 'required' enforces API key verification (fail-closed when keys empty).
	 * 'disabled' skips auth (local dev / unit tests only). */
	mode: 'required' | 'disabled';
	keys: readonly string[];
}

export type AuthOutcome =
	| { ok: true; keyId: string }
	| {
			ok: false;
			status: 401 | 503;
			error: string;
			reason: 'unconfigured' | 'missing' | 'invalid';
	  };

export interface RateLimitConfig {
	limit: number;
	windowMs: number;
	maxKeys?: number;
}

export interface RateLimitDecision {
	allowed: boolean;
	limit: number;
	remaining: number;
	resetEpochSec: number;
	retryAfterSec: number;
}

export interface CorsConfig {
	allowedOrigins: readonly string[];
}

export interface SecurityPolicy {
	auth: AuthConfig;
	rateLimiter?: SlidingWindowRateLimiter;
	cors: CorsConfig;
	maxBodyBytes: number;
	logRequests?: boolean;
}

export const DEFAULT_MAX_BODY_BYTES = 65_536; // 64 KiB
export const DEFAULT_RATE_LIMIT_RPM = 60;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function parseCsvList(raw: string | undefined): string[] {
	if (raw === undefined || raw.trim().length === 0) {
		return [];
	}
	return raw
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

export function parsePositiveInt(
	raw: string | undefined,
	fallback: number,
): number {
	if (raw === undefined || raw.trim().length === 0) {
		return fallback;
	}
	const n = Number(raw);
	if (!Number.isInteger(n) || n <= 0) {
		return fallback;
	}
	return n;
}

export function extractApiKey(request: Request): string | undefined {
	const authHeader = request.headers.get('Authorization');
	if (authHeader !== null) {
		const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
		if (m?.[1] !== undefined && m[1].length > 0) {
			return m[1];
		}
	}
	const apiKeyHeader = request.headers.get('X-API-Key')?.trim();
	if (apiKeyHeader !== undefined && apiKeyHeader.length > 0) {
		return apiKeyHeader;
	}
	return undefined;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
	const encoded = new TextEncoder().encode(value);
	const digest = await crypto.subtle.digest('SHA-256', encoded);
	return new Uint8Array(digest);
}

function constantTimeEqual32(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) {
		return false;
	}
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	}
	return diff === 0;
}

function bytesToHexPrefix(bytes: Uint8Array, byteCount = 4): string {
	let out = '';
	const n = Math.min(byteCount, bytes.length);
	for (let i = 0; i < n; i++) {
		out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
	}
	return out;
}

/** Verify Bearer / X-API-Key against configured keys in constant time. */
export async function verifyRequestAuth(
	request: Request,
	config: AuthConfig,
): Promise<AuthOutcome> {
	if (config.mode === 'disabled') {
		return { ok: true, keyId: 'dev-unauth' };
	}
	if (config.keys.length === 0) {
		return {
			ok: false,
			status: 503,
			error: 'server auth not configured',
			reason: 'unconfigured',
		};
	}
	const token = extractApiKey(request);
	if (token === undefined) {
		return {
			ok: false,
			status: 401,
			error: 'missing API key',
			reason: 'missing',
		};
	}
	const providedDigest = await sha256Bytes(token);
	let matched = false;
	for (const candidate of config.keys) {
		const candidateDigest = await sha256Bytes(candidate);
		if (constantTimeEqual32(providedDigest, candidateDigest)) {
			matched = true;
		}
	}
	if (!matched) {
		return {
			ok: false,
			status: 401,
			error: 'invalid API key',
			reason: 'invalid',
		};
	}
	return { ok: true, keyId: `key:${bytesToHexPrefix(providedDigest, 4)}` };
}

interface RateBucket {
	windowStartMs: number;
	count: number;
}

/** Isolate-local fixed/sliding-window rate limiter with bounded memory.
 * Pair with Cloudflare Rate Limiting Rules at the edge for global PoP quotas. */
export class SlidingWindowRateLimiter {
	private readonly limit: number;
	private readonly windowMs: number;
	private readonly maxKeys: number;
	private readonly now: () => number;
	private readonly buckets = new Map<string, RateBucket>();

	constructor(config: RateLimitConfig, now: () => number = () => Date.now()) {
		this.limit = Math.max(1, config.limit);
		this.windowMs = Math.max(1_000, config.windowMs);
		this.maxKeys = Math.max(64, config.maxKeys ?? 10_000);
		this.now = now;
	}

	check(clientKey: string): RateLimitDecision {
		const t = this.now();
		let bucket = this.buckets.get(clientKey);
		if (bucket === undefined || t - bucket.windowStartMs >= this.windowMs) {
			if (this.buckets.size >= this.maxKeys) {
				this.evictOldest(t);
			}
			bucket = { windowStartMs: t, count: 0 };
			this.buckets.set(clientKey, bucket);
		}
		const resetMs = bucket.windowStartMs + this.windowMs;
		const resetEpochSec = Math.ceil(resetMs / 1000);
		if (bucket.count >= this.limit) {
			return {
				allowed: false,
				limit: this.limit,
				remaining: 0,
				resetEpochSec,
				retryAfterSec: Math.max(1, Math.ceil((resetMs - t) / 1000)),
			};
		}
		bucket.count += 1;
		return {
			allowed: true,
			limit: this.limit,
			remaining: Math.max(0, this.limit - bucket.count),
			resetEpochSec,
			retryAfterSec: 0,
		};
	}

	private evictOldest(nowMs: number): void {
		for (const [k, b] of this.buckets) {
			if (nowMs - b.windowStartMs >= this.windowMs) {
				this.buckets.delete(k);
			}
		}
		if (this.buckets.size >= this.maxKeys) {
			const first = this.buckets.keys().next();
			if (!first.done) {
				this.buckets.delete(first.value);
			}
		}
	}
}

export function clientRateLimitKey(request: Request, keyId?: string): string {
	if (keyId !== undefined && keyId !== 'dev-unauth') {
		return keyId;
	}
	const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
	if (cfIp !== undefined && cfIp.length > 0) {
		return `ip:${cfIp}`;
	}
	const xff = request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim();
	if (xff !== undefined && xff.length > 0) {
		return `ip:${xff}`;
	}
	return 'ip:anonymous';
}

export function rateLimitHeaders(
	decision: RateLimitDecision,
): Record<string, string> {
	const headers: Record<string, string> = {
		'X-RateLimit-Limit': String(decision.limit),
		'X-RateLimit-Remaining': String(decision.remaining),
		'X-RateLimit-Reset': String(decision.resetEpochSec),
	};
	if (!decision.allowed) {
		headers['Retry-After'] = String(decision.retryAfterSec);
	}
	return headers;
}

export function resolveCorsHeaders(
	request: Request,
	config: CorsConfig,
): { allowed: boolean; headers: Record<string, string> } {
	const origin = request.headers.get('Origin');
	if (origin === null || origin.length === 0) {
		return { allowed: true, headers: {} };
	}
	const isWildcard = config.allowedOrigins.includes('*');
	const isMatch = isWildcard || config.allowedOrigins.includes(origin);
	if (!isMatch) {
		return { allowed: false, headers: { Vary: 'Origin' } };
	}
	return {
		allowed: true,
		headers: {
			'Access-Control-Allow-Origin': isWildcard ? '*' : origin,
			'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
			'Access-Control-Allow-Headers':
				'Authorization, Content-Type, X-API-Key, X-Request-Id',
			'Access-Control-Expose-Headers':
				'Server-Timing, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
			'Access-Control-Max-Age': '600',
			...(isWildcard ? {} : { Vary: 'Origin' }),
		},
	};
}

export function resolveRequestId(request: Request): string {
	const incoming = request.headers.get('X-Request-Id')?.trim();
	if (incoming !== undefined && REQUEST_ID_RE.test(incoming)) {
		return incoming;
	}
	return crypto.randomUUID();
}

export function baseSecurityHeaders(requestId: string): Record<string, string> {
	return {
		'X-Content-Type-Options': 'nosniff',
		'X-Frame-Options': 'DENY',
		'Referrer-Policy': 'no-referrer',
		'X-Request-Id': requestId,
	};
}

/** Read and parse a JSON request body while enforcing a hard byte limit. */
export async function readJsonBodyWithLimit(
	request: Request,
	maxBytes: number,
): Promise<
	{ ok: true; body: unknown } | { ok: false; status: 400 | 413; error: string }
> {
	const contentLength = request.headers.get('Content-Length');
	if (contentLength !== null) {
		const declared = Number(contentLength);
		if (Number.isFinite(declared) && declared > maxBytes) {
			return { ok: false, status: 413, error: 'request body too large' };
		}
	}
	let rawBytes: Uint8Array;
	try {
		rawBytes = new Uint8Array(await request.arrayBuffer());
	} catch {
		return { ok: false, status: 400, error: 'invalid JSON body' };
	}
	if (rawBytes.byteLength > maxBytes) {
		return { ok: false, status: 413, error: 'request body too large' };
	}
	try {
		const text = new TextDecoder().decode(rawBytes);
		return { ok: true, body: JSON.parse(text) as unknown };
	} catch {
		return { ok: false, status: 400, error: 'invalid JSON body' };
	}
}
