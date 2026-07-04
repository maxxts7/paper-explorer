#!/usr/bin/env node
// The theme layer builder. Fable reads the whole index and proposes themes
// (only a model holding the full map can draw story boundaries); code
// validates every id (models never mint ids into the map); Opus writes each
// theme's prose in a half-price batch; Fable reviews the written layer and
// emits directives; a second Opus batch applies them.
//
//   node pipeline/synthesize.js run [--themes N] [--interactive] [--skip-review]
//   node pipeline/synthesize.js propose [--themes N]   Fable proposal only — prints, writes nothing
//   node pipeline/synthesize.js tissue [--limit N]     connective tissue, one super-theme at a time
//   node pipeline/synthesize.js supertissue [--limit N] braids over the written ties
//   node pipeline/synthesize.js resume                 pick up an in-flight batch after a crash
//   node pipeline/synthesize.js status
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv } from '../lib/env.js';
import { loadMap, saveMap, dataDir, loadPipeline } from '../lib/store.js';
import {
  themeMembership, addTheme, dissolveTheme, addSuperTheme, superThemeMembership,
  TISSUE_KINDS, newTissueId, newSuperTissueId, pruneTissue
} from '../lib/graph.js';
import {
  buildIndexSnapshot, SYNTH_INSTRUCTIONS,
  proposeThemesTask, proposeThemesSchema,
  synthesizeThemeTask, synthesizeThemeSchema,
  reviewThemesTask, reviewThemesSchema,
  adoptFreeTask, adoptFreeSchema,
  proposeSuperThemesTask, proposeSuperThemesSchema,
  synthesizeSuperThemeTask, synthesizeSuperThemeSchema,
  proposeTissueTask, proposeTissueSchema,
  writeTissueTask, writeTissueSchema,
  proposeSuperTissueTask, proposeSuperTissueSchema,
  writeSuperTissueTask, writeSuperTissueSchema
} from '../lib/prompts.js';
import {
  startRun, finishRun, recordFailure,
  callModel, runBatch, collectBatch, OPUS, FABLE
} from '../lib/haiku.js';

loadEnv();

const stateFile = path.join(dataDir, 'synthesis-state.json');
const truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');

// Shared infrastructure: anything this many arrows point at belongs to every
// story, so it belongs to none. Kept out of themes mechanically.
const HUB_IN_DEGREE = 12;
function hubIds(map) {
  const indeg = new Map();
  for (const e of map.edges) indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
  return new Set([...indeg.entries()].filter(([, n]) => n >= HUB_IN_DEGREE).map(([id]) => id));
}

// ---------------------------------------------------------------------------
// Validation: everything a model proposes passes through here before it can
// touch the map. Invented ids die here, silently for the model, loudly for us.
// ---------------------------------------------------------------------------
function validMembers(map, ids, { claimed, hubs, memberOf, run, label }) {
  const out = [];
  for (const id of ids || []) {
    const c = map.concepts[id];
    if (!c) { recordFailure(run, `${label}: unknown/invented id "${id}"`); continue; }
    if (c.floor) continue;
    if (memberOf.has(id)) continue;
    if (claimed.has(id)) continue;
    if (hubs.has(id)) continue;
    out.push(id);
  }
  return out;
}

function validateProposals(map, proposals, run) {
  const memberOf = themeMembership(map);
  const hubs = hubIds(map);
  const claimed = new Set();
  const valid = [];
  let droppedIds = 0;
  for (const p of proposals) {
    const before = (p.memberIds || []).length;
    const members = validMembers(map, p.memberIds, { claimed, hubs, memberOf, run, label: `theme "${p.name}"` });
    droppedIds += before - members.length;
    if (members.length < 3) {
      console.log(`  skipped "${p.name}" — ${members.length} valid member(s) after filtering`);
      continue;
    }
    members.forEach((m) => claimed.add(m));
    valid.push({ name: p.name, reason: p.reason || '', memberIds: members });
  }
  console.log(`validated ${valid.length}/${proposals.length} proposals (${droppedIds} member ids filtered out)`);
  return valid;
}

// ---------------------------------------------------------------------------
// Per-theme synthesis request: member cards + what they connect to outside
// the theme (the above-and-below context) + the papers they came from.
// No index snapshot here — 100 parallel copies of it would dwarf the batch.
// ---------------------------------------------------------------------------
function themeRequest(map, proposal, notes = null) {
  const memberSet = new Set(proposal.memberIds);
  const memberCards = proposal.memberIds.map((id) => {
    const c = map.concepts[id];
    const bits = [`${c.id} | ${c.name}`];
    if (c.hoverLine) bits.push(c.hoverLine);
    if (c.mechanism) bits.push(truncate(c.mechanism, 400));
    return bits.join(' | ');
  }).join('\n');

  const neighborLines = [];
  const seen = new Set();
  for (const e of map.edges) {
    const inFrom = memberSet.has(e.from);
    const inTo = memberSet.has(e.to);
    if (inFrom === inTo) continue;
    const member = inFrom ? e.from : e.to;
    const other = inFrom ? e.to : e.from;
    const oc = map.concepts[other];
    if (!oc) continue;
    const key = member + '|' + other + '|' + (inFrom ? '>' : '<');
    if (seen.has(key)) continue;
    seen.add(key);
    neighborLines.push(`${map.concepts[member].name} ${inFrom ? 'rests on' : 'supports'} ${oc.name} [${e.kind}]`);
    if (neighborLines.length >= 40) break;
  }

  const paperIds = [...new Set(proposal.memberIds.map((id) => map.concepts[id].origin?.paperId).filter(Boolean))];
  const paperLines = paperIds.map((pid) => {
    const p = map.papers[pid];
    return p ? `${p.title}${p.year ? ` (${p.year})` : ''} — ${truncate(p.contribution, 200)}` : pid;
  }).join('\n');

  return {
    task: synthesizeThemeTask({
      name: proposal.name,
      reason: proposal.reason,
      memberCards,
      neighborLines: neighborLines.join('\n'),
      paperLines,
      notes
    }),
    schema: synthesizeThemeSchema,
    maxTokens: 8000
  };
}

