// Production release gate & canary kill-switch evaluator.
// Every threshold is imported from config.ts (single source of truth).
// Used by offline shadow/pilot harnesses (eval-prod-gates.ts) and canary
// rollout monitors to decide go/no-go and automated rollback.

import {
	CANARY_CSAT_SIGMA,
	CANARY_P99_RISE,
	CANARY_REPROMPT_PP,
	ENTITY_FAIL_SHADOW_MAX,
	FAST_LATENCY_BUDGET_MS,
	GOLDEN_TURNS_MIN,
	HUMAN_PAIRS_MIN,
	SEMANTIC_PASS_SHADOW_MIN,
	SHADOW_TURNS_MIN,
	TOOL_MISMATCH_UPPER95,
} from './config.ts';

export interface LatencySummary {
	p50Ms: number;
	p95Ms: number;
	p99Ms: number;
	maxMs: number;
}

export interface ShadowGateMetrics {
	shadowTurns: number;
	goldenTurns: number;
	humanPairs: number;
	humanWinOrTieRate?: number;
	entityFailures: number;
	semanticPasses: number;
	toolCallsChecked: number;
	toolMismatches: number;
	latency: LatencySummary;
	/** Distinguishes synthetic/deterministic benchmarks from live production shadow traffic. */
	source: 'live-shadow' | 'synthetic-pipeline';
}

export interface GateCheck {
	name: string;
	pass: boolean;
	observed: string;
	required: string;
	blocking: boolean;
}

export interface ShadowGateReport {
	readyForCanary: boolean;
	source: ShadowGateMetrics['source'];
	checks: GateCheck[];
}

export interface CanaryMetrics {
	baselineCsat: number;
	baselineCsatSigma: number;
	canaryCsat: number;
	baselineRepromptRate: number;
	canaryRepromptRate: number;
	baselineP99Ms: number;
	canaryP99Ms: number;
	error5xxRate: number;
	templateFallbackRate: number;
}

export interface CanaryDecision {
	action: 'continue' | 'rollback';
	triggers: string[];
}

/** Exact upper 95% one-sided binomial confidence bound.
 * Uses the Rule of Three (3 / n) when failures === 0 (matching config.ts),
 * and the Wilson upper bound (z = 1.96) when failures > 0. */
export function upper95BinomialBound(failures: number, n: number): number {
	if (n <= 0) {
		return 1;
	}
	if (failures <= 0) {
		return Math.min(1, 3 / n);
	}
	const p = Math.min(1, failures / n);
	const z = 1.96;
	const z2 = z * z;
	const denom = 1 + z2 / n;
	const center = p + z2 / (2 * n);
	const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n);
	return Math.min(1, (center + margin) / denom);
}

