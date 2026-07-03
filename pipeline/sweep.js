#!/usr/bin/env node
// The continuous background sweep: scan the whole index for concepts that may
// be the same idea twice, and merge anything that turns out to be. Ambiguity
// is resolved by decomposing both candidates — identity shows itself at the
// granular level. Safe to run on a schedule; every run is recorded.
//
//   node pipeline/sweep.js [--limit N]
import { loadEnv } from '../lib/env.js';
import { loadMap, saveMap } from '../lib/store.js';
import { startRun, finishRun, recordFailure, callHaiku } from '../lib/haiku.js';
import { normalizeName } from '../lib/graph.js';
import { buildIndexSnapshot, triageTask, triageSchema } from '../lib/prompts.js';
import { checkAndMerge } from './process.js';

loadEnv();

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'for', 'in', 'on', 'with', 'and', 'or', 'to', 'via',
  'model', 'models', 'method', 'learning', 'neural', 'based'
]);

function words(concept) {
  const all = [concept.name, ...(concept.aliases || [])].join(' ');
  return new Set(normalizeName(all).split(' ').filter((w) => w.length > 2 && !STOPWORDS.has(w)));
}

function neighborhood(map, id) {
  const set = new Set();
  for (const e of map.edges) {
    if (e.from === id) set.add('>' + e.to);
    if (e.to === id) set.add('<' + e.from);
  }
  return set;
}

function overlap(a, b) {
  if (!a.size || !b.size) return 0;
  let hits = 0;
  for (const x of a) if (b.has(x)) hits++;
  return hits / Math.min(a.size, b.size);
}

// Candidate pairs: similar names/aliases, or heavily shared graph neighborhood.
export function candidatePairs(map) {
  const concepts = Object.values(map.concepts);
  const wordSets = new Map(concepts.map((c) => [c.id, words(c)]));
  const pairs = [];
  for (let i = 0; i < concepts.length; i++) {
    for (let j = i + 1; j < concepts.length; j++) {
      const a = concepts[i], b = concepts[j];
      if (a.floor !== b.floor) continue;
      const nameScore = overlap(wordSets.get(a.id), wordSets.get(b.id));
      let score = nameScore;
      if (nameScore >= 0.34) {
        score += overlap(neighborhood(map, a.id), neighborhood(map, b.id)) * 0.5;
      }
      if (score >= 0.6) pairs.push({ a: a.id, b: b.id, score });
    }
  }
  return pairs.sort((x, y) => y.score - x.score);
}

// Stage 0: triage every unexplored concept against the granularity bar.
// Fragments get floored (kept nameable, never explained); real techniques
// stay queued for later breakdown.
async function triage(run) {
  let map = loadMap();
  const shallow = Object.values(map.concepts).filter((c) => !c.floor && !c.decomposed);
  if (!shallow.length) return;
  console.log(`triage: ${shallow.length} unexplored concept(s)`);
  // Triage judges each concept standalone — no need to ship the whole index.
  const snapshot = 'You are triaging concepts against the granularity bar. Judge each on its own terms; the full map index is not needed for this task.';
  let floored = 0;
  for (let i = 0; i < shallow.length; i += 50) {
    const batch = shallow.slice(i, i + 50);
    try {
      const result = await callHaiku({
        run, snapshot, paperText: null,
        task: triageTask(batch),
        schema: triageSchema
      });
      map = loadMap();
      for (const d of result.decisions) {
        const c = map.concepts[d.id];
        if (!c || c.floor || c.decomposed) continue;
        if (d.verdict === 'floor') {
          c.floor = true;
          c.floorReason = d.reason;
          c.decomposed = true;
          c.mechanism = '';
          c.whyItMatters = '';
          floored++;
        }
      }
      saveMap(map);
    } catch (err) {
      recordFailure(run, `triage batch at ${i}: ${err.message}`);
    }
  }
  console.log(`triage: floored ${floored}`);
}

async function main() {
  const args = process.argv.slice(2);
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? Number(args[limitIdx + 1]) : 25;
  const skipTriage = args.includes('--no-triage');

  if (!skipTriage) {
    const triageRun = startRun('sweep', 'granularity triage');
    await triage(triageRun);
    finishRun(triageRun);
  }

  const map = loadMap();
  const pairs = candidatePairs(map).slice(0, limit);
  if (!pairs.length) {
    console.log('sweep: no candidate duplicates found');
    return;
  }
  console.log(`sweep: ${pairs.length} candidate pair(s)`);

  const run = startRun('sweep', `merge sweep over ${pairs.length} pairs`);
  let merged = 0;
  for (const { a, b, score } of pairs) {
    const fresh = loadMap();
    // Either side may have been absorbed by an earlier merge in this sweep.
    if (!fresh.concepts[a] || !fresh.concepts[b]) continue;
    try {
      const didMerge = await checkAndMerge(fresh, a, b, run);
      saveMap(fresh);
      if (didMerge) {
        merged++;
        console.log(`  merged (${score.toFixed(2)}): ${a} <-> ${b}`);
      }
    } catch (err) {
      recordFailure(run, `pair ${a}/${b}: ${err.message}`);
    }
  }
  finishRun(run);
  console.log(`sweep complete: ${merged} merge(s), $${run.costUSD} over ${run.calls} calls`);
}

main().catch((err) => { console.error('fatal: ' + err.message); process.exit(1); });
