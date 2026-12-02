import { describe, expect, it } from 'vitest';
import {
	computePercentiles,
	evaluateCanaryKillSwitches,
	evaluateShadowGates,
	upper95BinomialBound,
} from '../src/gates.ts';

describe('production release gates & canary kill switches', () => {
	it('computes rule-of-three and Wilson upper 95% bounds accurately', () => {
		expect(upper95BinomialBound(0, 10_000)).toBeCloseTo(0.0003, 6);
		expect(upper95BinomialBound(0, 100)).toBeCloseTo(0.03, 6);
		expect(upper95BinomialBound(1, 100)).toBeGreaterThan(0.01);
		expect(upper95BinomialBound(0, 0)).toBe(1);
	});

	it('computes latency percentiles accurately', () => {
		const p = computePercentiles(Array.from({ length: 100 }, (_, i) => i + 1));
		expect(p.p50Ms).toBe(50);
		expect(p.p95Ms).toBe(95);
		expect(p.p99Ms).toBe(99);
		expect(p.maxMs).toBe(100);
	});

	it('passes all shadow gates only when live traffic + human pairs + thresholds all meet config.ts', () => {
		const passing = evaluateShadowGates({
			shadowTurns: 10_000,
			goldenTurns: 1_000,
			humanPairs: 300,
			humanWinOrTieRate: 0.97,
			entityFailures: 5,
			semanticPasses: 9_950,
			toolCallsChecked: 10_000,
			toolMismatches: 0,
			latency: { p50Ms: 1.2, p95Ms: 180, p99Ms: 240, maxMs: 310 },
			source: 'live-shadow',
		});
		expect(passing.readyForCanary).toBe(true);
		expect(passing.checks.every((c) => c.pass)).toBe(true);

		// Synthetic pipeline benchmark must NOT falsely clear live-shadow gate.
		const synthetic = evaluateShadowGates({
			shadowTurns: 10_000,
			goldenTurns: 1_000,
			humanPairs: 0,
			entityFailures: 0,
			semanticPasses: 10_000,
			toolCallsChecked: 10_000,
			toolMismatches: 0,
			latency: { p50Ms: 0.3, p95Ms: 1.0, p99Ms: 2.0, maxMs: 5.0 },
			source: 'synthetic-pipeline',
		});
		expect(synthetic.readyForCanary).toBe(false);
		expect(
			synthetic.checks.find((c) => c.name === 'human-pairs-min')?.pass,
		).toBe(false);
		expect(
			synthetic.checks.find((c) => c.name === 'live-shadow-traffic')?.pass,
		).toBe(false);
	});

	it('trips canary rollback on CSAT, reprompt, p99, 5xx, or template fallback regressions', () => {
		const healthy = evaluateCanaryKillSwitches({
			baselineCsat: 4.5,
			baselineCsatSigma: 0.2,
			canaryCsat: 4.45,
			baselineRepromptRate: 0.04,
			canaryRepromptRate: 0.042,
			baselineP99Ms: 200,
			canaryP99Ms: 210,
			error5xxRate: 0.001,
			templateFallbackRate: 0.03,
		});
		expect(healthy.action).toBe('continue');
		expect(healthy.triggers).toHaveLength(0);

		const degraded = evaluateCanaryKillSwitches({
			baselineCsat: 4.5,
			baselineCsatSigma: 0.2,
			canaryCsat: 4.2,
			baselineRepromptRate: 0.04,
			canaryRepromptRate: 0.05,
			baselineP99Ms: 200,
			canaryP99Ms: 250,
			error5xxRate: 0.02,
			templateFallbackRate: 0.15,
		});
		expect(degraded.action).toBe('rollback');
		expect(degraded.triggers).toHaveLength(5);
	});
});
