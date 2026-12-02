import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.jsonc' },
			miniflare: {
				bindings: {
					API_KEYS: 'test-worker-api-key',
					CORS_ALLOWED_ORIGINS: 'https://app.example.com',
					RATE_LIMIT_RPM: '120',
				},
			},
		}),
	],
	test: {
		name: 'workers',
		include: ['test/workers/**/*.test.ts'],
		exclude: ['**/node_modules/**'],
	},
});