// Apply one accepted synthesis result. Returns the theme or null.
function applyThemeResult(map, proposal, value, run, existingThemeId = null) {
  if (!value.accept) {
    console.log(`  rejected "${proposal.name}" — ${truncate(value.rejectReason, 140)}`);
    if (existingThemeId) dissolveTheme(map, existingThemeId);
    return null;
  }
  const rejected = new Set(value.rejectedMemberIds || []);
  const members = proposal.memberIds.filter((id) => !rejected.has(id) && map.concepts[id]);
  if (members.length < 3) {
    console.log(`  dropped "${proposal.name}" — only ${members.length} member(s) survived eviction`);
    if (existingThemeId) dissolveTheme(map, existingThemeId);
    return null;
  }
  if (existingThemeId && map.themes[existingThemeId]) {
    const t = map.themes[existingThemeId];
    if (value.name) t.name = value.name;
    t.hoverLine = value.hoverLine || t.hoverLine;
    t.mechanism = value.mechanism || t.mechanism;
    t.whyItMatters = value.whyItMatters || t.whyItMatters;
    t.story = value.story || t.story;
    t.memberIds = members;
    pruneTissue(t);
    t.revisedAt = new Date().toISOString();
    return t;
  }
  return addTheme(map, {
    name: value.name || proposal.name,
    hoverLine: value.hoverLine || '',
    mechanism: value.mechanism || '',
    whyItMatters: value.whyItMatters || '',
    story: value.story || '',
    memberIds: members,
    proposalReason: proposal.reason
  });
}

// ---------------------------------------------------------------------------
// Batch state: persisted the moment a batch id exists, deleted after results
// are applied — an hour-long batch must survive this process dying.
// ---------------------------------------------------------------------------
function saveState(state) { fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); }
function loadState() { return fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null; }
function clearState() { if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile); }

function findRun(runId) {
  const run = loadPipeline().runs.find((r) => r.id === runId);
  if (!run) throw new Error(`run ${runId} not found in pipeline.json`);
  return run;
}

const onPoll = (batch) => {
  const c = batch.request_counts || {};
  console.log(`  batch ${batch.processing_status}: ${c.processing ?? '?'} processing, ${c.succeeded ?? '?'} done, ${c.errored ?? 0} errored`);
};

// Run one wave of theme-writing jobs. jobs: [{ customId, proposal, notes, existingThemeId }]
async function runWave(run, jobs, { interactive, phase }) {
  const map = loadMap();
  const requests = jobs.map((j) => ({ customId: j.customId, ...themeRequest(map, j.proposal, j.notes) }));

  let results;
  if (interactive || jobs.length <= 12) {
    console.log(`writing ${jobs.length} theme(s) interactively on Opus…`);
    results = new Map();
    for (const r of requests) {
      try {
        const value = await callModel({
          run, model: OPUS, system: SYNTH_INSTRUCTIONS,
          task: r.task, schema: r.schema, maxTokens: r.maxTokens,
          thinking: { type: 'adaptive' }
        });
        results.set(r.customId, { ok: true, value });
      } catch (err) {
        results.set(r.customId, { ok: false, error: err.message });
      }
    }
  } else {
    console.log(`submitting batch of ${jobs.length} theme(s) to Opus (half price)…`);
    results = await runBatch({
      run, model: OPUS, system: SYNTH_INSTRUCTIONS, requests,
      thinking: { type: 'adaptive' },
      onSubmit: (batchId) => {
        saveState({ phase, batchId, runId: run.id, jobs });
        console.log(`  batch ${batchId} submitted (state saved — 'resume' picks it up if this process dies)`);
      },
      onPoll
    });
  }
  return applyWave(run, jobs, results);
}

function applyWave(run, jobs, results) {
  const map = loadMap();
  let written = 0;
  for (const job of jobs) {
    const res = results.get(job.customId);
    if (!res) { recordFailure(run, `${job.customId}: no batch result`); continue; }
    if (!res.ok) { recordFailure(run, `${job.customId} ("${job.proposal.name}"): ${res.error}`); continue; }
    if (applyThemeResult(map, job.proposal, res.value, run, job.existingThemeId)) written++;
  }
  saveMap(map);
  clearState();
  return written;
}

// ---------------------------------------------------------------------------
// Phase 1+2: Fable proposes over the full index, code validates.
// ---------------------------------------------------------------------------
async function fablePropose(run, target) {
  const map = loadMap();
  const unthemed = Object.values(map.concepts).filter((c) => !c.floor).length - themeMembership(map).size;
  console.log(`asking Fable for up to ${target} themes over ${unthemed} non-floor unthemed concepts…`);
  const result = await callModel({
    run, model: FABLE, system: SYNTH_INSTRUCTIONS,
    snapshot: buildIndexSnapshot(map),
    task: proposeThemesTask(target),
    schema: proposeThemesSchema,
    maxTokens: 128000, // thinking shares the budget; 100 themes of ids is ~25k of JSON alone
    effort: 'medium',  // at high, Fable thought through the whole 64k budget before answering
    timeoutMs: 45 * 60 * 1000
  });
  console.log(`Fable proposed ${result.themes.length} theme(s)`);
  return validateProposals(map, result.themes, run);
}

// ---------------------------------------------------------------------------
// Phase 4: Fable reviews the written layer; code turns directives into jobs.
// ---------------------------------------------------------------------------
async function fableReview(run) {
  const map = loadMap();
  const themes = Object.values(map.themes);
  if (!themes.length) return [];
  const themeBlock = themes.map((t) => {
    const names = (t.memberIds || []).map((id) => map.concepts[id]?.name || id);
    return `${t.id} | ${t.name} | members: ${names.join('; ')}\n  hover: ${t.hoverLine}\n  mechanism: ${truncate(t.mechanism, 350)}\n  story: ${truncate(t.story, 350)}`;
  }).join('\n\n');
  const unthemed = Object.values(map.concepts).filter((c) => !c.floor && !themeMembership(map).has(c.id)).length;
  console.log(`asking Fable to review ${themes.length} theme(s)…`);
  const result = await callModel({
    run, model: FABLE, system: SYNTH_INSTRUCTIONS,
    snapshot: buildIndexSnapshot(map),
    task: reviewThemesTask(themeBlock, `${unthemed} non-floor concepts remain un-themed (see the index).`),
    schema: reviewThemesSchema,
    maxTokens: 128000,
    effort: 'medium',
    timeoutMs: 45 * 60 * 1000
  });
  console.log(`Fable emitted ${result.directives.length} directive(s)`);
  return result.directives;
}

