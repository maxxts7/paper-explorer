// Core processing: turn Haiku's structured decisions into map mutations.
// Shared by the ingestion CLI (bootstrap/spine/branch) and the server's
// lazy "break down" endpoint.
import { loadMap, saveMap } from '../lib/store.js';
import {
  addConcept, addEdge, addAlias, findConceptByName, mergeConcepts, normalizeName
} from '../lib/graph.js';
import {
  buildIndexSnapshot, buildDelta, paperAnalysisTask, decomposeTask,
  paperAnalysisSchema, decomposeSchema, mergeCheckSchema, mergeCheckTask
} from '../lib/prompts.js';
import { callHaiku, recordFailure } from '../lib/haiku.js';

// Hard ceiling on decomposition calls per paper run so a runaway branch can't
// spend without bound. Generous enough for a full bootstrap decomposition.
const MAX_DECOMPOSITIONS = Number(process.env.EXPLORER_MAX_DECOMP || 120);

// Resolve a connection target: an existing id, a name created earlier in this
// batch, or an existing concept under any name/alias.
function resolveTarget(map, ref, nameToId) {
  if (!ref) return null;
  if (map.concepts[ref]) return ref;
  const byBatch = nameToId.get(normalizeName(ref));
  if (byBatch) return byBatch;
  const existing = findConceptByName(map, ref);
  return existing ? existing.id : null;
}

// Create a concept from a Haiku decision — unless the same idea already exists
// under another name, in which case link instead (dedupe beats trust).
function createOrLink(map, decision, origin, run) {
  const existing = findConceptByName(map, decision.name);
  if (existing) {
    if (decision.paperAlias) addAlias(map, existing.id, decision.paperAlias);
    return { id: existing.id, created: false };
  }
  const concept = addConcept(map, {
    name: decision.name,
    hoverLine: decision.hoverLine || '',
    mechanism: decision.isFloor ? '' : decision.mechanism || '',
    whyItMatters: decision.isFloor ? '' : decision.whyItMatters || '',
    floor: decision.isFloor,
    floorReason: decision.floorReason,
    origin
  });
  if (decision.paperAlias) addAlias(map, concept.id, decision.paperAlias);
  if (!decision.isFloor && (!concept.hoverLine || !concept.mechanism)) {
    recordFailure(run, `concept ${concept.id} created with missing explanations`);
  }
  return { id: concept.id, created: true };
}

function applyConnections(map, fromId, connections, source, nameToId, run) {
  for (const conn of connections || []) {
    const toId = resolveTarget(map, conn.to, nameToId);
    if (!toId) {
      recordFailure(run, `edge from ${fromId}: unknown target "${conn.to}"`);
      continue;
    }
    if (toId === fromId) continue;
    const res = addEdge(map, { from: fromId, to: toId, kind: conn.kind, explanation: conn.explanation, source });
    if (!res.ok) recordFailure(run, `edge ${fromId} -> ${toId}: ${res.reason}`);
  }
}

/**
 * Full treatment of one paper: analysis + (for bootstrap/spine) decomposition
 * of every new concept until each branch reaches the floor.
 * Returns the paper record, or null if already ingested (idempotent).
 */
export async function processPaper({ meta, text, textSource }, mode, run) {
  let map = loadMap();
  if (map.papers[meta.id]) return null;

  const snapshot = buildIndexSnapshot(map);
  const snapshotIds = new Set(Object.keys(map.concepts));

  const analysis = await callHaiku({
    run,
    snapshot,
    paperText: text,
    task: paperAnalysisTask(meta, mode),
    schema: paperAnalysisSchema
  });

  const paper = {
    id: meta.id,
    arxivId: meta.arxivId || null,
    title: meta.title,
    authors: meta.authors || [],
    year: meta.year || null,
    url: meta.url,
    contribution: analysis.contribution,
    introduces: [],
    buildsOn: [],
    mode,
    textSource,
    ingestedAt: new Date().toISOString()
  };
  map.papers[paper.id] = paper;

  // Pass 1: settle every concept's identity (link or create) before edges, so
  // connections can reference other concepts from the same batch by name.
  const nameToId = new Map();
  const settled = [];
  for (const d of analysis.concepts) {
    let id = null;
    let created = false;
    if (d.action === 'link' && d.existingId) {
      id = resolveTarget(map, d.existingId, nameToId) || (d.name ? resolveTarget(map, d.name, nameToId) : null);
      if (id && d.paperAlias) addAlias(map, id, d.paperAlias);
      if (!id) recordFailure(run, `link to unknown id "${d.existingId}" (${d.name || d.paperAlias || '?'}) — skipped`);
    }
    if (!id && (d.action === 'create' || d.name)) {
      if (!d.name) { recordFailure(run, 'create decision without a name — skipped'); continue; }
      const origin = { paperId: paper.id, section: d.section || null, reason: d.reason || null };
      ({ id, created } = createOrLink(map, d, origin, run));
    }
    if (!id) continue;
    nameToId.set(normalizeName(map.concepts[id].name), id);
    if (d.name) nameToId.set(normalizeName(d.name), id);
    const role = d.role === 'introduces' && created ? 'introduces' : d.role === 'introduces' ? 'introduces' : 'buildsOn';
    if (!paper[role].includes(id)) paper[role].push(id);
    settled.push({ decision: d, id, created });
  }

  // Pass 2: connections (with provenance to the paper section).
  for (const { decision, id } of settled) {
    applyConnections(map, id, decision.connections, { paperId: paper.id, section: decision.section || null }, nameToId, run);
  }
  saveMap(map);

  // Decomposition: bootstrap and spine papers get every branch broken down to
  // the floor. Branch papers stay shallow — readers trigger breakdown lazily.
  if (mode === 'bootstrap' || mode === 'spine') {
    const queue = settled.filter((s) => s.created && !map.concepts[s.id]?.floor).map((s) => s.id);
    let done = 0;
    while (queue.length) {
      const conceptId = queue.shift();
      map = loadMap();
      const concept = map.concepts[conceptId];
      if (!concept || concept.floor || concept.decomposed) continue;
      if (done >= MAX_DECOMPOSITIONS) {
        recordFailure(run, `decomposition cap (${MAX_DECOMPOSITIONS}) reached; ${queue.length + 1} concepts left shallow`);
        break;
      }
      done++;
      try {
        const newIds = await decomposeOne(map, conceptId, {
          run, snapshot, snapshotIds, paperText: text,
          contextNote: `This concept came up while fully decomposing the paper "${meta.title}".`
        });
        saveMap(map);
        queue.push(...newIds);
      } catch (err) {
        recordFailure(run, `decompose ${conceptId}: ${err.message}`);
      }
    }
  }
  return paper;
}

