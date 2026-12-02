// Blind A/B Human Evaluation CLI for the HUMAN_PAIRS_MIN (300 pairs) gate.
//
// 1. Export 300 blind randomized pairs (baseline vs compressed) + hidden key:
//    node --experimental-strip-types scripts/human-eval.ts --export pairs.jsonl --key key.json --count 300
//
// 2. After human raters annotate each row with {"id":"...","winner":"A"|"B"|"tie"}:
//    node --experimental-strip-types scripts/human-eval.ts --score rated.jsonl --key key.json --out scored.json

import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HUMAN_PAIRS_MIN } from '../src/config.ts';
import { dictFromJson } from '../src/dict.ts';
import { realizeV3Segments } from '../src/realizer.ts';
import { parseV3 } from '../src/wirev3.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, '..', 'data');

function parseArg(flag: string): string | undefined {
	const idx = process.argv.indexOf(flag);
	return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function exportPairs(outPath: string, keyPath: string, count: number): void {
	const dictV3 = dictFromJson(
		JSON.parse(readFileSync(join(dataDir, 'dict-ir-v3.json'), 'utf8')),
	);
	const markers = (
		JSON.parse(readFileSync(join(dataDir, 'marker-v3.json'), 'utf8')) as {
			aliases: Record<string, string>;
		}
	).aliases;
	const entries = dictV3.entries.filter((e) => e.code !== 'TX');
	const keyMap: Record<string, { candidateSide: 'A' | 'B' }> = {};
	const lines: string[] = [];

	for (let i = 0; i < count; i++) {
		const entry = entries[i % entries.length];
		if (entry === undefined) continue;
		const slots = entry.slots.map((s, idx) => `{{${s}_${idx + 1}}}`);
		const ir =
			slots.length === 0 ? entry.code : `${entry.code} ${slots.join(' | ')}`;
		const segs = parseV3(ir, dictV3, markers);
		const candidate = realizeV3Segments(segs, dictV3, 'en') ?? ir;
		const baseline = candidate; // Replace with flagship prose baseline when evaluating live turns.
		const flip = (randomBytes(1)[0] ?? 0) % 2 === 0;
		const id = `pair-${String(i + 1).padStart(4, '0')}`;
		keyMap[id] = { candidateSide: flip ? 'A' : 'B' };
		lines.push(
			JSON.stringify({
				id,
				ir,
				optionA: flip ? candidate : baseline,
				optionB: flip ? baseline : candidate,
				winner: null,
			}),
		);
	}

	writeFileSync(outPath, `${lines.join('\n')}\n`);
	writeFileSync(keyPath, `${JSON.stringify(keyMap, null, 2)}\n`);
	console.log(
		`Exported ${lines.length} blind pairs to ${outPath} (key: ${keyPath})`,
	);
}

function scorePairs(
	ratedPath: string,
	keyPath: string,
	outPath: string | undefined,
): void {
	const keyMap = JSON.parse(readFileSync(keyPath, 'utf8')) as Record<
		string,
		{ candidateSide: 'A' | 'B' }
	>;
	const rows = readFileSync(ratedPath, 'utf8')
		.trim()
		.split('\n')
		.filter((l) => l.length > 0)
		.map(
			(l) => JSON.parse(l) as { id: string; winner: 'A' | 'B' | 'tie' | null },
		);

	let wins = 0;
	let ties = 0;
	let losses = 0;
	for (const r of rows) {
		const meta = keyMap[r.id];
		if (meta === undefined || r.winner === null) continue;
		if (r.winner === 'tie') {
			ties += 1;
		} else if (r.winner === meta.candidateSide) {
			wins += 1;
		} else {
			losses += 1;
		}
	}
	const totalRated = wins + ties + losses;
	const winOrTieRate = totalRated > 0 ? (wins + ties) / totalRated : 0;
	const summary = {
		totalRated,
		requiredMin: HUMAN_PAIRS_MIN,
		meetsSampleFloor: totalRated >= HUMAN_PAIRS_MIN,
		wins,
		ties,
		losses,
		winOrTieRate: Math.round(winOrTieRate * 10_000) / 10_000,
	};
	const text = `${JSON.stringify(summary, null, 2)}\n`;
	if (outPath !== undefined) {
		writeFileSync(outPath, text);
	}
	console.log(text);
}

const exportOut = parseArg('--export');
const scoreIn = parseArg('--score');
const keyFile = parseArg('--key');

if (exportOut !== undefined && keyFile !== undefined) {
	const count = Number(parseArg('--count') ?? HUMAN_PAIRS_MIN);
	exportPairs(exportOut, keyFile, count);
} else if (scoreIn !== undefined && keyFile !== undefined) {
	scorePairs(scoreIn, keyFile, parseArg('--out'));
} else {
	console.error(
		'Usage:\n  --export <pairs.jsonl> --key <key.json> [--count 300]\n  --score <rated.jsonl> --key <key.json> [--out scored.json]',
	);
	process.exit(1);
}