export function computePercentiles(samples: readonly number[]): LatencySummary {
	if (samples.length === 0) {
		return { p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
	}
	const sorted = [...samples].sort((a, b) => a - b);
	const pick = (q: number): number => {
		const idx = Math.min(
			sorted.length - 1,
			Math.max(0, Math.ceil(q * sorted.length) - 1),
		);
		return Math.round((sorted[idx] ?? 0) * 100) / 100;
	};
	return {
		p50Ms: pick(0.5),
		p95Ms: pick(0.95),
		p99Ms: pick(0.99),
		maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
	};
}

export function evaluateShadowGates(
	metrics: ShadowGateMetrics,
): ShadowGateReport {
	const entityFailRate =
		metrics.shadowTurns > 0 ? metrics.entityFailures / metrics.shadowTurns : 1;
	const semanticPassRate =
		metrics.shadowTurns > 0 ? metrics.semanticPasses / metrics.shadowTurns : 0;
	const toolUpper95 = upper95BinomialBound(
		metrics.toolMismatches,
		metrics.toolCallsChecked,
	);

	const checks: GateCheck[] = [
		{
			name: 'shadow-turns-min',
			pass: metrics.shadowTurns >= SHADOW_TURNS_MIN,
			observed: String(metrics.shadowTurns),
			required: `>= ${SHADOW_TURNS_MIN}`,
			blocking: true,
		},
		{
			name: 'golden-turns-min',
			pass: metrics.goldenTurns >= GOLDEN_TURNS_MIN,
			observed: String(metrics.goldenTurns),
			required: `>= ${GOLDEN_TURNS_MIN}`,
			blocking: true,
		},
		{
			name: 'human-pairs-min',
			pass: metrics.humanPairs >= HUMAN_PAIRS_MIN,
			observed: String(metrics.humanPairs),
			required: `>= ${HUMAN_PAIRS_MIN}`,
			blocking: true,
		},
		{
			name: 'entity-fail-max',
			pass: metrics.shadowTurns > 0 && entityFailRate <= ENTITY_FAIL_SHADOW_MAX,
			observed: entityFailRate.toFixed(6),
			required: `<= ${ENTITY_FAIL_SHADOW_MAX}`,
			blocking: true,
		},
		{
			name: 'semantic-pass-min',
			pass:
				metrics.shadowTurns > 0 && semanticPassRate >= SEMANTIC_PASS_SHADOW_MIN,
			observed: semanticPassRate.toFixed(4),
			required: `>= ${SEMANTIC_PASS_SHADOW_MIN}`,
			blocking: true,
		},
		{
			name: 'tool-mismatch-upper95',
			pass:
				metrics.toolMismatches === 0 &&
				metrics.toolCallsChecked > 0 &&
				toolUpper95 <= TOOL_MISMATCH_UPPER95,
			observed: `${metrics.toolMismatches}/${metrics.toolCallsChecked} (u95=${toolUpper95.toFixed(6)})`,
			required: `0 mismatches, u95 <= ${TOOL_MISMATCH_UPPER95}`,
			blocking: true,
		},
		{
			name: 'latency-p95-budget',
			pass: metrics.latency.p95Ms <= FAST_LATENCY_BUDGET_MS,
			observed: `${metrics.latency.p95Ms}ms`,
			required: `<= ${FAST_LATENCY_BUDGET_MS}ms`,
			blocking: true,
		},
		{
			name: 'live-shadow-traffic',
			pass: metrics.source === 'live-shadow',
			observed: metrics.source,
			required: 'live-shadow',
			blocking: true,
		},
	];

	if (metrics.humanWinOrTieRate !== undefined) {
		checks.push({
			name: 'human-win-or-tie-parity',
			pass: metrics.humanWinOrTieRate >= 0.95,
			observed: metrics.humanWinOrTieRate.toFixed(4),
			required: '>= 0.95',
			blocking: true,
		});
	}

	const readyForCanary = checks.every((c) => !c.blocking || c.pass);
	return { readyForCanary, source: metrics.source, checks };
}

export function evaluateCanaryKillSwitches(m: CanaryMetrics): CanaryDecision {
	const triggers: string[] = [];

	if (
		m.baselineCsatSigma > 0 &&
		m.baselineCsat - m.canaryCsat > CANARY_CSAT_SIGMA * m.baselineCsatSigma
	) {
		triggers.push(
			`csat-drop: ${(m.baselineCsat - m.canaryCsat).toFixed(3)} > ${CANARY_CSAT_SIGMA} sigma`,
		);
	}

	const repromptDelta = m.canaryRepromptRate - m.baselineRepromptRate;
	if (repromptDelta > CANARY_REPROMPT_PP) {
		triggers.push(
			`reprompt-rise: +${(repromptDelta * 100).toFixed(2)}pp > +${(CANARY_REPROMPT_PP * 100).toFixed(2)}pp`,
		);
	}

	if (m.baselineP99Ms > 0) {
		const p99Rise = (m.canaryP99Ms - m.baselineP99Ms) / m.baselineP99Ms;
		if (p99Rise > CANARY_P99_RISE) {
			triggers.push(
				`p99-rise: +${(p99Rise * 100).toFixed(1)}% > +${(CANARY_P99_RISE * 100).toFixed(1)}%`,
			);
		}
	}

	if (m.error5xxRate > 0.01) {
		triggers.push(`5xx-rate: ${(m.error5xxRate * 100).toFixed(2)}% > 1.00%`);
	}

	if (m.templateFallbackRate > 0.1) {
		triggers.push(
			`template-fallback: ${(m.templateFallbackRate * 100).toFixed(2)}% > 10.00%`,
		);
	}

	return {
		action: triggers.length > 0 ? 'rollback' : 'continue',
		triggers,
	};
}
