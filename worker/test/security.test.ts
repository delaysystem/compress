import { describe, expect, it } from 'vitest';
import { type AppDeps, routeRequest } from '../src/app.ts';
import {
	type SecurityPolicy,
	SlidingWindowRateLimiter,
	verifyRequestAuth,
} from '../src/security.ts';

const DICT = {
	version: 'ir-v3',
	entries: [
		{ code: 'KA', template: 'Log in to account', slots: [] },
		{ code: 'HA', template: 'Select {target}', slots: ['target'] },
	],
};

function makeDeps(security: SecurityPolicy): AppDeps {
	return {
		dict: DICT,
		dicts: { 'ir-v3': DICT },
		llm: undefined,
		loadSpans: () => Promise.resolve({ ok: false, reason: 'not-configured' }),
		security,
	};
}

const VALID_BODY = JSON.stringify({
	ir: 'KA HA {{Settings}}',
	dictVersion: 'ir-v3',
	kbVersion: 'kb1',
	model: 'auto',
});

describe('API security hardening', () => {
	it('fails closed with 503 when auth is required and no keys are configured', async () => {
		const deps = makeDeps({
			auth: { mode: 'required', keys: [] },
			cors: { allowedOrigins: [] },
			maxBodyBytes: 65_536,
		});
		const res = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'POST',
				body: VALID_BODY,
			}),
		);
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual({ error: 'server auth not configured' });
	});

	it('rejects missing or invalid API keys with 401 and accepts Bearer or X-API-Key', async () => {
		const deps = makeDeps({
			auth: { mode: 'required', keys: ['secret-key-1', 'secret-key-2'] },
			cors: { allowedOrigins: [] },
			maxBodyBytes: 65_536,
		});

		const noKey = await routeRequest(
			deps,
			new Request('https://test/expand', { method: 'POST', body: VALID_BODY }),
		);
		expect(noKey.status).toBe(401);
		expect(noKey.headers.get('WWW-Authenticate')).toContain('Bearer');

		const badKey = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'POST',
				headers: { Authorization: 'Bearer wrong-key' },
				body: VALID_BODY,
			}),
		);
		expect(badKey.status).toBe(401);

		const okBearer = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'POST',
				headers: { Authorization: 'Bearer secret-key-1' },
				body: VALID_BODY,
			}),
		);
		expect(okBearer.status).toBe(200);
		expect(okBearer.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(okBearer.headers.get('Cache-Control')).toBe('no-store');
		expect(okBearer.headers.get('X-Request-Id')).toBeTruthy();

		const okHeader = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'POST',
				headers: { 'X-API-Key': 'secret-key-2' },
				body: VALID_BODY,
			}),
		);
		expect(okHeader.status).toBe(200);
	});

	it('produces deterministic non-secret keyId hashes on valid auth', async () => {
		const r = await verifyRequestAuth(
			new Request('https://test/expand', {
				headers: { Authorization: 'Bearer my-secret-value' },
			}),
			{ mode: 'required', keys: ['my-secret-value'] },
		);
		expect(r.ok).toBe(true);
		if (r.ok) {
			expect(r.keyId).toMatch(/^key:[0-9a-f]{8}$/);
			expect(r.keyId).not.toContain('my-secret-value');
		}
	});

	it('enforces per-client rate limiting with 429 and Retry-After headers', async () => {
		let now = 1_000_000;
		const limiter = new SlidingWindowRateLimiter(
			{ limit: 2, windowMs: 60_000 },
			() => now,
		);
		const deps = makeDeps({
			auth: { mode: 'required', keys: ['k1'] },
			rateLimiter: limiter,
			cors: { allowedOrigins: [] },
			maxBodyBytes: 65_536,
		});
		const mkReq = () =>
			new Request('https://test/expand', {
				method: 'POST',
				headers: { Authorization: 'Bearer k1' },
				body: VALID_BODY,
			});

		const r1 = await routeRequest(deps, mkReq());
		expect(r1.status).toBe(200);
		expect(r1.headers.get('X-RateLimit-Remaining')).toBe('1');

		const r2 = await routeRequest(deps, mkReq());
		expect(r2.status).toBe(200);
		expect(r2.headers.get('X-RateLimit-Remaining')).toBe('0');

		const r3 = await routeRequest(deps, mkReq());
		expect(r3.status).toBe(429);
		expect(Number(r3.headers.get('Retry-After'))).toBeGreaterThan(0);

		// Window rolls over -> allowed again
		now += 60_000;
		const r4 = await routeRequest(deps, mkReq());
		expect(r4.status).toBe(200);
	});

	it('enforces strict CORS allowlist and OPTIONS preflight', async () => {
		const deps = makeDeps({
			auth: { mode: 'required', keys: ['k1'] },
			cors: { allowedOrigins: ['https://app.example.com'] },
			maxBodyBytes: 65_536,
		});

		const okPreflight = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'OPTIONS',
				headers: { Origin: 'https://app.example.com' },
			}),
		);
		expect(okPreflight.status).toBe(204);
		expect(okPreflight.headers.get('Access-Control-Allow-Origin')).toBe(
			'https://app.example.com',
		);
		expect(okPreflight.headers.get('Vary')).toBe('Origin');

		const badPreflight = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'OPTIONS',
				headers: { Origin: 'https://evil.example.com' },
			}),
		);
		expect(badPreflight.status).toBe(403);
		expect(badPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
	});

	it('enforces request body size limit with 413 Payload Too Large', async () => {
		const deps = makeDeps({
			auth: { mode: 'required', keys: ['k1'] },
			cors: { allowedOrigins: [] },
			maxBodyBytes: 64,
		});
		const big = await routeRequest(
			deps,
			new Request('https://test/expand', {
				method: 'POST',
				headers: { Authorization: 'Bearer k1' },
				body: JSON.stringify({
					ir: 'A'.repeat(200),
					dictVersion: 'ir-v3',
					kbVersion: 'kb1',
					model: 'auto',
				}),
			}),
		);
		expect(big.status).toBe(413);
	});

	it('serves /ready reflecting auth and LLM configuration state', async () => {
		const unready = makeDeps({
			auth: { mode: 'required', keys: ['k1'] },
			cors: { allowedOrigins: [] },
			maxBodyBytes: 65_536,
		});
		const r1 = await routeRequest(unready, new Request('https://test/ready'));
		expect(r1.status).toBe(503);
		const j1 = (await r1.json()) as {
			ok: boolean;
			checks: Record<string, boolean>;
		};
		expect(j1.ok).toBe(false);
		expect(j1.checks.authConfigured).toBe(true);
		expect(j1.checks.llmConfigured).toBe(false);
	});
});
