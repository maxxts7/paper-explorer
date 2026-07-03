// Atlas Reader front end. All derivation happens here from two documents:
// /api/map (the map is the database) and /api/pipeline (run health).
import { barChart, legend, bindTooltip } from './charts.js';
import { renderGraph } from './graph.js';

const state = { map: null, pipeline: null };
const view = document.getElementById('view');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

async function fetchState() {
  const [map, pipeline] = await Promise.all([
    fetch('/api/map').then((r) => r.json()),
    fetch('/api/pipeline').then((r) => r.json())
  ]);
  state.map = map;
  state.pipeline = pipeline;
}

async function refresh() {
  await fetchState();
  route();
  if (drawerStack.length) renderDrawer();
}

// ---------------------------------------------------------------------------
// Derivations over the map
// ---------------------------------------------------------------------------
const papersOrdered = () => Object.values(state.map.papers).sort((a, b) => (a.ingestedAt || '').localeCompare(b.ingestedAt || ''));

function conceptsOfPaper(paper) {
  return [...new Set([...(paper.introduces || []), ...(paper.buildsOn || [])])].filter((id) => state.map.concepts[id]);
}

function papersUsing(conceptId) {
  return papersOrdered().filter((p) => (p.introduces || []).includes(conceptId) || (p.buildsOn || []).includes(conceptId));
}

// A concept is familiar on a paper's page if an earlier paper already used it.
function isFamiliar(conceptId, paper) {
  return papersUsing(conceptId).some((p) => (p.ingestedAt || '') < (paper.ingestedAt || ''));
}

function allMerges() {
  const out = [];
  for (const c of Object.values(state.map.concepts)) {
    for (const m of c.merges || []) out.push({ ...m, into: c.name, intoId: c.id });
  }
  return out.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
}

