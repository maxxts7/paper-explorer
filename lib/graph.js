// Graph operations on the map: concept identity, edge invariants (no bare
// arrows, no cycles), and merges (the self-healing mechanism).

export const EDGE_KINDS = [
  'part-of',            // from is composed of / contains to as a component
  'prerequisite',       // to is a mathematical/conceptual prerequisite of from
  'fixes-limitation',   // from fixes a limitation of to
  'generalizes',        // from generalizes to
  'scales-up',          // from is a scaled-up version of to
  'variant-of',         // from is a variant/specialization of to
  'uses',               // from uses to as an ingredient/tool
  'enabled-by'          // catch-all: to enabled from in some other way
];

export function slugify(name) {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'concept';
}

export function normalizeName(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function uniqueConceptId(map, name) {
  const base = slugify(name);
  if (!map.concepts[base]) return base;
  let n = 2;
  while (map.concepts[`${base}-${n}`]) n++;
  return `${base}-${n}`;
}

// Look a concept up by name or any alias (normalized). This is the first line
// of defense against duplicates: exact-name hits always link, never create.
export function findConceptByName(map, name) {
  const target = normalizeName(name);
  if (!target) return null;
  for (const c of Object.values(map.concepts)) {
    if (normalizeName(c.name) === target) return c;
    if ((c.aliases || []).some((a) => normalizeName(a) === target)) return c;
  }
  return null;
}

export function addConcept(map, fields) {
  const id = uniqueConceptId(map, fields.name);
  const concept = {
    id,
    name: fields.name,
    aliases: fields.aliases || [],
    hoverLine: fields.hoverLine || '',
    mechanism: fields.mechanism || '',
    whyItMatters: fields.whyItMatters || '',
    floor: !!fields.floor,
    // Floor concepts get named so arrows can point at them, never explained.
    floorReason: fields.floor ? fields.floorReason || 'classical background' : null,
    // Provenance: why this concept exists and where it came from.
    origin: fields.origin || null, // { paperId, section, reason }
    decomposed: !!fields.floor, // floor concepts never get broken down
    merges: [],
    createdAt: new Date().toISOString()
  };
  map.concepts[id] = concept;
  return concept;
}

export function addAlias(map, conceptId, alias) {
  const c = map.concepts[conceptId];
  if (!c || !alias) return;
  const norm = normalizeName(alias);
  if (normalizeName(c.name) === norm) return;
  if (!(c.aliases || []).some((a) => normalizeName(a) === norm)) {
    c.aliases = c.aliases || [];
    c.aliases.push(alias);
  }
}

// Would adding from -> to create a cycle? (i.e. is `from` reachable from `to`)
export function createsCycle(map, from, to) {
  if (from === to) return true;
  const adj = new Map();
  for (const e of map.edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  const stack = [to];
  const seen = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (node === from) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of adj.get(node) || []) stack.push(next);
  }
  return false;
}

let edgeCounter = 0;
function newEdgeId(map) {
  let id;
  do {
    id = 'e' + (Date.now().toString(36)) + (edgeCounter++).toString(36);
  } while (map.edges.some((e) => e.id === id));
  return id;
}

// A bare arrow with no explanation is not allowed, ever.
export function addEdge(map, { from, to, kind, explanation, source }) {
  if (!map.concepts[from] || !map.concepts[to]) {
    return { ok: false, reason: `unknown concept: ${!map.concepts[from] ? from : to}` };
  }
  if (!explanation || !explanation.trim()) {
    return { ok: false, reason: 'edge rejected: no explanation' };
  }
  if (!EDGE_KINDS.includes(kind)) kind = 'enabled-by';
  const duplicate = map.edges.find((e) => e.from === from && e.to === to);
  if (duplicate) return { ok: true, edge: duplicate, duplicate: true };
  if (createsCycle(map, from, to)) {
    return { ok: false, reason: `edge rejected: ${from} -> ${to} would create a cycle` };
  }
  const edge = {
    id: newEdgeId(map),
    from,
    to,
    kind,
    explanation: explanation.trim(),
    source: source || null, // { paperId, section }
    createdAt: new Date().toISOString()
  };
  map.edges.push(edge);
  return { ok: true, edge };
}

// Merge absorb into keep. The losing name survives as an alias; the merge is
// recorded on the surviving concept — the map is its own record.
export function mergeConcepts(map, keepId, absorbId, reason) {
  const keep = map.concepts[keepId];
  const absorb = map.concepts[absorbId];
  if (!keep || !absorb || keepId === absorbId) return { ok: false, reason: 'invalid merge pair' };

  const dropped = [];
  const rewired = [];
  const remaining = [];
  for (const e of map.edges) {
    if (e.from !== absorbId && e.to !== absorbId) { remaining.push(e); continue; }
    rewired.push({ ...e, from: e.from === absorbId ? keepId : e.from, to: e.to === absorbId ? keepId : e.to });
  }
  map.edges = remaining;
  for (const e of rewired) {
    if (e.from === e.to) { dropped.push(e); continue; }
    if (map.edges.some((x) => x.from === e.from && x.to === e.to)) { dropped.push(e); continue; }
    if (createsCycle(map, e.from, e.to)) { dropped.push(e); continue; }
    map.edges.push(e);
  }

  addAlias(map, keepId, absorb.name);
  for (const a of absorb.aliases || []) addAlias(map, keepId, a);

  for (const paper of Object.values(map.papers)) {
    for (const key of ['introduces', 'buildsOn']) {
      const list = paper[key] || [];
      const idx = list.indexOf(absorbId);
      if (idx !== -1) {
        if (list.includes(keepId)) list.splice(idx, 1);
        else list[idx] = keepId;
      }
    }
  }

  keep.merges.push({
    absorbedId: absorbId,
    absorbedName: absorb.name,
    reason: reason || 'decomposed into the same parts, wired the same way',
    droppedEdges: dropped.length,
    // Preserve the absorbed concept's own history so nothing is lost.
    absorbedMerges: absorb.merges || [],
    at: new Date().toISOString()
  });
  if (!keep.mechanism && absorb.mechanism) keep.mechanism = absorb.mechanism;
  if (!keep.whyItMatters && absorb.whyItMatters) keep.whyItMatters = absorb.whyItMatters;

  delete map.concepts[absorbId];
  return { ok: true };
}

// How widely a concept is reused — drives node size in the graph view.
export function usageCount(map, conceptId) {
  let n = 0;
  for (const p of Object.values(map.papers)) {
    if ((p.introduces || []).includes(conceptId) || (p.buildsOn || []).includes(conceptId)) n++;
  }
  for (const e of map.edges) if (e.to === conceptId) n++;
  return n;
}