// Turn directives into map mutations (drop/merge/membership) + rewrite jobs.
function applyDirectives(run, directives) {
  const map = loadMap();
  const memberOf = themeMembership(map);
  const hubs = hubIds(map);
  const claimed = new Set();
  const jobs = [];
  let n = 0;

  for (const d of directives) {
    const cid = `rev-${n++}`;
    if (d.action === 'drop') {
      if (d.themeId && map.themes[d.themeId]) {
        console.log(`  drop ${d.themeId} — ${truncate(d.notes, 120)}`);
        dissolveTheme(map, d.themeId);
      } else recordFailure(run, `drop: unknown theme "${d.themeId}"`);
      continue;
    }
    if (d.action === 'merge') {
      const survivor = map.themes[d.themeId];
      if (!survivor) { recordFailure(run, `merge: unknown survivor "${d.themeId}"`); continue; }
      const absorbed = (d.absorbThemeIds || []).filter((id) => map.themes[id] && id !== d.themeId);
      if (!absorbed.length) { recordFailure(run, `merge into ${d.themeId}: no valid themes to absorb`); continue; }
      const combined = new Set(survivor.memberIds);
      const names = [];
      for (const id of absorbed) {
        for (const m of map.themes[id].memberIds) combined.add(m);
        names.push(map.themes[id].name);
        dissolveTheme(map, id);
      }
      survivor.memberIds = [...combined];
      console.log(`  merge ${names.join(' + ')} -> ${survivor.name}`);
      jobs.push({
        customId: cid,
        existingThemeId: survivor.id,
        proposal: { name: survivor.name, reason: survivor.proposalReason || '', memberIds: survivor.memberIds },
        notes: `This theme absorbed "${names.join('", "')}". ${d.notes || ''} Rewrite the prose to cover the combined story.`
      });
      continue;
    }
    if (d.action === 'revise') {
      const theme = map.themes[d.themeId];
      if (!theme) { recordFailure(run, `revise: unknown theme "${d.themeId}"`); continue; }
      const removals = new Set(d.removeMemberIds || []);
      let members = theme.memberIds.filter((id) => !removals.has(id));
      const freshMemberOf = themeMembership(map); // membership may have shifted above
      for (const id of d.addMemberIds || []) {
        const c = map.concepts[id];
        if (!c) { recordFailure(run, `revise ${d.themeId}: unknown id "${id}"`); continue; }
        if (c.floor || hubs.has(id) || claimed.has(id)) continue;
        if (freshMemberOf.has(id) && freshMemberOf.get(id) !== theme.id) continue; // belongs elsewhere
        if (!members.includes(id)) members.push(id);
      }
      if (members.length < 3) {
        console.log(`  revise left ${d.themeId} under 3 members — dissolving`);
        dissolveTheme(map, theme.id);
        continue;
      }
      members.forEach((m) => claimed.add(m));
      theme.memberIds = members;
      pruneTissue(theme);
      theme.review = { at: new Date().toISOString(), notes: d.notes || '' };
      jobs.push({
        customId: cid,
        existingThemeId: theme.id,
        proposal: { name: theme.name, reason: theme.proposalReason || '', memberIds: members },
        notes: d.notes || 'Membership was adjusted; rewrite the prose to match.'
      });
      continue;
    }
    if (d.action === 'create') {
      const members = validMembers(map, d.memberIds, {
        claimed, hubs, memberOf: themeMembership(map), run, label: `create "${d.name}"`
      });
      if (members.length < 3) { console.log(`  create "${d.name}" skipped — ${members.length} valid member(s)`); continue; }
      members.forEach((m) => claimed.add(m));
      jobs.push({
        customId: cid,
        existingThemeId: null,
        proposal: { name: d.name || 'untitled theme', reason: d.notes || '', memberIds: members },
        notes: d.notes || null
      });
      continue;
    }
    recordFailure(run, `unknown directive action "${d.action}"`);
  }

  saveMap(map);
  return jobs;
}

// ---------------------------------------------------------------------------
// Adoption: file the concepts still outside every theme. Floor concepts fold
// into the theme their edges vote for (mechanical, free); everything the vote
// could not place gets one Fable judgment call. Landmarks and hubs stay free.
// ---------------------------------------------------------------------------
function mechanicalAdoptions(map) {
  const memberOf = themeMembership(map);
  const hubs = hubIds(map);
  const votes = new Map(); // free concept id -> Map(theme id -> edge count)
  for (const e of map.edges) {
    for (const [free, other] of [[e.from, e.to], [e.to, e.from]]) {
      if (!map.concepts[free] || memberOf.has(free)) continue;
      const t = memberOf.get(other);
      if (!t) continue;
      if (!votes.has(free)) votes.set(free, new Map());
      const per = votes.get(free);
      per.set(t, (per.get(t) || 0) + 1);
    }
  }
  const out = [];
  for (const [cid, per] of votes) {
    if (!map.concepts[cid].floor) continue; // non-floor placement is a judgment call — Fable's
    if (hubs.has(cid)) continue;            // shared infrastructure stays top-level
    const ranked = [...per.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) continue; // tied = genuinely shared
    out.push({ conceptId: cid, themeId: ranked[0][0] });
  }
  return out;
}

