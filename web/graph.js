// Ancestry graph: a paper's concepts and everything they rest on, down to the
// floor. Depth from the floor renders as elevation bands — the floor is sea
// level, drawn at the bottom; heavily-reused concepts are drawn bigger.
// Themes render as folders: members collapse into one theme node (edges
// reroute to it) until the theme is expanded.

const NS = 'http://www.w3.org/2000/svg';
function el(name, attrs = {}, parent = null) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

function usageCount(map, id) {
  let n = 0;
  for (const p of Object.values(map.papers)) {
    if ((p.introduces || []).includes(id) || (p.buildsOn || []).includes(id)) n++;
  }
  for (const e of map.edges) if (e.to === id) n++;
  return n;
}

// Subgraph reachable downward (toward the floor) from a paper's concepts.
function subgraphFor(map, paperId) {
  if (!paperId) {
    return { ids: new Set(Object.keys(map.concepts)), edges: map.edges };
  }
  const paper = map.papers[paperId];
  const seeds = [...(paper?.introduces || []), ...(paper?.buildsOn || [])];
  const ids = new Set(seeds.filter((id) => map.concepts[id]));
  const queue = [...ids];
  const out = new Map();
  for (const e of map.edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e.to);
  }
  while (queue.length) {
    const id = queue.shift();
    for (const next of out.get(id) || []) {
      if (!ids.has(next) && map.concepts[next]) { ids.add(next); queue.push(next); }
    }
  }
  return { ids, edges: map.edges.filter((e) => ids.has(e.from) && ids.has(e.to)) };
}

// Fold collapsed-theme members into their theme node, and collapsed themes
// into their super-theme node: every concept maps to a representative (itself,
// its theme, or its theme's super-theme), edges reroute and dedupe.
function collapseThemes(map, ids, edges, expandedThemes, expandedSuper) {
  const themeOf = new Map();
  for (const t of Object.values(map.themes || {})) {
    for (const mid of t.memberIds || []) {
      if (ids.has(mid) && !themeOf.has(mid)) themeOf.set(mid, t.id);
    }
  }
  const superOf = new Map();
  for (const s of Object.values(map.superThemes || {})) {
    if (expandedSuper.has(s.id)) continue;
    for (const tid of s.memberThemeIds || []) {
      if (!superOf.has(tid)) superOf.set(tid, s.id);
    }
  }
  // A collapsed super-theme swallows its themes' members even when a member
  // theme is itself expanded — the outer fold wins.
  const rep = (id) => {
    const t = themeOf.get(id);
    if (!t) return id;
    const s = superOf.get(t);
    if (s) return s;
    return expandedThemes.has(t) ? id : t;
  };
  const nodeIds = new Set([...ids].map(rep));
  const seen = new Set();
  const drawEdges = [];
  for (const e of edges) {
    const from = rep(e.from);
    const to = rep(e.to);
    if (from === to) continue; // edges inside a folded theme vanish
    const key = from + '|' + to;
    if (seen.has(key)) continue;
    seen.add(key);
    drawEdges.push({ from, to });
  }

  // Connective tissue rides along as dashed lateral edges wherever both
  // endpoints are visible as distinct nodes: concept ties surface when their
  // theme is unfolded, theme ties when their super-theme is.
  const tissueEdges = [];
  const tissueSeen = new Set();
  const pushTie = (from, to) => {
    if (!from || !to || from === to) return;
    if (!nodeIds.has(from) || !nodeIds.has(to)) return;
    const key = from < to ? from + '|' + to : to + '|' + from;
    if (tissueSeen.has(key)) return;
    tissueSeen.add(key);
    tissueEdges.push({ from, to });
  };
  for (const t of Object.values(map.themes || {})) {
    for (const tie of t.tissue || []) {
      if (!ids.has(tie.from) || !ids.has(tie.to)) continue;
      pushTie(rep(tie.from), rep(tie.to));
    }
  }
  const repTheme = (tid) => superOf.get(tid) || (expandedThemes.has(tid) ? null : tid);
  for (const s of Object.values(map.superThemes || {})) {
    for (const tie of s.tissue || []) pushTie(repTheme(tie.from), repTheme(tie.to));
  }
  return { nodeIds, drawEdges, tissueEdges };
}