function estimateIndexTokens() {
  let chars = 0;
  for (const c of Object.values(state.map.concepts)) {
    chars += c.id.length + c.name.length + (c.aliases || []).join(' ').length + (c.hoverLine || '').length + 12;
  }
  return Math.round(chars / 4);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
function route() {
  const hash = location.hash || '#/library';
  const [, page, arg] = hash.split('/');
  document.querySelectorAll('.tabs a').forEach((a) => {
    a.classList.toggle('active', a.dataset.tab === (page === 'paper' ? 'library' : page));
  });
  view.className = page === 'graph' ? 'wide' : '';
  if (page === 'paper' && arg) renderPaper(decodeURIComponent(arg));
  else if (page === 'graph') renderGraphView(arg ? decodeURIComponent(arg) : null);
  else if (page === 'dashboard') renderDashboard();
  else renderLibrary();
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
function renderLibrary() {
  const papers = papersOrdered();
  const spineQueued = (state.map.spine?.entries || []).filter((e) => e.status === 'queued');
  let html = `
    <p class="eyebrow">Sheet · Library</p>
    <h1>The library</h1>
    <p class="sub">${papers.length ? `${papers.length} paper${papers.length === 1 ? '' : 's'} on the map, ${Object.keys(state.map.concepts).length} concepts underneath them.` : 'Papers enter through the ingestion job, not the UI.'}</p>
  `;
  if (!papers.length) {
    html += `<div class="empty">The map is empty. Start with the bootstrap — fully decomposing <i>Attention Is All You Need</i>:<br><br><code>npm run ingest bootstrap</code><br><br>then walk the spine with <code>npm run ingest spine --all</code>.</div>`;
  } else {
    for (const p of [...papers].reverse()) {
      const created = conceptsOfPaper(p).filter((id) => state.map.concepts[id]?.origin?.paperId === p.id).length;
      html += `
        <a class="paper-card" href="#/paper/${encodeURIComponent(p.id)}">
          <h3>${esc(p.title)}<span class="mode-chip ${esc(p.mode)}">${esc(p.mode)}</span></h3>
          <p class="paper-meta">${esc((p.authors || []).slice(0, 4).join(', '))}${(p.authors || []).length > 4 ? ' et al.' : ''}${p.year ? ' · ' + p.year : ''}</p>
          <p class="paper-contrib">${esc(p.contribution || '')}</p>
          <div class="paper-counts"><span>introduces <b>${(p.introduces || []).length}</b></span><span>builds on <b>${(p.buildsOn || []).length}</b></span><span>new to the map <b>${created}</b></span></div>
        </a>`;
    }
  }
  if (spineQueued.length) {
    html += `<h2>Up next on the spine</h2><ul class="spine-queue">` + spineQueued.map((e) => `
      <li>${esc(e.title)}${e.year ? ` (${e.year})` : ''}${e.addedBy === 'proposal' ? ' <span class="badge new">proposed</span>' : ''}
      ${e.reason ? `<span class="why">${esc(e.reason)}</span>` : ''}</li>`).join('') + `</ul>`;
  }
  view.innerHTML = html;
}

// ---------------------------------------------------------------------------
// Paper page
// ---------------------------------------------------------------------------
function conceptRow(id, paper) {
  const c = state.map.concepts[id];
  if (!c) return '';
  const familiar = isFamiliar(id, paper);
  return `
    <button class="concept-row" data-concept="${esc(id)}">
      <span class="c-name">${esc(c.name)}</span>
      ${c.floor ? '<span class="badge floor">floor</span>' : ''}
      ${familiar ? '<span class="badge familiar">familiar</span>' : ''}
      <span class="c-hover">${esc(c.hoverLine)}</span>
    </button>`;
}

function renderPaper(id) {
  const p = state.map.papers[id];
  if (!p) { view.innerHTML = '<div class="empty">No such paper.</div>'; return; }
  const intro = (p.introduces || []).filter((x) => state.map.concepts[x]);
  const builds = (p.buildsOn || []).filter((x) => state.map.concepts[x]);
  view.innerHTML = `
    <div class="paper-head">
      <p class="eyebrow">Sheet · Paper<span class="mode-chip ${esc(p.mode)}">${esc(p.mode)}</span></p>
      <h1>${esc(p.title)}</h1>
      <p class="paper-meta">${esc((p.authors || []).join(', '))}${p.year ? ' · ' + p.year : ''} ·
        <a class="outlink" href="${esc(p.url)}" target="_blank" rel="noopener">open the paper ↗</a></p>
      <p class="paper-contrib"><b>Contribution:</b> ${esc(p.contribution || '—')}</p>
    </div>
    <div class="legend-panels">
      <section class="legend-panel">
        <h2>Introduces</h2>
        <p class="hint">Ideas this paper originates.</p>
        ${intro.map((c) => conceptRow(c, p)).join('') || '<p class="note">Nothing — this paper only builds on existing ideas.</p>'}
      </section>
      <section class="legend-panel">
        <h2>Builds on</h2>
        <p class="hint">Ideas it inherits; “familiar” means an earlier paper already met them.</p>
        ${builds.map((c) => conceptRow(c, p)).join('') || '<p class="note">Nothing recorded.</p>'}
      </section>
    </div>
    <p class="paper-actions"><a href="#/graph/${encodeURIComponent(p.id)}">View this paper’s full ancestry down to the floor →</a></p>
  `;
  view.querySelectorAll('[data-concept]').forEach((btn) => {
    btn.addEventListener('click', () => openConcept(btn.dataset.concept, true));
  });
}

// ---------------------------------------------------------------------------
// Concept drawer — the gazetteer entry, with breadcrumb descent
// ---------------------------------------------------------------------------
const drawer = document.getElementById('drawer');
const scrim = document.getElementById('drawer-scrim');
let drawerStack = [];
let drawerEditing = false;

function openConcept(id, reset = false) {
  if (reset) drawerStack = [];
  if (drawerStack[drawerStack.length - 1] !== id) drawerStack.push(id);
  drawerEditing = false;
  renderDrawer();
}

function closeDrawer() {
  drawerStack = [];
  drawer.hidden = true;
  scrim.hidden = true;
}
scrim.addEventListener('click', closeDrawer);
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawerStack.length) closeDrawer(); });

