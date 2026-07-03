#!/usr/bin/env node
// The scraping/ingestion job. Papers enter here — there is no "add paper"
// button in the UI. Safe to re-run: already-ingested papers are skipped.
//
//   node pipeline/ingest.js bootstrap                 fully decompose "Attention Is All You Need"
//   node pipeline/ingest.js spine                     process the next queued spine paper
//   node pipeline/ingest.js spine --all               process every queued spine paper, in order
//   node pipeline/ingest.js spine --propose           Haiku proposes the next spine paper (joins the queue)
//   node pipeline/ingest.js branch --source <file>    general flow, oldest-first, light mode
//   node pipeline/ingest.js paper --arxiv <id>        ad-hoc single paper (light mode)
//   node pipeline/ingest.js status                    map + pipeline summary
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, projectRoot } from '../lib/env.js';
import { loadMap, saveMap, loadPipeline, readCachedPaperText } from '../lib/store.js';
import { startRun, finishRun, recordFailure, callHaiku } from '../lib/haiku.js';
import { buildIndexSnapshot, spineProposalTask, spineProposalSchema } from '../lib/prompts.js';
import { resolvePaper, arxivSearch } from './fetchers.js';
import { processPaper, decomposeOne } from './process.js';

loadEnv();

function readSourceFile(file) {
  const p = path.isAbsolute(file) ? file : path.join(projectRoot, file);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

async function ingestOne(entry, mode) {
  const run = startRun(mode, entry.title || entry.arxivId || entry.url);
  try {
    const resolved = await resolvePaper(entry);
    if (loadMap().papers[resolved.meta.id]) {
      console.log(`= already ingested: ${resolved.meta.title}`);
      finishRun(run, 'skipped');
      return resolved.meta.id;
    }
    console.log(`> ${mode}: ${resolved.meta.title} (text: ${resolved.textSource})`);
    const paper = await processPaper(resolved, mode, run);
    finishRun(run);
    if (paper) {
      console.log(`  introduces ${paper.introduces.length}, builds on ${paper.buildsOn.length} — $${run.costUSD} over ${run.calls} calls${run.failures.length ? `, ${run.failures.length} issue(s)` : ''}`);
    }
    return paper ? paper.id : resolved.meta.id;
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    console.error(`! failed: ${err.message}`);
    return null;
  }
}

// --- spine -------------------------------------------------------------------

function ensureSpineSeeded(map) {
  if (map.spine.entries.length) return map;
  const seedFile = path.join(projectRoot, 'sources', 'spine.json');
  if (!fs.existsSync(seedFile)) return map;
  const seeds = JSON.parse(fs.readFileSync(seedFile, 'utf8')).papers || [];
  map.spine.entries = seeds.map((s) => ({ ...s, status: 'queued', addedBy: 'seed' }));
  saveMap(map);
  console.log(`seeded spine with ${map.spine.entries.length} papers from sources/spine.json`);
  return map;
}

async function spineNext() {
  let map = ensureSpineSeeded(loadMap());
  const entry = map.spine.entries.find((e) => e.status === 'queued');
  if (!entry) {
    console.log('spine queue is empty — run `spine --propose` to grow it');
    return false;
  }
  const paperId = await ingestOne(entry, 'spine');
  map = loadMap();
  const rec = map.spine.entries.find((e) => e.title === entry.title);
  if (rec) {
    rec.status = paperId ? 'done' : 'failed';
    if (paperId) rec.paperId = paperId;
    saveMap(map);
  }
  // True means "attempted an entry" — a failed paper is marked and skipped so
  // the rest of the spine still gets walked.
  return true;
}

async function spinePropose() {
  const map = ensureSpineSeeded(loadMap());
  const run = startRun('propose', 'spine proposal');
  try {
    const proposal = await callHaiku({
      run,
      snapshot: buildIndexSnapshot(map),
      paperText: null,
      task: spineProposalTask(map),
      schema: spineProposalSchema
    });
    finishRun(run);
    const fresh = loadMap();
    const dup = fresh.spine.entries.some((e) => e.title.toLowerCase() === proposal.title.toLowerCase());
    if (dup) { console.log(`proposal already on spine: ${proposal.title}`); return; }
    fresh.spine.entries.push({
      title: proposal.title,
      arxivId: proposal.arxivId || undefined,
      url: proposal.url || undefined,
      year: proposal.year,
      reason: proposal.reason,
      status: 'queued',
      addedBy: 'proposal'
    });
    saveMap(fresh);
    console.log(`spine += ${proposal.title} (${proposal.year})\n  reason: ${proposal.reason}`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    console.error(`! proposal failed: ${err.message}`);
  }
}

// --- branch ------------------------------------------------------------------

async function branch(sourceFile) {
  const config = readSourceFile(sourceFile);
  const entries = [...(config.papers || [])];
  for (const query of config.arxivQueries || []) {
    const found = await arxivSearch(query, config.maxResultsPerQuery || 20);
    console.log(`query "${query}" -> ${found.length} papers`);
    entries.push(...found);
  }
  // Oldest-first, so a paper's predecessors are on the map before it arrives.
  const map = loadMap();
  let n = 0;
  for (const entry of entries) {
    const id = entry.arxivId ? 'arxiv-' + entry.arxivId.replace(/\//g, '-') : entry.id;
    if (id && map.papers[id]) continue;
    await ingestOne(entry, 'branch');
    n++;
  }
  console.log(`branch pass complete (${n} new papers attempted)`);
}

// --- deepen ------------------------------------------------------------------
// Drain shallow concepts: decompose everything non-floor that hasn't been
// broken down yet, until every branch reaches the floor (or the limit).

async function deepen(limit, paperId) {
  const run = startRun('deepen', paperId ? `drain shallow concepts of ${paperId}` : 'drain shallow concepts');
  let map = loadMap();
  const snapshot = buildIndexSnapshot(map);
  const snapshotIds = new Set(Object.keys(map.concepts));
  const queue = Object.values(map.concepts)
    .filter((c) => !c.floor && !c.decomposed && (!paperId || c.origin?.paperId === paperId))
    .map((c) => c.id);
  // Paper-scoped passes decompose against the actual paper, not general
  // knowledge — the difference between naming the paper's real method and
  // inventing a generic one.
  const paperText = paperId ? readCachedPaperText(paperId) : null;
  console.log(`deepen: ${queue.length} shallow concept(s)${limit ? `, limit ${limit}` : ''}`);
  let done = 0;
  while (queue.length && (!limit || done < limit)) {
    const id = queue.shift();
    map = loadMap();
    const c = map.concepts[id];
    if (!c || c.floor || c.decomposed) continue;
    done++;
    try {
      const newIds = await decomposeOne(map, id, {
        run, snapshot, snapshotIds, paperText,
        contextNote: 'Part of a pass driving every branch of the map down to the floor.'
      });
      saveMap(map);
      queue.push(...newIds);
      console.log(`  ${done}. ${c.name} -> ${newIds.length} new`);
    } catch (err) {
      recordFailure(run, `deepen ${id}: ${err.message}`);
    }
  }
  finishRun(run);
  console.log(`deepen complete: ${done} decomposition(s), $${run.costUSD} over ${run.calls} calls, ${queue.length} still shallow`);
}

// --- status ------------------------------------------------------------------

function status() {
  const map = loadMap();
  const pipeline = loadPipeline();
  const concepts = Object.values(map.concepts);
  const merges = concepts.reduce((s, c) => s + c.merges.length, 0);
  const spend = pipeline.runs.reduce((s, r) => s + (r.costUSD || 0), 0);
  console.log(`papers:    ${Object.keys(map.papers).length}`);
  console.log(`concepts:  ${concepts.length} (${concepts.filter((c) => c.floor).length} floor)`);
  console.log(`edges:     ${map.edges.length}`);
  console.log(`merges:    ${merges}`);
  console.log(`spine:     ${map.spine.entries.filter((e) => e.status === 'done').length} done / ${map.spine.entries.filter((e) => e.status === 'queued').length} queued`);
  console.log(`runs:      ${pipeline.runs.length} (spend $${spend.toFixed(2)})`);
}

// --- main --------------------------------------------------------------------

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes('--' + name);
const opt = (name) => { const i = rest.indexOf('--' + name); return i !== -1 ? rest[i + 1] : null; };

try {
  switch (cmd) {
    case 'bootstrap': {
      const config = readSourceFile('sources/bootstrap.json');
      for (const entry of config.papers) await ingestOne(entry, 'bootstrap');
      break;
    }
    case 'spine': {
      if (flag('propose')) await spinePropose();
      else if (flag('all')) { while (await spineNext()) { /* next */ } }
      else await spineNext();
      break;
    }
    case 'branch': {
      const src = opt('source');
      if (!src) throw new Error('branch requires --source <file>');
      await branch(src);
      break;
    }
    case 'paper': {
      const arxivId = opt('arxiv');
      const url = opt('url');
      if (!arxivId && !url) throw new Error('paper requires --arxiv <id> or --url <url>');
      await ingestOne(arxivId ? { arxivId } : { url }, opt('mode') || 'branch');
      break;
    }
    case 'deepen':
      await deepen(opt('limit') ? Number(opt('limit')) : 0, opt('paper'));
      break;
    case 'status':
      status();
      break;
    default:
      console.log('usage: node pipeline/ingest.js <bootstrap|spine [--all|--propose]|branch --source <file>|paper --arxiv <id>|deepen [--limit N]|status>');
  }
} catch (err) {
  console.error('fatal: ' + err.message);
  process.exit(1);
}
