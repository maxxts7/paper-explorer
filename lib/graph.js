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

// Connective tissue: the lateral relations the dependency DAG cannot carry.
// Ties live INSIDE a theme (between member concepts) or inside a super-theme
// (between member themes) — never in the edge list, never subject to the DAG
// invariants. A tie between a pair the DAG already wires is redundant and is
// filtered out before it can be written.
export const TISSUE_KINDS = [
  'contrasts-with',     // two rival approaches to the same problem
  'in-tension-with',    // a trade-off: strengthening one weakens the other
  'complements',        // the two cover each other's gaps
  'evolves-into',       // from grew into / was superseded by to
  'explains',           // from is the mechanism or evidence behind to
  'enables'             // from supplies what to needs, beyond any dependency edge
];
// Ties of these kinds read the same in both directions.
export const TISSUE_SYMMETRIC = new Set(['contrasts-with', 'in-tension-with', 'complements']);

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

  for (const theme of Object.values(map.themes || {})) {
    const list = theme.memberIds || [];
    const idx = list.indexOf(absorbId);
    if (idx !== -1) {
      if (list.includes(keepId)) list.splice(idx, 1);
      else list[idx] = keepId;
    }
    if ((theme.tissue || []).length) {
      const seen = new Set();
      theme.tissue = theme.tissue.filter((tie) => {
        if (tie.from === absorbId) tie.from = keepId;
        if (tie.to === absorbId) tie.to = keepId;
        if (tie.from === tie.to) return false;
        const key = tie.from < tie.to ? `${tie.from}|${tie.to}` : `${tie.to}|${tie.from}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      pruneSuperTissue(theme);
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

// --- themes -------------------------------------------------------------------
// Themes are a narrative layer OVER the concept graph, not nodes in it: no
// edges touch a theme, and the DAG invariants never see them. A theme claims
// member concepts; each concept belongs to at most one theme.

export function themeMembership(map) {
  const memberOf = new Map();
  for (const t of Object.values(map.themes || {})) {
    for (const id of t.memberIds || []) {
      if (map.concepts[id] && !memberOf.has(id)) memberOf.set(id, t.id);
    }
  }
  return memberOf;
}

export function uniqueThemeId(map, name) {
  const base = 'theme-' + slugify(name);
  if (!map.themes[base] && !map.concepts[base]) return base;
  let n = 2;
  while (map.themes[`${base}-${n}`] || map.concepts[`${base}-${n}`]) n++;
  return `${base}-${n}`;
}

export function addTheme(map, fields) {
  const id = uniqueThemeId(map, fields.name);
  const theme = {
    id,
    name: fields.name,
    hoverLine: fields.hoverLine || '',
    mechanism: fields.mechanism || '',       // how the members work together
    whyItMatters: fields.whyItMatters || '', // the motivation for this line of work
    story: fields.story || '',               // history / lineage of the line
    memberIds: [...new Set(fields.memberIds || [])].filter((m) => map.concepts[m]),
    proposalReason: fields.proposalReason || null, // why the proposer grouped these
    review: null, // filled by the review pass: { at, notes }
    createdAt: new Date().toISOString()
  };
  map.themes[id] = theme;
  return theme;
}

// Dissolving a theme returns its members to the top level; concepts are
// untouched. The theme also leaves whatever super-theme bundled it, taking
// any tissue tied to it along.
export function dissolveTheme(map, themeId) {
  if (!map.themes[themeId]) return { ok: false, reason: 'no such theme' };
  delete map.themes[themeId];
  for (const st of Object.values(map.superThemes || {})) {
    const i = (st.memberThemeIds || []).indexOf(themeId);
    if (i !== -1) st.memberThemeIds.splice(i, 1);
    if ((st.tissue || []).length) {
      st.tissue = st.tissue.filter((tie) => tie.from !== themeId && tie.to !== themeId);
    }
    if (!(st.memberThemeIds || []).length) delete map.superThemes[st.id];
  }
  return { ok: true };
}

// Tissue ties only make sense between current members: whenever membership
// shifts, ties whose endpoints left go with them.
export function pruneTissue(container, memberKey = 'memberIds') {
  if (!(container.tissue || []).length) return;
  const members = new Set(container[memberKey] || []);
  container.tissue = container.tissue.filter((tie) => members.has(tie.from) && members.has(tie.to));
  pruneSuperTissue(container);
}

// A super-tissue braids ties together; when its ties vanish it unravels —
// below two member ties there is nothing left to braid.
export function pruneSuperTissue(container) {
  if (!(container.superTissue || []).length) return;
  const alive = new Set((container.tissue || []).map((t) => t.id));
  container.superTissue = container.superTissue
    .map((g) => ({ ...g, tieIds: (g.tieIds || []).filter((id) => alive.has(id)) }))
    .filter((g) => g.tieIds.length >= 2);
}

let tissueCounter = 0;
export function newTissueId(container) {
  let id;
  do {
    id = 'ts' + Date.now().toString(36) + (tissueCounter++).toString(36);
  } while ((container.tissue || []).some((t) => t.id === id));
  return id;
}

export function newSuperTissueId(container) {
  let id;
  do {
    id = 'sg' + Date.now().toString(36) + (tissueCounter++).toString(36);
  } while ((container.superTissue || []).some((g) => g.id === id));
  return id;
}

// --- super-themes (L2) ----------------------------------------------------------
// A super-theme bundles whole themes the way a theme bundles concepts: a
// narrative folder one level up, explaining how several lines of work come
// together. Each theme belongs to at most one super-theme; no edges touch one.

export function superThemeMembership(map) {
  const memberOf = new Map();
  for (const st of Object.values(map.superThemes || {})) {
    for (const tid of st.memberThemeIds || []) {
      if ((map.themes || {})[tid] && !memberOf.has(tid)) memberOf.set(tid, st.id);
    }
  }
  return memberOf;
}

export function uniqueSuperThemeId(map, name) {
  const taken = (id) => map.superThemes[id] || map.themes[id] || map.concepts[id];
  const base = 'l2-' + slugify(name);
  if (!taken(base)) return base;
  let n = 2;
  while (taken(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function addSuperTheme(map, fields) {
  if (!map.superThemes) map.superThemes = {};
  const claimed = superThemeMembership(map);
  const id = uniqueSuperThemeId(map, fields.name);
  const superTheme = {
    id,
    name: fields.name,
    hoverLine: fields.hoverLine || '',
    mechanism: fields.mechanism || '',       // how the member themes feed each other
    whyItMatters: fields.whyItMatters || '',
    story: fields.story || '',               // the arc in time across the themes
    memberThemeIds: [...new Set(fields.memberThemeIds || [])]
      .filter((tid) => map.themes[tid] && !claimed.has(tid)),
    proposalReason: fields.proposalReason || null,
    createdAt: new Date().toISOString()
  };
  map.superThemes[id] = superTheme;
  return superTheme;
}

// Dissolving a super-theme frees its member themes; the themes are untouched.
export function dissolveSuperTheme(map, superThemeId) {
  if (!(map.superThemes || {})[superThemeId]) return { ok: false, reason: 'no such super-theme' };
  delete map.superThemes[superThemeId];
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