function edgeRow(e, direction) {
  const otherId = direction === 'out' ? e.to : e.from;
  const other = state.map.concepts[otherId];
  if (!other) return '';
  const src = e.source?.paperId && state.map.papers[e.source.paperId]
    ? `${state.map.papers[e.source.paperId].title}${e.source.section ? ' · ' + e.source.section : ''}` : (e.source?.section || '');
  return `
    <div class="edge-row" data-edge="${esc(e.id)}">
      <div class="edge-head">
        <button class="edge-target" data-goto="${esc(otherId)}">${direction === 'out' ? '↓' : '↑'} ${esc(other.name)}</button>
        <span class="kind-chip">${esc(e.kind)}</span>
        <span class="edge-tools"><button class="icon-btn" data-edit-edge="${esc(e.id)}" title="Edit explanation">✎</button></span>
      </div>
      <p class="edge-why" data-edge-why="${esc(e.id)}">${esc(e.explanation)}</p>
      ${src ? `<span class="edge-src">${esc(src)}</span>` : ''}
    </div>`;
}

function renderDrawer() {
  const id = drawerStack[drawerStack.length - 1];
  const c = state.map.concepts[id];
  if (!c) { closeDrawer(); return; }
  drawer.hidden = false;
  scrim.hidden = false;

  const restsOn = state.map.edges.filter((e) => e.from === id);
  const supports = state.map.edges.filter((e) => e.to === id);
  const used = papersUsing(id);

  const crumbs = drawerStack.map((cid, i) => {
    const cc = state.map.concepts[cid];
    const last = i === drawerStack.length - 1;
    return `${i ? '<span class="crumb-sep">›</span>' : ''}<button class="crumb ${last ? 'here' : ''}" data-crumb="${i}">${esc(cc ? cc.name : cid)}</button>`;
  }).join('');

  const body = drawerEditing ? `
    <label class="edit-label" for="f-hover">Hover line</label>
    <input id="f-hover" class="edit-field" value="${esc(c.hoverLine)}" />
    <label class="edit-label" for="f-mech">Mechanism</label>
    <textarea id="f-mech" class="edit-field">${esc(c.mechanism)}</textarea>
    <label class="edit-label" for="f-why">Why it matters</label>
    <textarea id="f-why" class="edit-field">${esc(c.whyItMatters)}</textarea>
    <div class="btn-row">
      <button class="btn primary" id="save-concept">Save changes</button>
      <button class="btn" id="cancel-edit">Cancel</button>
    </div>` : c.floor ? `
    <div class="floor-banner"><b>Floor concept.</b> Named so arrows can point at it, never explained or broken down.<br>${esc(c.floorReason || '')}</div>` : `
    <h2>Mechanism</h2>
    <p class="prose">${esc(c.mechanism) || '<span class="note">Not written yet.</span>'}</p>
    <h2>Why it matters</h2>
    <p class="prose">${esc(c.whyItMatters) || '<span class="note">Not written yet.</span>'}</p>`;

  const breakdownBtn = c.floor ? '' : c.decomposed
    ? (restsOn.length ? '' : '<p class="note">Broken down — nothing underneath but the floor.</p>')
    : `<div class="btn-row"><button class="btn primary" id="breakdown">Break down ↓</button><span class="note">descend one level — Haiku maps what this rests on</span></div>`;

  drawer.innerHTML = `
    <button class="close" title="Close" aria-label="Close concept card">✕</button>
    <div class="crumbs">${crumbs}</div>
    <div class="concept-id">${esc(c.id)}${c.origin?.paperId && state.map.papers[c.origin.paperId] ? ` · from “${esc(state.map.papers[c.origin.paperId].title)}”${c.origin.section ? ' · ' + esc(c.origin.section) : ''}` : ''}</div>
    <h1>${esc(c.name)}${c.floor ? '<span class="badge floor">floor</span>' : ''}</h1>
    ${(c.aliases || []).length ? `<p class="aliases">also known as: ${esc(c.aliases.join(' · '))}</p>` : ''}
    <p class="prose">${esc(c.hoverLine)}</p>
    ${c.origin?.reason ? `<p class="note">Why it exists: ${esc(c.origin.reason)}</p>` : ''}
    ${body}
    ${breakdownBtn}
    <div id="drawer-error"></div>
    ${restsOn.length ? `<h2>Rests on</h2>${restsOn.map((e) => edgeRow(e, 'out')).join('')}` : ''}
    ${supports.length ? `<h2>Supports</h2>${supports.map((e) => edgeRow(e, 'in')).join('')}` : ''}
    ${(c.merges || []).length ? `<h2>Merge history</h2>${c.merges.map((m) => `<p class="note">absorbed “${esc(m.absorbedName)}” — ${esc(m.reason)} <span class="edge-src">${fmtDate(m.at)}</span></p>`).join('')}` : ''}
    <h2>Papers using this</h2>
    ${used.length ? `<ul class="papers-using">${used.map((p) => `<li><a href="#/paper/${encodeURIComponent(p.id)}">${esc(p.title)}</a>${(p.introduces || []).includes(id) ? ' <span class="badge new">introduces</span>' : ''}</li>`).join('')}</ul>` : '<p class="note">No papers yet — this surfaced during a breakdown.</p>'}
    ${!drawerEditing ? '<div class="btn-row"><button class="btn" id="edit-concept">Edit</button></div>' : ''}
  `;

  drawer.querySelector('.close').addEventListener('click', closeDrawer);
  drawer.querySelectorAll('[data-crumb]').forEach((b) => b.addEventListener('click', () => {
    drawerStack = drawerStack.slice(0, Number(b.dataset.crumb) + 1);
    drawerEditing = false;
    renderDrawer();
  }));
  drawer.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => openConcept(b.dataset.goto)));
  drawer.querySelectorAll('a[href^="#/paper/"]').forEach((a) => a.addEventListener('click', closeDrawer));

  const editBtn = drawer.querySelector('#edit-concept');
  if (editBtn) editBtn.addEventListener('click', () => { drawerEditing = true; renderDrawer(); });
  const cancelBtn = drawer.querySelector('#cancel-edit');
  if (cancelBtn) cancelBtn.addEventListener('click', () => { drawerEditing = false; renderDrawer(); });
  const saveBtn = drawer.querySelector('#save-concept');
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    await fetch(`/api/concepts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hoverLine: drawer.querySelector('#f-hover').value,
        mechanism: drawer.querySelector('#f-mech').value,
        whyItMatters: drawer.querySelector('#f-why').value
      })
    });
    drawerEditing = false;
    await refresh();
  });

  const bd = drawer.querySelector('#breakdown');
  if (bd) bd.addEventListener('click', async () => {
    bd.disabled = true;
    bd.textContent = 'Breaking down…';
    const res = await fetch(`/api/concepts/${encodeURIComponent(id)}/breakdown`, { method: 'POST' });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      drawer.querySelector('#drawer-error').innerHTML = `<p class="error-note">Breakdown failed: ${esc(err.error || res.statusText)}</p>`;
      bd.disabled = false;
      bd.textContent = 'Break down ↓';
      return;
    }
    await refresh();
  });

  drawer.querySelectorAll('[data-edit-edge]').forEach((b) => b.addEventListener('click', () => {
    const edgeId = b.dataset.editEdge;
    const p = drawer.querySelector(`[data-edge-why="${CSS.escape(edgeId)}"]`);
    const edge = state.map.edges.find((e) => e.id === edgeId);
    if (!p || !edge) return;
    p.outerHTML = `
      <div data-edge-why="${esc(edgeId)}">
        <textarea class="edit-field" id="edge-field-${esc(edgeId)}">${esc(edge.explanation)}</textarea>
        <div class="btn-row"><button class="btn primary" id="edge-save-${esc(edgeId)}">Save</button></div>
      </div>`;
    drawer.querySelector(`#edge-save-${CSS.escape(edgeId)}`).addEventListener('click', async () => {
      await fetch(`/api/edges/${encodeURIComponent(edgeId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ explanation: drawer.querySelector(`#edge-field-${CSS.escape(edgeId)}`).value })
      });
      await refresh();
    });
  }));

  drawer.scrollTop = 0;
}