/**
 * Break one concept down a single level. Mutates `map` in place; caller saves.
 * Returns ids of newly created non-floor parts (candidates for further descent).
 */
export async function decomposeOne(map, conceptId, { run, snapshot, snapshotIds, paperText, contextNote }) {
  const concept = map.concepts[conceptId];
  if (!concept || concept.floor || concept.decomposed) return [];

  const task = buildDelta(map, snapshotIds) + decomposeTask(concept, contextNote);
  const result = await callHaiku({ run, snapshot, paperText, task, schema: decomposeSchema });

  if (result.conceptIsFloor) {
    concept.floor = true;
    concept.floorReason = result.conceptFloorReason || 'classical background';
    concept.decomposed = true;
    concept.mechanism = '';
    concept.whyItMatters = '';
    return [];
  }

  const nameToId = new Map();
  const newIds = [];
  for (const part of result.parts) {
    let id = null;
    let created = false;
    if (part.action === 'link' && part.existingId) {
      id = resolveTarget(map, part.existingId, nameToId);
    }
    if (!id && part.name) {
      const origin = {
        paperId: concept.origin?.paperId || null,
        section: 'decomposition',
        reason: part.reason || `surfaced while breaking down "${concept.name}"`
      };
      ({ id, created } = createOrLink(map, part, origin, run));
    }
    if (!id) { recordFailure(run, `decompose ${conceptId}: unresolvable part ${part.existingId || part.name}`); continue; }
    nameToId.set(normalizeName(map.concepts[id].name), id);
    const res = addEdge(map, {
      from: conceptId,
      to: id,
      kind: part.kind,
      explanation: part.explanation,
      source: { paperId: concept.origin?.paperId || null, section: 'decomposition' }
    });
    if (!res.ok) recordFailure(run, `decompose edge ${conceptId} -> ${id}: ${res.reason}`);
    if (created && !map.concepts[id].floor) newIds.push(id);
  }
  concept.decomposed = true;
  return newIds;
}

// --- merge machinery (used by the sweep and by ambiguity resolution) ----------

function partsOf(map, conceptId) {
  return map.edges
    .filter((e) => e.from === conceptId)
    .map((e) => ({ name: map.concepts[e.to]?.name || e.to, kind: e.kind }));
}

/**
 * Decide whether two concepts are the same idea. Ambiguity is resolved by
 * going deeper: if Haiku isn't confident, decompose both and ask again —
 * identity shows itself at the granular level.
 */
export async function checkAndMerge(map, idA, idB, run) {
  const snapshot = buildIndexSnapshot(map);
  const snapshotIds = new Set(Object.keys(map.concepts));
  const ask = () => callHaiku({
    run, snapshot, paperText: null,
    task: buildDelta(map, snapshotIds) + mergeCheckTask(map.concepts[idA], map.concepts[idB], partsOf(map, idA), partsOf(map, idB)),
    schema: mergeCheckSchema
  });

  let verdict = await ask();
  if (!verdict.confident) {
    for (const id of [idA, idB]) {
      if (map.concepts[id] && !map.concepts[id].decomposed && !map.concepts[id].floor) {
        try {
          await decomposeOne(map, id, { run, snapshot, snapshotIds, paperText: null, contextNote: 'Decomposing to settle whether two concepts are the same idea.' });
        } catch (err) {
          recordFailure(run, `merge-probe decompose ${id}: ${err.message}`);
        }
      }
    }
    verdict = await ask();
  }

  if (verdict.same) {
    const keep = verdict.keepId === idB ? idB : idA;
    const absorb = keep === idA ? idB : idA;
    const res = mergeConcepts(map, keep, absorb, verdict.reason);
    if (!res.ok) { recordFailure(run, `merge ${keep} <- ${absorb}: ${res.reason}`); return false; }
    return true;
  }
  return false;
}
