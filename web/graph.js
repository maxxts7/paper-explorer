// Ancestry graph: a paper's concepts and everything they rest on, down to the
// floor. Depth from the floor renders as elevation bands — the floor is sea
// level, drawn at the bottom; heavily-reused concepts are drawn bigger.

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
    if (visiting.has(id)) return 0; // cycles are forbidden upstream; stay safe anyway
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

export function renderGraph(container, map, { paperId = null, onNodeClick } = {}) {
  container.innerHTML = '';
  const { ids, edges } = subgraphFor(map, paperId);
  if (!ids.size) {
    const msg = document.createElement('div');
    msg.className = 'empty';
    msg.style.margin = '40px auto';
    msg.style.maxWidth = '480px';
    msg.textContent = 'Nothing to draw yet — ingest a paper first.';
    container.appendChild(msg);
    return;
  }

  const depth = computeDepths(ids, edges);
  const maxDepth = Math.max(...depth.values());
  const layers = [];
  for (let d = 0; d <= maxDepth; d++) layers.push([]);
  for (const id of ids) layers[depth.get(id)].push(id);

  // Order within layers: a few barycenter sweeps to reduce crossings.
  const pos = new Map();
  layers.forEach((layer) => layer.sort().forEach((id, i) => pos.set(id, i)));
  const neighbors = new Map();
  for (const e of edges) {
    if (!neighbors.has(e.from)) neighbors.set(e.from, []);
    if (!neighbors.has(e.to)) neighbors.set(e.to, []);
    neighbors.get(e.from).push(e.to);
    neighbors.get(e.to).push(e.from);
  }
  for (let sweep = 0; sweep < 4; sweep++) {
    for (const layer of layers) {
      const score = (id) => {
        const ns = (neighbors.get(id) || []).filter((n) => ids.has(n));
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
      'fill-opacity': (0.015 + t * 0.05).toFixed(3)
    }, world);
  }
  // The floor is sea level.
  const seaY = bandTop[0] + bandRows[0] * rowH + layerGap / 2 - 6;
  el('line', { x1: 20, x2: W - 20, y1: seaY, y2: seaY, class: 'sea-line' }, world);
  const seaLabel = el('text', { x: 26, y: seaY + 16, class: 'band-label' }, world);
  seaLabel.textContent = 'the floor · classical ground — named, never explained';

  // Edges: from the dependent concept down to what enabled it.
  for (const e of edges) {
    const a = xy.get(e.from), b = xy.get(e.to);
    if (!a || !b) continue;
    const midY = (a.y + b.y) / 2;
    el('path', {
      d: `M ${a.x} ${a.y + 10} C ${a.x} ${midY}, ${b.x} ${midY}, ${b.x} ${b.y - 10}`,
      class: 'g-edge'
    }, world);
  }

  // Nodes: radius grows with reuse.
  for (const id of ids) {
    const c = map.concepts[id];
    const { x, y } = xy.get(id);
    const r = Math.min(26, 8 + 3 * Math.sqrt(usageCount(map, id)));
    const g = el('g', { class: 'g-node' + (c.floor ? ' floor' : ''), transform: `translate(${x},${y})`, tabindex: 0, role: 'button' }, world);
    el('circle', { r }, g);
    const label = el('text', { y: r + 13, 'text-anchor': 'middle' }, g);
    label.textContent = c.name.length > 26 ? c.name.slice(0, 24) + '…' : c.name;
    const title = el('title', {}, g);
    title.textContent = `${c.name} — ${c.hoverLine}`;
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