// ---------------------------------------------------------------------------
// Graph view
// ---------------------------------------------------------------------------
function renderGraphView(paperId) {
  const p = paperId ? state.map.papers[paperId] : null;
  view.innerHTML = `
    <div class="graph-wrap" id="graph-canvas"></div>
  `;
  const wrap = view.querySelector('#graph-canvas');
  const canvas = document.createElement('div');
  canvas.style.cssText = 'position:absolute;inset:0';
  wrap.appendChild(canvas);
  const hud = document.createElement('div');
  hud.className = 'graph-hud';
  hud.innerHTML = p
    ? `<p class="eyebrow">Ancestry</p><h1>${esc(p.title)}</h1><p class="note">Everything this paper rests on, down to the floor. Bigger = more reused. <a href="#/graph">whole map →</a></p>`
    : `<p class="eyebrow">The map</p><h1>Every concept, one map</h1><p class="note">Floor at the bottom; drag to pan, scroll to zoom, click a node to open it.</p>`;
  wrap.appendChild(hud);
  renderGraph(canvas, state.map, { paperId, onNodeClick: (id) => openConcept(id, true) });
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
function renderDashboard() {
  const papers = papersOrdered();
  const merges = allMerges();
  const runs = [...(state.pipeline.runs || [])].reverse();
  const floorConcepts = Object.values(state.map.concepts).filter((c) => c.floor)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  const perPaper = papers.map((p) => {
    const ids = conceptsOfPaper(p);
    const created = Object.values(state.map.concepts).filter((c) => c.origin?.paperId === p.id).length;
    const linked = ids.filter((cid) => state.map.concepts[cid]?.origin?.paperId !== p.id).length;
    return { title: p.title, created, linked };
  });

  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString();
  const mergesThisWeek = merges.filter((m) => (m.at || '') >= weekAgo).length;

  const indexTokens = estimateIndexTokens();
  const contextTokens = 200000;
  const pct = Math.min(100, (indexTokens / contextTokens) * 100);

  const totalCost = runs.reduce((s, r) => s + (r.costUSD || 0), 0);
  const totalFailures = runs.reduce((s, r) => s + (r.failures?.length || 0), 0);

  view.innerHTML = `
    <p class="eyebrow">Sheet · Dashboard</p>
    <h1>Is the thesis holding?</h1>
    <p class="sub">The first paper is expensive; the fiftieth should be nearly free. New concepts per paper should fall, links to existing should rise.</p>
    <div class="dash-grid">
      <div class="dash-card" id="thesis-card">
        <h2>New vs. linked, per paper</h2>
        <p class="hint">In ingestion order. “New to the map” counts every concept a paper's run created, including breakdowns.</p>
        <div id="thesis-chart"></div>
      </div>

      <div class="dash-card third">
        <h2>Self-healing</h2>
        <p class="hint">Merges read straight off the map. A hot merge rate is the duplicate alarm.</p>
        <div class="stat-row">
          <div><div class="stat-value">${merges.length}</div><div class="stat-label">merges, all time</div></div>
          <div><div class="stat-value">${mergesThisWeek}</div><div class="stat-label">last 7 days</div></div>
        </div>
        <ul class="mini-list">${merges.slice(0, 5).map((m) => `
          <li>“${esc(m.absorbedName)}” → <b>${esc(m.into)}</b>
            <span class="why">${esc(m.reason)}</span>
            <span class="when">${fmtDate(m.at)}</span></li>`).join('') || '<li class="note">No merges yet.</li>'}
        </ul>
      </div>

      <div class="dash-card third">
        <h2>Floor decisions</h2>
        <p class="hint">Where breakdowns stopped, and why.</p>
        <div class="stat-row"><div><div class="stat-value">${floorConcepts.length}</div><div class="stat-label">floor concepts</div></div></div>
        <ul class="mini-list">${floorConcepts.slice(0, 5).map((c) => `
          <li><b>${esc(c.name)}</b><span class="why"> — ${esc(c.floorReason || '')}</span></li>`).join('') || '<li class="note">None yet.</li>'}
        </ul>
      </div>

      <div class="dash-card third">
        <h2>Index vs. context window</h2>
        <p class="hint">The whole index rides along on every call; it must keep fitting.</p>
        <div class="stat-value">${(indexTokens / 1000).toFixed(1)}k<span class="stat-label"> / 200k tokens</span></div>
        <div class="meter"><div style="width:${pct.toFixed(1)}%"></div></div>
        <div class="stat-label">${pct.toFixed(1)}% of Haiku's context window (estimated)</div>
        <div class="stat-row" style="margin-top:14px">
          <div><div class="stat-value">${Object.keys(state.map.concepts).length}</div><div class="stat-label">concepts</div></div>
          <div><div class="stat-value">${state.map.edges.length}</div><div class="stat-label">connections</div></div>
        </div>
      </div>

      <div class="dash-card half">
        <h2>Pipeline health</h2>
        <p class="hint">Every run: calls, spend, failures.</p>
        <div class="stat-row" style="margin-bottom:10px">
          <div><div class="stat-value">$${totalCost.toFixed(2)}</div><div class="stat-label">total spend</div></div>
          <div><div class="stat-value ${totalFailures ? 'delta-bad' : ''}">${totalFailures}</div><div class="stat-label">recorded issues</div></div>
        </div>
        <table class="runs-table"><thead><tr><th>run</th><th>kind</th><th style="text-align:right">calls</th><th style="text-align:right">tokens</th><th style="text-align:right">$</th><th>status</th></tr></thead>
        <tbody>${runs.slice(0, 10).map((r) => `
          <tr><td>${esc((r.label || '').slice(0, 34))}</td><td>${esc(r.kind)}</td>
          <td class="num">${r.calls || 0}</td>
          <td class="num">${(((r.inputTokens || 0) + (r.outputTokens || 0) + (r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0)) / 1000).toFixed(0)}k</td>
          <td class="num">${(r.costUSD || 0).toFixed(2)}</td>
          <td class="${r.status === 'failed' ? 'fail' : r.failures?.length ? 'fail' : 'ok'}">${esc(r.status)}${r.failures?.length ? ` (${r.failures.length})` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="note">No runs yet.</td></tr>'}
        </tbody></table>
      </div>

      <div class="dash-card half">
        <h2>Spend per run</h2>
        <p class="hint">Token cost of each pipeline run, most recent last.</p>
        <div id="spend-chart"></div>
      </div>
    </div>
  `;

  // Thesis chart: two series, entity-fixed colors, legend + tooltips.
  const thesisEl = view.querySelector('#thesis-chart');
  if (perPaper.length) {
    const series = [
      { name: 'links to existing', color: cssVar('--series-1'), values: perPaper.map((d) => d.linked) },
      { name: 'new to the map', color: cssVar('--series-2'), values: perPaper.map((d) => d.created) }
    ];
    legend(thesisEl, series);
    barChart(thesisEl, {
      categories: perPaper.map((d, i) => i + 1),
      series,
      height: 240,
      tooltipFor: (i) => `<b>${esc(perPaper[i].title)}</b><br>links to existing: <b>${perPaper[i].linked}</b><br>new to the map: <b>${perPaper[i].created}</b>`
    });
  } else {
    thesisEl.innerHTML = '<p class="note">No papers yet — the curve starts with the bootstrap.</p>';
  }

  const spendEl = view.querySelector('#spend-chart');
  const spendRuns = [...(state.pipeline.runs || [])].slice(-14);
  if (spendRuns.length) {
    barChart(spendEl, {
      categories: spendRuns.map((r, i) => i + 1),
      series: [{ name: 'USD', color: cssVar('--series-1'), values: spendRuns.map((r) => r.costUSD || 0), format: (v) => '$' + v.toFixed(2) }],
      height: 200,
      tooltipFor: (i) => `<b>${esc(spendRuns[i].label || spendRuns[i].kind)}</b><br>$${(spendRuns[i].costUSD || 0).toFixed(3)} · ${spendRuns[i].calls || 0} calls`
    });
  } else {
    spendEl.innerHTML = '<p class="note">No runs yet.</p>';
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
const searchInput = document.getElementById('search');
const searchResults = document.getElementById('search-results');

function searchAll(q) {
  q = q.trim().toLowerCase();
  if (q.length < 2) return { papers: [], concepts: [] };
  const papers = Object.values(state.map.papers)
    .filter((p) => p.title.toLowerCase().includes(q) || (p.authors || []).join(' ').toLowerCase().includes(q))
    .slice(0, 6);
  const concepts = Object.values(state.map.concepts)
    .filter((c) => c.name.toLowerCase().includes(q) || (c.aliases || []).some((a) => a.toLowerCase().includes(q)) || (c.hoverLine || '').toLowerCase().includes(q))
    .slice(0, 8);
  return { papers, concepts };
}

function renderSearch() {
  const { papers, concepts } = searchAll(searchInput.value);
  if (!papers.length && !concepts.length) { searchResults.hidden = true; return; }
  let html = '';
  if (papers.length) {
    html += '<div class="search-group">Papers</div>' + papers.map((p) =>
      `<button class="search-hit" data-paper="${esc(p.id)}">${esc(p.title)}<small>${p.year || ''}</small></button>`).join('');
  }
  if (concepts.length) {
    html += '<div class="search-group">Concepts</div>' + concepts.map((c) =>
      `<button class="search-hit" data-concept="${esc(c.id)}">${esc(c.name)}${c.floor ? ' <span class="badge floor">floor</span>' : ''}<small>${esc(c.hoverLine)}</small></button>`).join('');
  }
  searchResults.innerHTML = html;
  searchResults.hidden = false;
  searchResults.querySelectorAll('[data-paper]').forEach((b) => b.addEventListener('click', () => {
    location.hash = `#/paper/${encodeURIComponent(b.dataset.paper)}`;
    searchResults.hidden = true;
    searchInput.value = '';
  }));
  searchResults.querySelectorAll('[data-concept]').forEach((b) => b.addEventListener('click', () => {
    openConcept(b.dataset.concept, true);
    searchResults.hidden = true;
    searchInput.value = '';
  }));
}
searchInput.addEventListener('input', renderSearch);
searchInput.addEventListener('focus', renderSearch);
document.addEventListener('click', (e) => {
  if (!e.target.closest('#search-root')) searchResults.hidden = true;
});
window.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== searchInput && !e.target.closest('input,textarea')) {
    e.preventDefault();
    searchInput.focus();
  }
});

// ---------------------------------------------------------------------------
// Theme toggle
// ---------------------------------------------------------------------------
const themeToggle = document.getElementById('theme-toggle');
const savedTheme = localStorage.getItem('atlas-theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
themeToggle.addEventListener('click', () => {
  const current = document.documentElement.dataset.theme ||
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('atlas-theme', next);
  route(); // charts re-read CSS variables
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
fetchState().then(route).catch(() => {
  view.innerHTML = '<div class="empty">Could not reach the server. Is <code>npm start</code> running?</div>';
});
