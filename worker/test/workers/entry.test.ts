import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const AUTH_HEADERS = {
	Authorization: 'Bearer test-worker-api-key',
	'Content-Type': 'application/json',
};

async function postJson(
	path: string,
	body: unknown,
	headers: Record<string, string> = AUTH_HEADERS,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const res = await SELF.fetch(`https://test${path}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	return {
		status: res.status,
		json: (await res.json()) as Record<string, unknown>,
	};
}

async function dictVersion(): Promise<string> {
	const res = await SELF.fetch('https://test/health');
	const body = (await res.json()) as { dictVersion?: unknown };
	if (typeof body.dictVersion !== 'string') {
		throw new Error('health did not report a dict version');
	}
	return body.dictVersion;
}

describe('entry routing (workerd)', () => {
	it('serves health with the bundled dict version and security headers', async () => {
		const res = await SELF.fetch('https://test/health');
		expect(res.status).toBe(200);
		expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(res.headers.get('X-Request-Id')).toBeTruthy();
		const body = (await res.json()) as { ok?: unknown; dictVersion?: unknown };
		expect(body.ok).toBe(true);
		expect(typeof body.dictVersion).toBe('string');
	});

	it('enforces API key authentication on /expand and strict CORS on OPTIONS', async () => {
		const unauth = await SELF.fetch('https://test/expand', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				ir: 'KA',
				dictVersion: 'ir-v3',
				kbVersion: 'kb1',
				model: 'auto',
			}),
		});
		expect(unauth.status).toBe(401);

		const badCors = await SELF.fetch('https://test/expand', {
			method: 'OPTIONS',
			headers: { Origin: 'https://untrusted.example' },
		});
		expect(badCors.status).toBe(403);

		const okCors = await SELF.fetch('https://test/expand', {
			method: 'OPTIONS',
			headers: { Origin: 'https://app.example.com' },
		});
		expect(okCors.status).toBe(204);
		expect(okCors.headers.get('Access-Control-Allow-Origin')).toBe(
			'https://app.example.com',
		);
	});

	it('serves v3 Tier 1 fast-realizer end-to-end with vendored dict-ir-v3', async () => {
		const r = await postJson('/expand', {
			ir: 'KA HA {{Settings}}',
			dictVersion: 'ir-v3',
			kbVersion: 'kb1',
			model: 'auto',
		});
		expect(r.status).toBe(200);
		expect(r.json.ok).toBe(true);
		expect(r.json.path).toBe('fast-realizer');
		expect(String(r.json.text)).toContain('{{Settings}}');
	});

	it('404s unknown routes and 405s wrong methods', async () => {
		expect((await SELF.fetch('https://test/nope')).status).toBe(404);
		expect((await SELF.fetch('https://test/expand')).status).toBe(405);
	});

	it('400s malformed JSON and missing fields without touching the model', async () => {
		const bad = await SELF.fetch('https://test/expand', {
			method: 'POST',
			headers: AUTH_HEADERS,
			body: '{oops',
		});
		expect(bad.status).toBe(400);
		const missing = await postJson('/expand', { ir: 'x' });
		expect(missing.status).toBe(400);
	});

	it('422s dict version mismatch against the bundled dict', async () => {
		const v = await dictVersion();
		const r = await postJson('/expand', {
			ir: 'plain line',
			dictVersion: `${v}-definitely-not-real`,
			kbVersion: 'kb1',
			model: 'm',
		});
		expect(r.status).toBe(422);
	});

	it('422s unknown codes and 400s malformed IR without model calls', async () => {
		const v = await dictVersion();
		const base = { dictVersion: v, kbVersion: 'kb1', model: 'm' };
		expect((await postJson('/expand', { ...base, ir: ':zz' })).status).toBe(
			422,
		);
		expect(
			(await postJson('/expand', { ...base, ir: '@bogus line' })).status,
		).toBe(400);
	});

	it('422s span requests for unknown kb versions against the bound store', async () => {
		// SPAN_KV is bound in wrangler.jsonc (provisioned 2026-12-01), so the
		// workerd env resolves the binding to an empty namespace and unknown
		// versions 422. The unbound 501 path stays pinned at unit level
		// (app.test.ts 'maps span-store outcomes to 501/422/502').
		const v = await dictVersion();
		const r = await postJson('/expand', {
			ir: '@span:{"d":"D","s":"1"}',
			dictVersion: v,
			kbVersion: 'kb1',
			model: 'm',
		});
		expect(r.status).toBe(422);
		expect(r.json.error).toContain('unknown kb version');
	});
});