async function cmdAdopt({ dryRun }) {
  const map = loadMap();
  const adoptions = mechanicalAdoptions(map);
  const themesTouched = new Set(adoptions.map((a) => a.themeId));
  console.log(`mechanical: ${adoptions.length} floor concept(s) fold into ${themesTouched.size} theme(s) by edge vote`);

  if (dryRun) {
    for (const a of adoptions.slice(0, 25)) {
      console.log(`  ${map.concepts[a.conceptId].name} -> ${map.themes[a.themeId].name}`);
    }
    if (adoptions.length > 25) console.log(`  … and ${adoptions.length - 25} more`);
    const memberOf = themeMembership(map);
    const hubs = hubIds(map);
    const taken = new Set(adoptions.map((a) => a.conceptId));
    const leftover = Object.values(map.concepts)
      .filter((c) => !memberOf.has(c.id) && !hubs.has(c.id) && !taken.has(c.id));
    console.log(`${leftover.length} free concept(s) would go to the Fable pass (dry run — nothing written, no calls made)`);
    return;
  }

  const run = startRun('synthesize', 'adopt free nodes into themes');
  try {
    for (const a of adoptions) map.themes[a.themeId].memberIds.push(a.conceptId);
    saveMap(map);

    const memberOf = themeMembership(map);
    const hubs = hubIds(map);
    const free = Object.values(map.concepts).filter((c) => !memberOf.has(c.id) && !hubs.has(c.id));
    const freeLines = free
      .map((c) => `${c.id} | ${c.name}${c.floor ? ' [FLOOR]' : ''} | ${truncate(c.hoverLine, 160)}`)
      .join('\n');
    console.log(`asking Fable to file the remaining ${free.length} free concept(s)…`);
    const result = await callModel({
      run, model: FABLE, system: SYNTH_INSTRUCTIONS,
      snapshot: buildIndexSnapshot(map),
      task: adoptFreeTask(freeLines),
      schema: adoptFreeSchema,
      maxTokens: 64000,
      effort: 'medium',
      timeoutMs: 45 * 60 * 1000
    });

    let filed = 0; let kept = 0;
    for (const a of result.assignments || []) {
      if (a.themeId === null) { kept++; continue; }
      const c = map.concepts[a.conceptId];
      const t = map.themes[a.themeId];
      if (!c || !t) { recordFailure(run, `adopt: unknown id "${a.conceptId}" -> "${a.themeId}"`); continue; }
      if (memberOf.has(a.conceptId) || hubs.has(a.conceptId)) continue;
      t.memberIds.push(a.conceptId);
      memberOf.set(a.conceptId, t.id);
      filed++;
    }
    saveMap(map);
    finishRun(run);
    const stillFree = Object.values(map.concepts).filter((c) => !themeMembership(map).has(c.id)).length;
    console.log(`adopt complete: ${adoptions.length} folded by edge vote, ${filed} filed by Fable, ${kept} ruled landmark/shared`);
    console.log(`${stillFree} concept(s) remain top-level; cost $${run.costUSD} over ${run.calls} calls`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The L2 layer: Fable bundles whole themes into super-themes, Opus writes how
// each bundle's lines of work come together. A dozen jobs — interactive, no batch.
// ---------------------------------------------------------------------------
// Concept-level edges crossing between two themes of one bundle, aggregated
// per theme pair — the recorded evidence for how lines of work touch.
function themeCrossings(map, memberThemeIds) {
  const memberSet = new Set(memberThemeIds);
  const memberOf = themeMembership(map);
  const pairs = new Map(); // 'themeA|themeB' -> { n, example edge }
  for (const e of map.edges) {
    const ta = memberOf.get(e.from);
    const tb = memberOf.get(e.to);
    if (!ta || !tb || ta === tb) continue;
    if (!memberSet.has(ta) || !memberSet.has(tb)) continue;
    const key = ta < tb ? `${ta}|${tb}` : `${tb}|${ta}`;
    if (!pairs.has(key)) pairs.set(key, { n: 0, example: e });
    pairs.get(key).n++;
  }
  return [...pairs.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .map(([key, v]) => {
      const [a, b] = key.split('|');
      return { a, b, n: v.n, example: v.example };
    });
}

function crossingLine(map, x) {
  return `${map.themes[x.a].name} <-> ${map.themes[x.b].name}: ${x.n} connection(s), e.g. ${map.concepts[x.example.from].name} rests on ${map.concepts[x.example.to].name} (${truncate(x.example.explanation, 160)})`;
}

function superThemeRequest(map, proposal) {
  const crossLines = themeCrossings(map, proposal.memberThemeIds)
    .slice(0, 12)
    .map((x) => crossingLine(map, x))
    .join('\n');
  const themeCards = proposal.memberThemeIds.map((tid) => {
    const t = map.themes[tid];
    return `${t.id} | ${t.name} | ${t.hoverLine}\n  mechanism: ${truncate(t.mechanism, 300)}\n  story: ${truncate(t.story, 250)}`;
  }).join('\n');
  return {
    task: synthesizeSuperThemeTask({ name: proposal.name, reason: proposal.reason, themeCards, crossLines }),
    schema: synthesizeSuperThemeSchema
  };
}

async function cmdL2({ target }) {
  const map = loadMap();
  const claimed = superThemeMembership(map);
  const unclaimed = Object.values(map.themes).filter((t) => !claimed.has(t.id));
  if (unclaimed.length < 4) throw new Error(`only ${unclaimed.length} unbundled theme(s) — nothing to do`);

  const run = startRun('synthesize', `super-theme (L2) synthesis, target ${target}`);
  try {
    const themeBlock = unclaimed
      .map((t) => `${t.id} | ${t.name} | ${(t.memberIds || []).length} concepts | ${t.hoverLine}`)
      .join('\n');
    console.log(`asking Fable to bundle ${unclaimed.length} theme(s) into up to ${target} super-themes…`);
    const result = await callModel({
      run, model: FABLE, system: SYNTH_INSTRUCTIONS,
      task: proposeSuperThemesTask(target, themeBlock),
      schema: proposeSuperThemesSchema,
      maxTokens: 32000,
      effort: 'medium',
      timeoutMs: 20 * 60 * 1000
    });

    const seen = new Set(claimed.keys());
    const proposals = [];
    for (const p of result.superThemes || []) {
      const members = (p.memberThemeIds || []).filter((tid) => {
        if (!map.themes[tid]) { recordFailure(run, `l2 "${p.name}": unknown theme id "${tid}"`); return false; }
        return !seen.has(tid);
      });
      if (members.length < 2) { console.log(`  skipped "${p.name}" — ${members.length} valid member(s)`); continue; }
      members.forEach((m) => seen.add(m));
      proposals.push({ name: p.name, reason: p.reason || '', memberThemeIds: members });
    }
    console.log(`validated ${proposals.length}/${(result.superThemes || []).length} super-theme proposal(s)`);
    if (!proposals.length) { finishRun(run); return; }
    fs.writeFileSync(path.join(dataDir, 'l2-proposals.json'), JSON.stringify({ at: new Date().toISOString(), proposals }, null, 2));

    let written = 0;
    for (const p of proposals) {
      const req = superThemeRequest(map, p);
      let value;
      try {
        value = await callModel({
          run, model: OPUS, system: SYNTH_INSTRUCTIONS,
          task: req.task, schema: req.schema, maxTokens: 8000,
          thinking: { type: 'adaptive' }
        });
      } catch (err) {
        recordFailure(run, `l2 "${p.name}": ${err.message}`);
        continue;
      }
      if (!value.accept) { console.log(`  rejected "${p.name}" — ${truncate(value.rejectReason, 140)}`); continue; }
      const rejected = new Set(value.rejectedThemeIds || []);
      const members = p.memberThemeIds.filter((tid) => !rejected.has(tid) && map.themes[tid]);
      if (members.length < 2) { console.log(`  dropped "${p.name}" — only ${members.length} member(s) survived eviction`); continue; }
      const st = addSuperTheme(map, {
        name: value.name || p.name,
        hoverLine: value.hoverLine || '',
        mechanism: value.mechanism || '',
        whyItMatters: value.whyItMatters || '',
        story: value.story || '',
        memberThemeIds: members,
        proposalReason: p.reason
      });
      saveMap(map);
      console.log(`  wrote ${st.id} — ${st.name} (${st.memberThemeIds.length} themes)`);
      written++;
    }
    finishRun(run);
    const bundled = superThemeMembership(loadMap()).size;
    console.log(`\nl2 complete: ${written} super-theme(s) written, ${bundled}/${Object.keys(map.themes).length} themes bundled`);
    console.log(`cost: $${run.costUSD} over ${run.calls} calls`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Connective tissue: the lateral relations the DAG cannot carry, found and
// written one super-theme at a time. Fable reads the whole bundle — member
// themes, their concepts, the existing wiring — and proposes ties between the
// themes (the glue of the arc) and between concepts inside each theme (the
// glue of the story); code validates every id and drops pairs the DAG already
// wires; one Opus call per super-theme writes all the prose.
// ---------------------------------------------------------------------------
const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// Dependency edges with both endpoints inside one theme: proposed against as
// "already wired", and shown to the writer so the prose doesn't restate them.
function intraWired(map, theme) {
  const members = new Set(theme.memberIds || []);
  const keys = new Set();
  const lines = [];
  for (const e of map.edges) {
    if (!members.has(e.from) || !members.has(e.to)) continue;
    keys.add(pairKey(e.from, e.to));
    lines.push(`${map.concepts[e.from].name} -> ${map.concepts[e.to].name} [${e.kind}]`);
  }
  return { keys, lines };
}

// Everything Fable needs to see one super-theme whole.
function tissueSuperBlock(map, st, wiredByTheme) {
  const themeBlocks = (st.memberThemeIds || []).filter((tid) => map.themes[tid]).map((tid) => {
    const t = map.themes[tid];
    const memberLines = (t.memberIds || []).filter((id) => map.concepts[id]).map((id) => {
      const c = map.concepts[id];
      return `    ${c.id} | ${c.name}${c.floor ? ' [FLOOR]' : ''} | ${truncate(c.hoverLine, 110)}`;
    }).join('\n');
    const wired = wiredByTheme.get(tid);
    const wiredLines = wired.lines.slice(0, 25).map((l) => '    ' + l).join('\n');
    return `${t.id} | ${t.name} | ${t.hoverLine}
  concepts:
${memberLines}
  already wired inside (do not re-propose these pairs):
${wiredLines || '    (none)'}`;
  }).join('\n\n');

  const crossLines = themeCrossings(map, st.memberThemeIds || [])
    .slice(0, 15)
    .map((x) => '  ' + crossingLine(map, x))
    .join('\n');

  return `THE SUPER-THEME: ${st.id} | ${st.name} | ${st.hoverLine}
mechanism: ${truncate(st.mechanism, 500)}
story: ${truncate(st.story, 400)}

MEMBER THEMES (id | name | hover, then concepts and existing wiring):

${themeBlocks}

CROSS-THEME CONNECTIONS ALREADY RECORDED (evidence for theme ties):
${crossLines || '  (none recorded)'}`;
}

// Validate one proposal batch for one super-theme. Invented ids, non-member
// endpoints, self-pairs, duplicates, and DAG-wired concept pairs all die here.
function validateTissueProposal(map, st, result, wiredByTheme, run) {
  const themeSet = new Set((st.memberThemeIds || []).filter((tid) => map.themes[tid]));
  const themeTies = [];
  const seenTheme = new Set();
  for (const tie of result.themeTies || []) {
    if (!themeSet.has(tie.from) || !themeSet.has(tie.to)) {
      recordFailure(run, `tissue ${st.id}: theme tie with non-member "${tie.from}" -> "${tie.to}"`);
      continue;
    }
    if (tie.from === tie.to) continue;
    const key = pairKey(tie.from, tie.to);
    if (seenTheme.has(key)) continue;
    seenTheme.add(key);
    themeTies.push({ from: tie.from, to: tie.to, kind: tie.kind, hint: tie.hint || '' });
    if (themeTies.length >= 10) break;
  }

  const conceptTies = new Map(); // themeId -> ties
  for (const group of result.conceptTies || []) {
    if (!themeSet.has(group.themeId)) {
      recordFailure(run, `tissue ${st.id}: concept ties for non-member theme "${group.themeId}"`);
      continue;
    }
    const theme = map.themes[group.themeId];
    const members = new Set(theme.memberIds || []);
    const wired = wiredByTheme.get(group.themeId);
    const seen = new Set();
    const ties = conceptTies.get(group.themeId) || [];
    for (const tie of group.ties || []) {
      if (!members.has(tie.from) || !members.has(tie.to)) {
        recordFailure(run, `tissue ${theme.id}: non-member pair "${tie.from}" -> "${tie.to}"`);
        continue;
      }
      if (tie.from === tie.to) continue;
      const key = pairKey(tie.from, tie.to);
      if (wired.keys.has(key)) continue; // the DAG already explains this pair
      if (seen.has(key) || ties.some((x) => pairKey(x.from, x.to) === key)) continue;
      seen.add(key);
      ties.push({ from: tie.from, to: tie.to, kind: tie.kind, hint: tie.hint || '' });
      if (ties.length >= 10) break;
    }
    if (ties.length) conceptTies.set(group.themeId, ties);
  }
  return { themeTies, conceptTies };
}

// The Opus writing request for one super-theme's validated ties.
function tissueWriteRequest(map, st, proposal, wiredByTheme) {
  const tieLine = (x) => `${x.from} -> ${x.kind} -> ${x.to} — ${x.hint}`;
  const involvedThemes = [...new Set([
    ...proposal.themeTies.flatMap((x) => [x.from, x.to]),
    ...proposal.conceptTies.keys()
  ])];
  const themeCards = involvedThemes.map((tid) => {
    const t = map.themes[tid];
    return `${t.id} | ${t.name} | ${t.hoverLine}\n  mechanism: ${truncate(t.mechanism, 300)}`;
  }).join('\n');

  const conceptCards = [];
  const wiredLines = [];
  const conceptTieLines = [];
  for (const [tid, ties] of proposal.conceptTies) {
    const t = map.themes[tid];
    const involved = new Set(ties.flatMap((x) => [x.from, x.to]));
    conceptCards.push(`IN ${t.id} (${t.name}):`);
    for (const id of involved) {
      const c = map.concepts[id];
      conceptCards.push(`  ${c.id} | ${c.name} | ${c.hoverLine}${c.mechanism ? ' | ' + truncate(c.mechanism, 280) : ''}`);
    }
    const wired = wiredByTheme.get(tid);
    const touching = wired.lines.filter((l) => [...involved].some((id) => l.includes(map.concepts[id].name)));
    if (touching.length) wiredLines.push(`IN ${t.name}:\n` + touching.slice(0, 12).map((l) => '  ' + l).join('\n'));
    conceptTieLines.push(`IN ${t.id} (${t.name}):\n` + ties.map((x) => '  ' + tieLine(x)).join('\n'));
  }

  const tiePairs = new Set(proposal.themeTies.map((x) => pairKey(x.from, x.to)));
  const crossLines = themeCrossings(map, st.memberThemeIds || [])
    .filter((x) => tiePairs.has(pairKey(x.a, x.b)))
    .slice(0, 12)
    .map((x) => crossingLine(map, x))
    .join('\n');

  return {
    task: writeTissueTask({
      name: st.name,
      hoverLine: st.hoverLine,
      mechanism: truncate(st.mechanism, 600),
      story: truncate(st.story, 400),
      themeCards,
      conceptCards: conceptCards.join('\n') || '(none)',
      wiredLines: wiredLines.join('\n'),
      crossLines,
      themeTieLines: proposal.themeTies.map(tieLine).join('\n'),
      conceptTieLines: conceptTieLines.join('\n')
    }),
    schema: writeTissueSchema,
    maxTokens: 16000
  };
}

// Apply Opus's written ties for one super-theme. Only pairs Fable proposed
// (and code validated) can land; direction may flip, prose must exist.
function applyWrittenTies(container, memberSet, proposedTies, written, stats) {
  const proposed = new Map(proposedTies.map((x) => [pairKey(x.from, x.to), x]));
  const out = [];
  const seen = new Set();
  for (const tie of written || []) {
    const key = pairKey(tie.from, tie.to);
    if (!tie.keep) { if (proposed.has(key)) stats.dropped++; continue; }
    if (!proposed.has(key) || seen.has(key)) continue;
    if (!memberSet.has(tie.from) || !memberSet.has(tie.to)) continue;
    if (!tie.prose || !tie.prose.trim()) { stats.dropped++; continue; }
    seen.add(key);
    out.push({
      id: newTissueId(container),
      from: tie.from,
      to: tie.to,
      kind: TISSUE_KINDS.includes(tie.kind) ? tie.kind : proposed.get(key).kind,
      prose: tie.prose.trim(),
      createdAt: new Date().toISOString()
    });
  }
  container.tissue = out;
  container.tissueAt = new Date().toISOString();
  stats.written += out.length;
}

async function cmdTissue({ limit }) {
  const map = loadMap();
  const candidates = Object.values(map.superThemes || {})
    .filter((st) => !st.tissueAt && (st.memberThemeIds || []).filter((tid) => map.themes[tid]).length >= 2)
    .map((st) => ({ st, crossings: themeCrossings(map, st.memberThemeIds || []).reduce((s, x) => s + x.n, 0) }))
    .sort((a, b) => b.crossings - a.crossings)
    .map((x) => x.st)
    .slice(0, limit || Infinity);
  if (!candidates.length) { console.log('no super-themes awaiting tissue.'); return; }

  const run = startRun('synthesize', `connective tissue, ${candidates.length} super-theme(s)`);
  console.log(`finding connective tissue in ${candidates.length} super-theme(s): ${candidates.map((s) => s.name).join(' · ')}`);
  const stats = { written: 0, dropped: 0 };
  try {
    for (const st of candidates) {
      const wiredByTheme = new Map(
        (st.memberThemeIds || []).filter((tid) => map.themes[tid]).map((tid) => [tid, intraWired(map, map.themes[tid])])
      );

      console.log(`\n${st.name}: asking Fable for ties across ${(st.memberThemeIds || []).length} themes…`);
      let result;
      try {
        result = await callModel({
          run, model: FABLE, system: SYNTH_INSTRUCTIONS,
          task: proposeTissueTask(tissueSuperBlock(map, st, wiredByTheme)),
          schema: proposeTissueSchema,
          maxTokens: 48000,
          effort: 'medium',
          timeoutMs: 30 * 60 * 1000
        });
      } catch (err) {
        recordFailure(run, `tissue ${st.id} (Fable): ${err.message}`);
        console.log(`  Fable failed — skipping this super-theme: ${err.message}`);
        continue;
      }

      const proposal = validateTissueProposal(map, st, result, wiredByTheme, run);
      const conceptCount = [...proposal.conceptTies.values()].reduce((s, x) => s + x.length, 0);
      console.log(`  validated ${proposal.themeTies.length} theme tie(s), ${conceptCount} concept tie(s) in ${proposal.conceptTies.size} theme(s)`);
      fs.writeFileSync(path.join(dataDir, 'tissue-proposals.json'), JSON.stringify({
        at: new Date().toISOString(), superThemeId: st.id,
        themeTies: proposal.themeTies, conceptTies: Object.fromEntries(proposal.conceptTies)
      }, null, 2));
      if (!proposal.themeTies.length && !proposal.conceptTies.size) {
        st.tissue = [];
        st.tissueAt = new Date().toISOString();
        saveMap(map);
        continue;
      }

      console.log(`  writing prose on Opus…`);
      let written;
      try {
        const req = tissueWriteRequest(map, st, proposal, wiredByTheme);
        written = await callModel({
          run, model: OPUS, system: SYNTH_INSTRUCTIONS,
          task: req.task, schema: req.schema, maxTokens: req.maxTokens,
          thinking: { type: 'adaptive' }
        });
      } catch (err) {
        recordFailure(run, `tissue ${st.id} (Opus): ${err.message}`);
        console.log(`  Opus failed — skipping this super-theme: ${err.message}`);
        continue;
      }

      applyWrittenTies(st, new Set(st.memberThemeIds || []), proposal.themeTies, written.themeTies, stats);
      const writtenByTheme = new Map((written.conceptTies || []).map((g) => [g.themeId, g.ties]));
      for (const [tid, ties] of proposal.conceptTies) {
        const theme = map.themes[tid];
        applyWrittenTies(theme, new Set(theme.memberIds || []), ties, writtenByTheme.get(tid), stats);
      }
      // Member themes Fable found no ties in are still done — don't re-mine them.
      for (const tid of st.memberThemeIds || []) {
        if (map.themes[tid] && !map.themes[tid].tissueAt) {
          map.themes[tid].tissue = [];
          map.themes[tid].tissueAt = new Date().toISOString();
        }
      }
      saveMap(map);
      console.log(`  ${st.tissue.length} theme tie(s) + ${[...proposal.conceptTies.keys()].reduce((s, tid) => s + (map.themes[tid].tissue || []).length, 0)} concept tie(s) written`);
    }
    finishRun(run);
    console.log(`\ntissue complete: ${stats.written} tie(s) written, ${stats.dropped} dropped by the writer`);
    console.log(`cost: $${run.costUSD} over ${run.calls} calls${run.failures.length ? `, ${run.failures.length} issue(s) recorded` : ''}`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Super-tissue: braids over the written ties. For each mined super-theme,
// Fable reads every tie (the super's theme ties and each member theme's
// concept ties) and groups the ones that work together; Opus writes how each
// braid forms its container. Ties stay where they are — a braid only points.
// ---------------------------------------------------------------------------
function superTissueBlock(map, st, themesWithTies) {
  const tieLine = (tie, nameOf) =>
    `  ${tie.id} | ${nameOf(tie.from)} -> ${tie.kind} -> ${nameOf(tie.to)} | ${truncate(tie.prose, 220)}`;
  const themeName = (id) => map.themes[id]?.name || id;
  const conceptName = (id) => map.concepts[id]?.name || id;
  const superTies = (st.tissue || []).map((t) => tieLine(t, themeName)).join('\n');
  const themeBlocks = themesWithTies
    .map((t) => `${t.id} | ${t.name} | ${t.hoverLine}\n${t.tissue.map((x) => tieLine(x, conceptName)).join('\n')}`)
    .join('\n\n');
  return `THE SUPER-THEME: ${st.id} | ${st.name} | ${st.hoverLine}
mechanism: ${truncate(st.mechanism, 400)}

ITS THEME-LEVEL TIES (tie id | from -> kind -> to | prose):
${superTies || '  (none)'}

MEMBER THEMES AND THEIR CONCEPT-LEVEL TIES (same line shape):
${themeBlocks || '(none with 2+ ties)'}`;
}

// Validate one container's proposed braids: tie ids must exist on that
// container, each tie braids at most once, 2+ ties per braid, 4 braids max.
function validateBraids(container, groups, nextId, run) {
  const alive = new Set((container.tissue || []).map((t) => t.id));
  const claimed = new Set();
  const out = [];
  for (const g of groups || []) {
    const tieIds = [...new Set(g.tieIds || [])].filter((id) => {
      if (!alive.has(id)) { recordFailure(run, `supertissue ${container.id}: unknown tie id "${id}"`); return false; }
      return !claimed.has(id);
    });
    if (tieIds.length < 2) continue;
    tieIds.forEach((id) => claimed.add(id));
    out.push({ groupId: nextId(), containerId: container.id, name: g.name || 'untitled braid', hint: g.hint || '', tieIds });
    if (out.length >= 4) break;
  }
  return out;
}

async function cmdSuperTissue({ limit }) {
  const map = loadMap();
  const withTies = (st) => {
    const themes = (st.memberThemeIds || [])
      .map((tid) => map.themes[tid])
      .filter((t) => t && (t.tissue || []).length >= 2);
    return { st, themes, ties: (st.tissue || []).length + themes.reduce((s, t) => s + t.tissue.length, 0) };
  };
  const candidates = Object.values(map.superThemes || {})
    .filter((st) => st.tissueAt && !st.superTissueAt)
    .map(withTies)
    .filter((x) => x.ties >= 2)
    .sort((a, b) => b.ties - a.ties)
    .slice(0, limit || Infinity);
  if (!candidates.length) { console.log('no mined super-themes awaiting super-tissue.'); return; }

  const run = startRun('synthesize', `super-tissue, ${candidates.length} super-theme(s)`);
  console.log(`braiding ties in ${candidates.length} super-theme(s): ${candidates.map((x) => x.st.name).join(' · ')}`);
  let written = 0;
  let dropped = 0;
  try {
    for (const { st, themes } of candidates) {
      console.log(`\n${st.name}: asking Fable for braids over ${(st.tissue || []).length} theme tie(s) + ${themes.reduce((s, t) => s + t.tissue.length, 0)} concept tie(s)…`);
      let result;
      try {
        result = await callModel({
          run, model: FABLE, system: SYNTH_INSTRUCTIONS,
          task: proposeSuperTissueTask(superTissueBlock(map, st, themes)),
          schema: proposeSuperTissueSchema,
          maxTokens: 32000,
          effort: 'medium',
          timeoutMs: 20 * 60 * 1000
        });
      } catch (err) {
        recordFailure(run, `supertissue ${st.id} (Fable): ${err.message}`);
        console.log(`  Fable failed — skipping this super-theme: ${err.message}`);
        continue;
      }

      let n = 0;
      const nextId = () => `g${n++}`;
      const jobs = [...validateBraids(st, result.superGroups, nextId, run)];
      const themeById = new Map(themes.map((t) => [t.id, t]));
      for (const tg of result.themeGroups || []) {
        const theme = themeById.get(tg.themeId);
        if (!theme) { recordFailure(run, `supertissue ${st.id}: braids for unknown/tieless theme "${tg.themeId}"`); continue; }
        jobs.push(...validateBraids(theme, tg.groups, nextId, run));
      }
      console.log(`  validated ${jobs.length} braid(s) across ${new Set(jobs.map((j) => j.containerId)).size} container(s)`);
      const markDone = () => {
        st.superTissueAt = new Date().toISOString();
        for (const t of themes) t.superTissueAt = new Date().toISOString();
        saveMap(map);
      };
      if (!jobs.length) { markDone(); continue; }

      const tieById = (c) => new Map((c.tissue || []).map((t) => [t.id, t]));
      const groupBlocks = jobs.map((j) => {
        const container = j.containerId === st.id ? st : map.themes[j.containerId];
        const ties = tieById(container);
        const nameOf = j.containerId === st.id
          ? (id) => map.themes[id]?.name || id
          : (id) => map.concepts[id]?.name || id;
        const tieLines = j.tieIds.map((id) => {
          const t = ties.get(id);
          return `  ${t.id} | ${nameOf(t.from)} -> ${t.kind} -> ${nameOf(t.to)}\n    ${t.prose}`;
        }).join('\n');
        const where = j.containerId === st.id ? `the super-theme's theme ties` : `theme "${container.name}"`;
        return `[${j.groupId}] IN ${where} — proposed name: ${j.name} — ${j.hint}\n${tieLines}`;
      }).join('\n\n');

      console.log(`  writing braids on Opus…`);
      let value;
      try {
        value = await callModel({
          run, model: OPUS, system: SYNTH_INSTRUCTIONS,
          task: writeSuperTissueTask({
            name: st.name, hoverLine: st.hoverLine,
            mechanism: truncate(st.mechanism, 500), groupBlocks
          }),
          schema: writeSuperTissueSchema, maxTokens: 12000,
          thinking: { type: 'adaptive' }
        });
      } catch (err) {
        recordFailure(run, `supertissue ${st.id} (Opus): ${err.message}`);
        console.log(`  Opus failed — skipping this super-theme: ${err.message}`);
        continue;
      }

      const jobById = new Map(jobs.map((j) => [j.groupId, j]));
      const fresh = new Map(); // containerId -> groups
      for (const g of value.groups || []) {
        const job = jobById.get(g.groupId);
        if (!job) { recordFailure(run, `supertissue ${st.id}: unknown groupId "${g.groupId}"`); continue; }
        jobById.delete(g.groupId); // one write per braid
        if (!g.keep || !g.prose || !g.prose.trim()) { dropped++; continue; }
        const container = job.containerId === st.id ? st : map.themes[job.containerId];
        if (!fresh.has(container.id)) fresh.set(container.id, []);
        fresh.get(container.id).push({
          container,
          group: { name: g.name || job.name, tieIds: job.tieIds, prose: g.prose.trim(), createdAt: new Date().toISOString() }
        });
      }
      for (const [, entries] of fresh) {
        const container = entries[0].container;
        container.superTissue = entries.map((e) => ({ id: newSuperTissueId(container), ...e.group }));
        written += entries.length;
      }
      markDone();
      console.log(`  ${[...fresh.values()].reduce((s, x) => s + x.length, 0)} braid(s) written`);
    }
    finishRun(run);
    console.log(`\nsuper-tissue complete: ${written} braid(s) written, ${dropped} dropped by the writer`);
    console.log(`cost: $${run.costUSD} over ${run.calls} calls${run.failures.length ? `, ${run.failures.length} issue(s) recorded` : ''}`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function cmdRun({ target, interactive, skipReview }) {
  if (loadState()) throw new Error("an unfinished batch exists — run 'resume' first (or delete data/synthesis-state.json)");
  const run = startRun('synthesize', `theme synthesis (target ${target})`);
  try {
    const before = Object.keys(loadMap().themes).length;

    const proposals = await fablePropose(run, target);
    if (!proposals.length) { finishRun(run); console.log('nothing to synthesize.'); return; }
    // The proposal cost real Fable tokens — keep a copy in case the batch path dies.
    fs.writeFileSync(path.join(dataDir, 'synthesis-proposals.json'), JSON.stringify({ at: new Date().toISOString(), proposals }, null, 2));

    const jobs = proposals.map((p, i) => ({ customId: `syn-${i}`, proposal: p, notes: null, existingThemeId: null }));
    const written = await runWave(run, jobs, { interactive, phase: 'synth' });
    console.log(`wave 1: ${written} theme(s) written to the map`);

    if (!skipReview && written) {
      const directives = await fableReview(run);
      const revJobs = applyDirectives(run, directives);
      if (revJobs.length) {
        const revised = await runWave(run, revJobs, { interactive, phase: 'revise' });
        console.log(`wave 2: ${revised} theme(s) rewritten/created`);
      } else {
        console.log('review required no rewrites');
      }
    }

    finishRun(run);
    const map = loadMap();
    const covered = themeMembership(map).size;
    console.log(`\nsynthesis complete: ${Object.keys(map.themes).length} theme(s) on the map (was ${before}), covering ${covered} concepts`);
    console.log(`cost: $${run.costUSD} over ${run.calls} calls${run.failures.length ? `, ${run.failures.length} issue(s) recorded` : ''}`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

async function cmdPropose(target) {
  const run = startRun('synthesize', `theme proposal only (target ${target})`);
  try {
    const proposals = await fablePropose(run, target);
    finishRun(run);
    const map = loadMap();
    for (const p of proposals) {
      console.log(`\n${p.name} (${p.memberIds.length} members) — ${p.reason}`);
      for (const id of p.memberIds) console.log(`    ${map.concepts[id].name}`);
    }
    console.log(`\n(proposal only — nothing written; cost $${run.costUSD})`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

// Standalone review pass: Fable reviews the written layer, Opus applies the
// directives. Used after 'resume' (which only collects wave 1) or any time
// the layer deserves another editorial pass — never re-proposes.
async function cmdReview({ interactive }) {
  if (loadState()) throw new Error("an unfinished batch exists — run 'resume' first");
  if (!Object.keys(loadMap().themes).length) throw new Error('no themes on the map to review');
  const run = startRun('synthesize', 'theme review pass');
  try {
    const directives = await fableReview(run);
    const revJobs = applyDirectives(run, directives);
    if (revJobs.length) {
      const revised = await runWave(run, revJobs, { interactive, phase: 'revise' });
      console.log(`review wave: ${revised} theme(s) rewritten/created`);
    } else {
      console.log('review required no rewrites');
    }
    finishRun(run);
    console.log(`review complete: $${run.costUSD} over ${run.calls} calls`);
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    throw err;
  }
}

async function cmdResume() {
  const state = loadState();
  if (!state) { console.log('no unfinished batch.'); return; }
  const run = findRun(state.runId);
  console.log(`resuming ${state.phase} batch ${state.batchId}…`);
  const results = await collectBatch({ run, model: OPUS, batchId: state.batchId, onPoll });
  const written = applyWave(run, state.jobs, results);
  console.log(`resumed wave applied: ${written} theme(s) written`);
  if (state.phase === 'synth') console.log("next: 'node pipeline/synthesize.js review' runs the Fable review + revision wave.");
  finishRun(run);
}

function cmdStatus() {
  const map = loadMap();
  const themes = Object.values(map.themes);
  const memberOf = themeMembership(map);
  const covered = memberOf.size;
  const freeCount = Object.values(map.concepts).filter((c) => !memberOf.has(c.id)).length;
  const supers = Object.values(map.superThemes || {});
  const bundled = superThemeMembership(map).size;
  console.log(`themes:    ${themes.length}${supers.length ? ` in ${supers.length} super-theme(s), ${bundled} bundled` : ''}`);
  console.log(`coverage:  ${covered} concepts in themes, ${freeCount} top-level (landmarks/shared/unfiled)`);
  const themeTies = themes.reduce((s, t) => s + (t.tissue || []).length, 0);
  const superTies = supers.reduce((s, x) => s + (x.tissue || []).length, 0);
  const minedSupers = supers.filter((x) => x.tissueAt).length;
  if (themeTies || superTies || minedSupers) {
    console.log(`tissue:    ${superTies} theme tie(s) + ${themeTies} concept tie(s), ${minedSupers}/${supers.length} super-theme(s) mined`);
  }
  const braids = [...themes, ...supers].reduce((s, c) => s + (c.superTissue || []).length, 0);
  if (braids) console.log(`braids:    ${braids} super-tissue braid(s) over the ties`);
  const state = loadState();
  if (state) console.log(`PENDING:   ${state.phase} batch ${state.batchId} — run 'resume'`);
  for (const t of themes.slice(0, 15)) console.log(`  ${t.id} (${t.memberIds.length}) ${t.name}`);
  if (themes.length > 15) console.log(`  … and ${themes.length - 15} more`);
}

// ---------------------------------------------------------------------------
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes('--' + name);
const opt = (name) => { const i = rest.indexOf('--' + name); return i !== -1 ? rest[i + 1] : null; };

const main = async () => {
  switch (cmd) {
    case 'run':
      await cmdRun({
        target: opt('themes') ? Number(opt('themes')) : 100,
        interactive: flag('interactive'),
        skipReview: flag('skip-review')
      });
      break;
    case 'propose':
      await cmdPropose(opt('themes') ? Number(opt('themes')) : 100);
      break;
    case 'resume':
      await cmdResume();
      break;
    case 'review':
      await cmdReview({ interactive: flag('interactive') });
      break;
    case 'adopt':
      await cmdAdopt({ dryRun: flag('dry-run') });
      break;
    case 'l2':
      await cmdL2({ target: opt('super') ? Number(opt('super')) : 12 });
      break;
    case 'tissue':
      await cmdTissue({ limit: opt('limit') ? Number(opt('limit')) : null });
      break;
    case 'supertissue':
      await cmdSuperTissue({ limit: opt('limit') ? Number(opt('limit')) : null });
      break;
    case 'status':
      cmdStatus();
      break;
    default:
      console.log('usage: node pipeline/synthesize.js <run [--themes N] [--interactive] [--skip-review] | propose [--themes N] | review [--interactive] | adopt [--dry-run] | l2 [--super N] | tissue [--limit N] | resume | status>');
  }
};

main().catch((err) => { console.error('fatal: ' + err.message); process.exit(1); });