// Longest path down to a sink — sinks (floor and undecomposed leaves) sit at
// depth 0, the bottom of the drawing.
function computeDepths(ids, edges) {
  const out = new Map();
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e.to);
  }
  const depth = new Map();
  const visiting = new Set();
  function dfs(id) {
    if (depth.has(id)) return depth.get(id);
    if (visiting.has(id)) return 0; // rerouted theme edges may loop; stay safe
    visiting.add(id);
    const kids = (out.get(id) || []).filter((k) => ids.has(k));
    const d = kids.length ? 1 + Math.max(...kids.map(dfs)) : 0;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  }
  for (const id of ids) dfs(id);
  return depth;
}

export function renderGraph(container, map, { paperId = null, onNodeClick, expandedThemes = new Set(), expandedSuper = new Set() } = {}) {
  container.innerHTML = '';
  const sub = subgraphFor(map, paperId);
  const { nodeIds, drawEdges, tissueEdges } = collapseThemes(map, sub.ids, sub.edges, expandedThemes, expandedSuper);
  if (!nodeIds.size) {
    const msg = document.createElement('div');
    msg.className = 'empty';
    msg.style.margin = '40px auto';
    msg.style.maxWidth = '480px';
    msg.textContent = 'Nothing to draw yet — ingest a paper first.';
    container.appendChild(msg);
    return;
  }

  const depth = computeDepths(nodeIds, drawEdges);
  const maxDepth = Math.max(...depth.values());
  const layers = [];
  for (let d = 0; d <= maxDepth; d++) layers.push([]);
  for (const id of nodeIds) layers[depth.get(id)].push(id);

  // Order within layers: a few barycenter sweeps to reduce crossings.
  const pos = new Map();
  layers.forEach((layer) => layer.sort().forEach((id, i) => pos.set(id, i)));
  const neighbors = new Map();
  for (const e of [...drawEdges, ...tissueEdges]) {
    if (!neighbors.has(e.from)) neighbors.set(e.from, []);
    if (!neighbors.has(e.to)) neighbors.set(e.to, []);
    neighbors.get(e.from).push(e.to);
    neighbors.get(e.to).push(e.from);
  }
  for (let sweep = 0; sweep < 4; sweep++) {
    for (const layer of layers) {
      const score = (id) => {
        const ns = (neighbors.get(id) || []).filter((n) => nodeIds.has(n));
        return ns.length ? ns.reduce((s, n) => s + pos.get(n), 0) / ns.length : pos.get(id);
      };
      layer.sort((a, b) => score(a) - score(b));
      layer.forEach((id, i) => pos.set(id, i));
    }
  }

  // Wide layers wrap into multiple rows so the map stays navigable.
  const slotW = 148;
  const rowH = 112;
  const layerGap = 44;
  const MAX_PER_ROW = 22;
  const widest = Math.max(...layers.map((l) => l.length));
  const W = Math.max(900, Math.min(widest, MAX_PER_ROW) * slotW + 160);

  // Assign y bands top (deepest concepts) to bottom (the floor).
  const bandTop = new Array(maxDepth + 1);
  const bandRows = layers.map((l) => Math.max(1, Math.ceil(l.length / MAX_PER_ROW)));
  let cursor = 60;
  for (let d = maxDepth; d >= 0; d--) {
    bandTop[d] = cursor;
    cursor += bandRows[d] * rowH + layerGap;
  }
  const H = cursor + 60;

  const xy = new Map();
  layers.forEach((layer, d) => {
    layer.forEach((id, i) => {
      const row = Math.floor(i / MAX_PER_ROW);
      const rowLen = Math.min(MAX_PER_ROW, layer.length - row * MAX_PER_ROW);
      const col = i % MAX_PER_ROW;
      xy.set(id, {
        x: W / 2 + (col - (rowLen - 1) / 2) * slotW,
        y: bandTop[d] + row * rowH + rowH / 2
      });
    });
  });

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}` }, container);
  const world = el('g', {}, svg);

  // Elevation bands: deeper toward the floor, more sea-tinted.
  for (let d = 0; d <= maxDepth; d++) {
    const t = maxDepth ? (maxDepth - d) / maxDepth : 1;
    el('rect', {
      x: 0, y: bandTop[d] - layerGap / 2, width: W, height: bandRows[d] * rowH + layerGap, class: 'band',
      'fill-opacity': (0.02 + t * 0.075).toFixed(3)
    }, world);
  }
  // The floor is sea level.
  const seaY = bandTop[0] + bandRows[0] * rowH + layerGap / 2 - 6;
  el('line', { x1: 20, x2: W - 20, y1: seaY, y2: seaY, class: 'sea-line' }, world);
  const seaLabel = el('text', { x: 26, y: seaY + 16, class: 'band-label' }, world);
  seaLabel.textContent = 'the floor · classical ground — named, never explained';

  // Edges: from the dependent node down to what enabled it.
  for (const e of drawEdges) {
    const a = xy.get(e.from), b = xy.get(e.to);
    if (!a || !b) continue;
    const midY = (a.y + b.y) / 2;
    el('path', {
      d: `M ${a.x} ${a.y + 10} C ${a.x} ${midY}, ${b.x} ${midY}, ${b.x} ${b.y - 10}`,
      class: 'g-edge'
    }, world);
  }
  // Tissue: lateral ties, dashed. Same-band ties bow upward so they don't
  // run through the nodes sitting between their endpoints.
  for (const e of tissueEdges) {
    const a = xy.get(e.from), b = xy.get(e.to);
    if (!a || !b) continue;
    const bow = Math.abs(a.y - b.y) < 40 ? 34 + Math.abs(a.x - b.x) * 0.04 : 0;
    el('path', {
      d: `M ${a.x} ${a.y} Q ${(a.x + b.x) / 2} ${(a.y + b.y) / 2 - bow}, ${b.x} ${b.y}`,
      class: 'g-edge tissue'
    }, world);
  }

  // Nodes: concepts sized by reuse; themes and super-themes drawn as folders
  // sized by contents.
  for (const id of nodeIds) {
    const superT = (map.superThemes || {})[id];
    const theme = (map.themes || {})[id];
    const c = superT || theme || map.concepts[id];
    if (!c) continue;
    const { x, y } = xy.get(id);
    const conceptCount = superT
      ? (superT.memberThemeIds || []).reduce((n, tid) => n + (((map.themes || {})[tid] || {}).memberIds || []).length, 0)
      : theme ? (theme.memberIds || []).length : 0;
    const r = superT
      ? Math.min(38, 16 + 2 * Math.sqrt(conceptCount))
      : theme
        ? Math.min(30, 12 + 2 * Math.sqrt(conceptCount))
        : Math.min(26, 8 + 3 * Math.sqrt(usageCount(map, id)));
    const cls = 'g-node' + (superT ? ' theme l2' : theme ? ' theme' : c.floor ? ' floor' : '');
    const g = el('g', { class: cls, transform: `translate(${x},${y})`, tabindex: 0, role: 'button' }, world);
    el('circle', { r }, g);
    if (superT || theme) {
      const count = el('text', { y: 4, 'text-anchor': 'middle', class: 'theme-count' }, g);
      count.textContent = superT ? (superT.memberThemeIds || []).length : conceptCount;
    }
    const label = el('text', { y: r + 13, 'text-anchor': 'middle' }, g);
    label.textContent = c.name.length > 26 ? c.name.slice(0, 24) + '…' : c.name;
    const title = el('title', {}, g);
    title.textContent = superT
      ? `${c.name} — L2 · ${(superT.memberThemeIds || []).length} themes · ${conceptCount} concepts inside — ${c.hoverLine}`
      : theme
        ? `${c.name} — theme · ${conceptCount} concepts inside — ${c.hoverLine}`
        : `${c.name} — ${c.hoverLine}`;
    const open = () => onNodeClick && onNodeClick(id);
    g.addEventListener('click', open);
    g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } });
  }

  // Pan & zoom on the world group. The viewBox spans W horizontally; `unit`
  // converts screen pixels to viewBox units for gestures.
  const cw = container.clientWidth || 1000;
  const ch = container.clientHeight || 640;
  const unit = W / cw;
  const vbH = ch * unit;
  svg.setAttribute('viewBox', `0 0 ${W} ${vbH}`);
  const view = { x: 0, y: 0, k: 1 };
  view.k = Math.min(1, vbH / H) * 0.96;
  view.x = (W - W * view.k) / 2;
  view.y = Math.max(10, (vbH - H * view.k) / 2);
  const apply = () => world.setAttribute('transform', `translate(${view.x},${view.y}) scale(${view.k})`);
  apply();

  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const rect = svg.getBoundingClientRect();
    const mx = (e.clientX - rect.left) * unit;
    const my = (e.clientY - rect.top) * unit;
    view.x = mx - (mx - view.x) * factor;
    view.y = my - (my - view.y) * factor;
    view.k *= factor;
    apply();
  }, { passive: false });

  let drag = null;
  svg.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.g-node')) return;
    drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
    svg.classList.add('dragging');
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener('pointermove', (e) => {
    if (!drag) return;
    view.x = drag.vx + (e.clientX - drag.x) * unit;
    view.y = drag.vy + (e.clientY - drag.y) * unit;
    apply();
  });
  svg.addEventListener('pointerup', () => { drag = null; svg.classList.remove('dragging'); });
}
