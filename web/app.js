// Paper Explorer front end. All derivation happens here from two documents:
// /api/map (the map is the database) and /api/pipeline (run health).
import { renderGraph } from './graph.js';

// Read-only when served as a static site (Netlify): the deployed reader shows
// the finished map but hides every editing affordance, since there is no server
// behind it to persist a change. Localhost keeps the full curation UI; append
// ?ro=1 to preview the read-only view locally (?ro=0 forces it off).
const READONLY = (() => {
  const q = new URLSearchParams(location.search).get('ro');
  if (q !== null) return q !== '0';
  return location.hostname !== 'localhost' && location.hostname !== '127.0.0.1';
})();

const state = { map: null, pipeline: null };
const view = document.getElementById('view');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

async function fetchState() {
  const safe = (url, fallback) => fetch(url).then((r) => (r.ok ? r.json() : fallback)).catch(() => fallback);
  // The map must load. A static deploy serves it as a file, so fall back to
  // /data/map.json when there's no live /api/map. Run-health is optional and
  // unused by the reader; its absence (404) just yields an empty log.
  const [map, pipeline] = await Promise.all([
    safe('/api/map', null).then((m) => m || safe('/data/map.json', null)),
    safe('/api/pipeline', { runs: [] })
  ]);
  if (!map) throw new Error('map unavailable');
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
  // The entry rise plays only when the page actually changes, so in-page
  // re-renders (fold toggles, edits) don't replay it.
  const routeKey = page + '/' + (arg || '');
  if (route.last !== routeKey) view.classList.add('page-enter');
  route.last = routeKey;
  if (page === 'paper' && arg) renderPaper(decodeURIComponent(arg));
  else if (page === 'explorer') renderExplorer();
  else if (page === 'tissue') renderTissue();
  else if (page === 'graph') renderGraphView(arg ? decodeURIComponent(arg) : null);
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

// Where a paper sits in the narrative layers: which themes its concepts fall
// into, grouped under their super-themes, with per-theme concept counts.
// Each L2 group folds; expanding it lists every node inside that super-theme,
// with the ones this paper touches highlighted.
const expandedPaperL2 = new Set();

function paperThemesHtml(p) {
  const memberOf = new Map();
  for (const t of Object.values(state.map.themes || {})) {
    for (const cid of t.memberIds || []) if (!memberOf.has(cid)) memberOf.set(cid, t.id);
  }
  const paperConcepts = new Set(conceptsOfPaper(p));
  const counts = new Map();
  for (const cid of paperConcepts) {
    const tid = memberOf.get(cid);
    if (tid) counts.set(tid, (counts.get(tid) || 0) + 1);
  }
  if (!counts.size) return '';
  const groups = new Map(); // super-theme id ('' = standalone) -> { super, themes }
  for (const [tid, n] of counts) {
    const s = superOfTheme(tid);
    const key = s ? s.id : '';
    if (!groups.has(key)) groups.set(key, { super: s, themes: [] });
    groups.get(key).themes.push({ t: state.map.themes[tid], n });
  }
  const ordered = [...groups.values()]
    .map((g) => ({ ...g, total: g.themes.reduce((s, x) => s + x.n, 0) }))
    .sort((a, b) => b.total - a.total);

  const chips = (g) => g.themes.sort((a, b) => b.n - a.n).map(({ t, n }) =>
    `<button class="pt-chip" data-concept="${esc(t.id)}">${esc(t.name)} <b>${n}</b></button>`).join('');

  return `
    <section class="paper-themes">
      <h2>Where it sits on the map</h2>
      ${ordered.map((g) => {
        if (!g.super) {
          return `
            <div class="pt-group">
              <span class="pt-super plain">stand-alone</span>
              <div class="pt-chips">${chips(g)}</div>
            </div>`;
        }
        const open = expandedPaperL2.has(g.super.id);
        return `
          <div class="pt-group l2 ${open ? 'open' : ''}">
            <button class="pt-toggle" data-l2-toggle="${esc(g.super.id)}" title="${open ? 'Fold' : `Show this paper's ${g.themes.length} theme(s) here`}">${open ? '−' : '+'}</button>
            <button class="pt-super" data-concept="${esc(g.super.id)}">${esc(g.super.name)}<span class="badge theme l2">L2</span><span class="pt-count">${g.themes.length} theme${g.themes.length === 1 ? '' : 's'} · ${g.total} concept${g.total === 1 ? '' : 's'}</span></button>
            ${open ? `<div class="pt-chips wide">${chips(g)}</div>` : ''}
          </div>`;
      }).join('')}
    </section>`;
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
    ${paperThemesHtml(p)}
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
  view.querySelectorAll('[data-l2-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.l2Toggle;
      if (expandedPaperL2.has(sid)) expandedPaperL2.delete(sid);
      else expandedPaperL2.add(sid);
      renderPaper(id);
    });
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
        ${READONLY ? '' : `<span class="edge-tools"><button class="icon-btn" data-edit-edge="${esc(e.id)}" title="Edit explanation">✎</button></span>`}
      </div>
      <p class="edge-why" data-edge-why="${esc(e.id)}">${esc(e.explanation)}</p>
      ${src ? `<span class="edge-src">${esc(src)}</span>` : ''}
    </div>`;
}

// Connective tissue rows: the lateral ties (rivalries, trade-offs, lineages)
// living on a theme or super-theme. Same shape at both levels — only the
// endpoint names and the delete endpoint differ.
const TISSUE_SYMMETRIC = new Set(['contrasts-with', 'in-tension-with', 'complements']);

function tissueSection(container) {
  const nameOf = (id) => state.map.concepts[id]?.name || (state.map.themes || {})[id]?.name || id;
  const exists = (id) => state.map.concepts[id] || (state.map.themes || {})[id];
  const ties = (container.tissue || []).filter((x) => exists(x.from) && exists(x.to));
  if (!ties.length) return '';
  const tieRow = (x) => `
    <div class="edge-row tissue-row">
      <div class="edge-head">
        <button class="edge-target" data-goto="${esc(x.from)}">${esc(nameOf(x.from))}</button>
        <span class="kind-chip tissue">${TISSUE_SYMMETRIC.has(x.kind) ? '⇄' : '→'} ${esc(x.kind)}</span>
        <button class="edge-target" data-goto="${esc(x.to)}">${esc(nameOf(x.to))}</button>
        ${READONLY ? '' : `<span class="edge-tools"><button class="icon-btn" data-del-tissue="${esc(x.id)}" title="Remove this tie">✕</button></span>`}
      </div>
      <p class="edge-why">${esc(x.prose)}</p>
    </div>`;
  // Braids first: each super-tissue group carries its ties; loose ties follow.
  const byId = new Map(ties.map((t) => [t.id, t]));
  const braids = (container.superTissue || [])
    .map((g) => ({ ...g, ties: (g.tieIds || []).map((id) => byId.get(id)).filter(Boolean) }))
    .filter((g) => g.ties.length >= 2);
  const braided = new Set(braids.flatMap((g) => g.ties.map((t) => t.id)));
  const loose = ties.filter((t) => !braided.has(t.id));
  return `<h2>Connective tissue</h2>
    ${braids.map((g) => `
    <div class="tissue-group">
      <div class="tissue-group-head">
        <span class="badge theme">braid</span> <b>${esc(g.name)}</b>
        ${READONLY ? '' : `<span class="edge-tools"><button class="icon-btn" data-del-braid="${esc(g.id)}" title="Remove this braid (its ties stay)">✕</button></span>`}
      </div>
      <p class="edge-why braid-prose">${esc(g.prose)}</p>
      ${g.ties.map(tieRow).join('')}
    </div>`).join('')}
    ${loose.map(tieRow).join('')}`;
}

function wireTissueDeletes(containerId, apiPath) {
  drawer.querySelectorAll('[data-del-tissue]').forEach((b) => b.addEventListener('click', async () => {
    await fetch(`/api/${apiPath}/${encodeURIComponent(containerId)}/tissue/${encodeURIComponent(b.dataset.delTissue)}`, { method: 'DELETE' });
    await refresh();
  }));
  drawer.querySelectorAll('[data-del-braid]').forEach((b) => b.addEventListener('click', async () => {
    await fetch(`/api/${apiPath}/${encodeURIComponent(containerId)}/supertissue/${encodeURIComponent(b.dataset.delBraid)}`, { method: 'DELETE' });
    await refresh();
  }));
}

function crumbLabel(cid) {
  return state.map.concepts[cid]?.name || (state.map.themes || {})[cid]?.name || (state.map.superThemes || {})[cid]?.name || cid;
}

function crumbsHtml() {
  return drawerStack.map((cid, i) => {
    const last = i === drawerStack.length - 1;
    return `${i ? '<span class="crumb-sep">›</span>' : ''}<button class="crumb ${last ? 'here' : ''}" data-crumb="${i}">${esc(crumbLabel(cid))}</button>`;
  }).join('');
}

function wireCrumbs() {
  drawer.querySelector('.close').addEventListener('click', closeDrawer);
  drawer.querySelectorAll('[data-crumb]').forEach((b) => b.addEventListener('click', () => {
    drawerStack = drawerStack.slice(0, Number(b.dataset.crumb) + 1);
    drawerEditing = false;
    renderDrawer();
  }));
  drawer.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => openConcept(b.dataset.goto)));
}

function renderDrawer() {
  const id = drawerStack[drawerStack.length - 1];
  if ((state.map.superThemes || {})[id]) { renderSuperDrawer(id); return; }
  if ((state.map.themes || {})[id]) { renderThemeDrawer(id); return; }
  const c = state.map.concepts[id];
  if (!c) { closeDrawer(); return; }
  drawer.hidden = false;
  scrim.hidden = false;

  const restsOn = state.map.edges.filter((e) => e.from === id);
  const supports = state.map.edges.filter((e) => e.to === id);
  const used = papersUsing(id);

  const crumbs = crumbsHtml();

  const body = c.floor ? `
    <div class="floor-banner"><b>Floor concept.</b> Named so arrows can point at it, never explained or broken down.<br>${esc(c.floorReason || '')}</div>` : `
    <h2>Mechanism</h2>
    <p class="prose">${esc(c.mechanism) || '<span class="note">Not written yet.</span>'}</p>
    <h2>Why it matters</h2>
    <p class="prose">${esc(c.whyItMatters) || '<span class="note">Not written yet.</span>'}</p>`;

  drawer.innerHTML = `
    <button class="close" title="Close" aria-label="Close concept card">✕</button>
    <div class="crumbs">${crumbs}</div>
    <div class="concept-id">${esc(c.id)}${c.origin?.paperId && state.map.papers[c.origin.paperId] ? ` · from “${esc(state.map.papers[c.origin.paperId].title)}”${c.origin.section ? ' · ' + esc(c.origin.section) : ''}` : ''}</div>
    <h1>${esc(c.name)}${c.floor ? '<span class="badge floor">floor</span>' : ''}</h1>
    ${(c.aliases || []).length ? `<p class="aliases">also known as: ${esc(c.aliases.join(' · '))}</p>` : ''}
    <p class="prose">${esc(c.hoverLine)}</p>
    ${c.origin?.reason ? `<p class="note">Why it exists: ${esc(c.origin.reason)}</p>` : ''}
    ${body}
    ${restsOn.length ? `<h2>Rests on</h2>${restsOn.map((e) => edgeRow(e, 'out')).join('')}` : ''}
    ${supports.length ? `<h2>Supports</h2>${supports.map((e) => edgeRow(e, 'in')).join('')}` : ''}
    ${(c.merges || []).length ? `<h2>Merge history</h2>${c.merges.map((m) => `<p class="note">absorbed “${esc(m.absorbedName)}” — ${esc(m.reason)} <span class="edge-src">${fmtDate(m.at)}</span></p>`).join('')}` : ''}
    <h2>Papers using this</h2>
    ${used.length ? `<ul class="papers-using">${used.map((p) => `<li><a href="#/paper/${encodeURIComponent(p.id)}">${esc(p.title)}</a>${(p.introduces || []).includes(id) ? ' <span class="badge new">introduces</span>' : ''}</li>`).join('')}</ul>` : '<p class="note">No papers yet — this surfaced during a breakdown.</p>'}
  `;

  wireCrumbs();
  drawer.querySelectorAll('a[href^="#/paper/"]').forEach((a) => a.addEventListener('click', closeDrawer));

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
// Theme drawer — the folder view: how the members form one story
// ---------------------------------------------------------------------------
const expandedThemes = new Set();
const expandedSuper = new Set();

function superOfTheme(themeId) {
  return Object.values(state.map.superThemes || {}).find((s) => (s.memberThemeIds || []).includes(themeId)) || null;
}

function renderThemeDrawer(id) {
  const t = (state.map.themes || {})[id];
  if (!t) { closeDrawer(); return; }
  drawer.hidden = false;
  scrim.hidden = false;

  const members = (t.memberIds || []).filter((m) => state.map.concepts[m]);
  const paperIds = [...new Set(members.map((m) => state.map.concepts[m].origin?.paperId).filter(Boolean))]
    .filter((pid) => state.map.papers[pid]);
  const expanded = expandedThemes.has(id);

  const section = (title, text) =>
    `<h2>${title}</h2><p class="prose">${esc(text) || '<span class="note">Not written yet.</span>'}</p>`;

  const body = drawerEditing ? `
    <label class="edit-label" for="t-name">Name</label>
    <input id="t-name" class="edit-field" value="${esc(t.name)}" />
    <label class="edit-label" for="t-hover">Hover line</label>
    <input id="t-hover" class="edit-field" value="${esc(t.hoverLine)}" />
    <label class="edit-label" for="t-mech">How the pieces fit together</label>
    <textarea id="t-mech" class="edit-field">${esc(t.mechanism)}</textarea>
    <label class="edit-label" for="t-why">Why this line of work exists</label>
    <textarea id="t-why" class="edit-field">${esc(t.whyItMatters)}</textarea>
    <label class="edit-label" for="t-story">The story</label>
    <textarea id="t-story" class="edit-field">${esc(t.story)}</textarea>
    <div class="btn-row">
      <button class="btn primary" id="save-theme">Save changes</button>
      <button class="btn" id="cancel-edit">Cancel</button>
    </div>` : `
    ${section('How the pieces fit together', t.mechanism)}
    ${section('Why this line of work exists', t.whyItMatters)}
    ${section('The story', t.story)}`;

  drawer.innerHTML = `
    <button class="close" title="Close" aria-label="Close theme card">✕</button>
    <div class="crumbs">${crumbsHtml()}</div>
    <div class="concept-id">${esc(t.id)} · ${members.length} concepts inside</div>
    <h1>${esc(t.name)}<span class="badge theme">theme</span></h1>
    <p class="prose">${esc(t.hoverLine)}</p>
    ${(() => { const s = superOfTheme(id); return s ? `<p class="note">Part of <button class="crumb" data-goto="${esc(s.id)}">${esc(s.name)}</button> <span class="badge theme l2">L2</span></p>` : ''; })()}
    ${t.proposalReason ? `<p class="note">Why these were grouped: ${esc(t.proposalReason)}</p>` : ''}
    ${body}
    <div class="btn-row">
      <button class="btn" id="toggle-expand">${expanded ? 'Fold members on the map' : 'Show members on the map'}</button>
      ${!drawerEditing && !READONLY ? '<button class="btn" id="edit-theme">Edit</button>' : ''}
      ${!drawerEditing && !READONLY ? '<button class="btn danger" id="dissolve-theme">Dissolve</button>' : ''}
    </div>
    ${tissueSection(t)}
    <h2>Inside this theme</h2>
    ${members.map((m) => {
      const c = state.map.concepts[m];
      return `<button class="concept-row" data-goto="${esc(m)}">
        <span class="c-name">${esc(c.name)}</span>
        ${c.floor ? '<span class="badge floor">floor</span>' : ''}
        <span class="c-hover">${esc(c.hoverLine)}</span></button>`;
    }).join('')}
    <h2>Papers behind it</h2>
    ${paperIds.length ? `<ul class="papers-using">${paperIds.map((pid) => {
      const p = state.map.papers[pid];
      return `<li><a href="#/paper/${encodeURIComponent(pid)}">${esc(p.title)}</a>${p.year ? ` (${p.year})` : ''}</li>`;
    }).join('')}</ul>` : '<p class="note">Members surfaced during breakdowns — no direct papers recorded.</p>'}
  `;

  wireCrumbs();
  wireTissueDeletes(id, 'themes');
  drawer.querySelectorAll('a[href^="#/paper/"]').forEach((a) => a.addEventListener('click', closeDrawer));

  drawer.querySelector('#toggle-expand').addEventListener('click', () => {
    if (expandedThemes.has(id)) expandedThemes.delete(id);
    else expandedThemes.add(id);
    if ((location.hash || '').startsWith('#/graph')) route(); // re-render the map behind the drawer
    renderDrawer();
  });

  const editBtn = drawer.querySelector('#edit-theme');
  if (editBtn) editBtn.addEventListener('click', () => { drawerEditing = true; renderDrawer(); });
  const cancelBtn = drawer.querySelector('#cancel-edit');
  if (cancelBtn) cancelBtn.addEventListener('click', () => { drawerEditing = false; renderDrawer(); });
  const saveBtn = drawer.querySelector('#save-theme');
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    await fetch(`/api/themes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: drawer.querySelector('#t-name').value,
        hoverLine: drawer.querySelector('#t-hover').value,
        mechanism: drawer.querySelector('#t-mech').value,
        whyItMatters: drawer.querySelector('#t-why').value,
        story: drawer.querySelector('#t-story').value
      })
    });
    drawerEditing = false;
    await refresh();
  });

  const dissolveBtn = drawer.querySelector('#dissolve-theme');
  if (dissolveBtn) dissolveBtn.addEventListener('click', async () => {
    if (!confirm(`Dissolve "${t.name}"? Its ${members.length} concepts return to the top level (nothing is deleted).`)) return;
    await fetch(`/api/themes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeDrawer();
    await refresh();
  });

  drawer.scrollTop = 0;
}

// ---------------------------------------------------------------------------
// Super-theme drawer — the L2 view: how whole themes come together
// ---------------------------------------------------------------------------
function renderSuperDrawer(id) {
  const s = (state.map.superThemes || {})[id];
  if (!s) { closeDrawer(); return; }
  drawer.hidden = false;
  scrim.hidden = false;

  const members = (s.memberThemeIds || []).filter((tid) => (state.map.themes || {})[tid]);
  const conceptCount = members.reduce((n, tid) => n + (state.map.themes[tid].memberIds || []).length, 0);
  const expanded = expandedSuper.has(id);

  const section = (title, text) =>
    `<h2>${title}</h2><p class="prose">${esc(text) || '<span class="note">Not written yet.</span>'}</p>`;

  const body = drawerEditing ? `
    <label class="edit-label" for="s-name">Name</label>
    <input id="s-name" class="edit-field" value="${esc(s.name)}" />
    <label class="edit-label" for="s-hover">Hover line</label>
    <input id="s-hover" class="edit-field" value="${esc(s.hoverLine)}" />
    <label class="edit-label" for="s-mech">How the themes come together</label>
    <textarea id="s-mech" class="edit-field">${esc(s.mechanism)}</textarea>
    <label class="edit-label" for="s-why">Why this arc exists</label>
    <textarea id="s-why" class="edit-field">${esc(s.whyItMatters)}</textarea>
    <label class="edit-label" for="s-story">The story</label>
    <textarea id="s-story" class="edit-field">${esc(s.story)}</textarea>
    <div class="btn-row">
      <button class="btn primary" id="save-super">Save changes</button>
      <button class="btn" id="cancel-edit">Cancel</button>
    </div>` : `
    ${section('How the themes come together', s.mechanism)}
    ${section('Why this arc exists', s.whyItMatters)}
    ${section('The story', s.story)}`;

  drawer.innerHTML = `
    <button class="close" title="Close" aria-label="Close super-theme card">✕</button>
    <div class="crumbs">${crumbsHtml()}</div>
    <div class="concept-id">${esc(s.id)} · ${members.length} themes · ${conceptCount} concepts inside</div>
    <h1>${esc(s.name)}<span class="badge theme l2">L2</span></h1>
    <p class="prose">${esc(s.hoverLine)}</p>
    ${s.proposalReason ? `<p class="note">Why these were bundled: ${esc(s.proposalReason)}</p>` : ''}
    ${body}
    <div class="btn-row">
      <button class="btn" id="toggle-expand">${expanded ? 'Fold themes on the map' : 'Show themes on the map'}</button>
      ${!drawerEditing && !READONLY ? '<button class="btn" id="edit-super">Edit</button>' : ''}
      ${!drawerEditing && !READONLY ? '<button class="btn danger" id="dissolve-super">Dissolve</button>' : ''}
    </div>
    ${tissueSection(s)}
    <h2>Themes inside</h2>
    ${members.map((tid) => {
      const t = state.map.themes[tid];
      return `<button class="concept-row" data-goto="${esc(tid)}">
        <span class="c-name">${esc(t.name)}</span>
        <span class="badge theme">theme</span>
        <span class="c-hover">${esc(t.hoverLine)}</span></button>`;
    }).join('')}
  `;

  wireCrumbs();
  wireTissueDeletes(id, 'superthemes');

  drawer.querySelector('#toggle-expand').addEventListener('click', () => {
    if (expandedSuper.has(id)) expandedSuper.delete(id);
    else expandedSuper.add(id);
    if ((location.hash || '').startsWith('#/graph')) route();
    renderDrawer();
  });

  const editBtn = drawer.querySelector('#edit-super');
  if (editBtn) editBtn.addEventListener('click', () => { drawerEditing = true; renderDrawer(); });
  const cancelBtn = drawer.querySelector('#cancel-edit');
  if (cancelBtn) cancelBtn.addEventListener('click', () => { drawerEditing = false; renderDrawer(); });
  const saveBtn = drawer.querySelector('#save-super');
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    await fetch(`/api/superthemes/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: drawer.querySelector('#s-name').value,
        hoverLine: drawer.querySelector('#s-hover').value,
        mechanism: drawer.querySelector('#s-mech').value,
        whyItMatters: drawer.querySelector('#s-why').value,
        story: drawer.querySelector('#s-story').value
      })
    });
    drawerEditing = false;
    await refresh();
  });

  const dissolveBtn = drawer.querySelector('#dissolve-super');
  if (dissolveBtn) dissolveBtn.addEventListener('click', async () => {
    if (!confirm(`Dissolve "${s.name}"? Its ${members.length} themes return to the top level (nothing is deleted).`)) return;
    await fetch(`/api/superthemes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeDrawer();
    await refresh();
  });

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
  const themeCount = Object.keys(state.map.themes || {}).length;
  const superCount = Object.keys(state.map.superThemes || {}).length;
  const themeNote = themeCount
    ? ` Dashed nodes are ${superCount ? 'super-themes and ' : ''}themes — folders over ${themeCount === 1 ? 'a story' : 'stories'}; open one to unfold it.`
    : '';
  hud.innerHTML = p
    ? `<p class="eyebrow">Ancestry</p><h1>${esc(p.title)}</h1><p class="note">Everything this paper rests on, down to the floor. Bigger = more reused.${themeNote} <a href="#/graph">whole map →</a></p>`
    : `<p class="eyebrow">The map</p><h1>Every concept, one map</h1><p class="note">Floor at the bottom; drag to pan, scroll to zoom, click a node to open it.${themeNote}</p>`;
  wrap.appendChild(hud);
  renderGraph(canvas, state.map, { paperId, expandedThemes, expandedSuper, onNodeClick: (id) => openConcept(id, true) });
}

// ---------------------------------------------------------------------------
// Explorer — the shelf view: every super-theme folded shut; unfold by interest.
// Fold state is its own set so it never fights the graph's expand/fold state.
// ---------------------------------------------------------------------------
const explorerOpen = new Set();

function renderExplorer() {
  const supers = Object.values(state.map.superThemes || {});
  const themes = state.map.themes || {};
  const inSuper = new Set(supers.flatMap((s) => s.memberThemeIds || []));
  const standalone = Object.values(themes).filter((t) => !inSuper.has(t.id));
  const conceptCountOf = (s) => (s.memberThemeIds || []).reduce((n, tid) => n + (themes[tid]?.memberIds || []).length, 0);

  const conceptRow = (cid) => {
    const c = state.map.concepts[cid];
    if (!c) return '';
    return `<button class="concept-row" data-concept="${esc(cid)}">
      <span class="c-name">${esc(c.name)}</span>
      ${c.floor ? '<span class="badge floor">floor</span>' : ''}
      <span class="c-hover">${esc(c.hoverLine)}</span></button>`;
  };

  const themeBlock = (t) => {
    const open = explorerOpen.has(t.id);
    const members = (t.memberIds || []).filter((m) => state.map.concepts[m]);
    return `
      <div class="xp-item xp-theme ${open ? 'open' : ''}">
        <button class="xp-head" data-xp-toggle="${esc(t.id)}" aria-expanded="${open}">
          <span class="xp-caret">${open ? '▾' : '▸'}</span>
          <span class="xp-name">${esc(t.name)}<span class="badge theme">theme</span></span>
          <span class="xp-count">${members.length} concept${members.length === 1 ? '' : 's'}</span>
          <span class="xp-hover">${esc(t.hoverLine)}</span>
        </button>
        ${open ? `
        <div class="xp-body">
          <button class="xp-card-link" data-concept="${esc(t.id)}">Open the theme card →</button>
          ${members.map(conceptRow).join('')}
        </div>` : ''}
      </div>`;
  };

  const superBlock = (s) => {
    const open = explorerOpen.has(s.id);
    const members = (s.memberThemeIds || []).filter((tid) => themes[tid]);
    const nConcepts = conceptCountOf(s);
    return `
      <div class="xp-item xp-super ${open ? 'open' : ''}">
        <button class="xp-head" data-xp-toggle="${esc(s.id)}" aria-expanded="${open}">
          <span class="xp-caret">${open ? '▾' : '▸'}</span>
          <span class="xp-name">${esc(s.name)}<span class="badge theme l2">L2</span></span>
          <span class="xp-count">${members.length} theme${members.length === 1 ? '' : 's'} · ${nConcepts} concepts</span>
          <span class="xp-hover">${esc(s.hoverLine)}</span>
        </button>
        ${open ? `
        <div class="xp-body">
          <button class="xp-card-link" data-concept="${esc(s.id)}">Open the super-theme card →</button>
          ${members.map((tid) => themeBlock(themes[tid])).join('')}
        </div>` : ''}
      </div>`;
  };

  const ordered = [...supers].sort((a, b) => conceptCountOf(b) - conceptCountOf(a));
  const themeCount = Object.keys(themes).length;

  view.innerHTML = `
    <p class="eyebrow">Sheet · Explorer</p>
    <h1>The explorer</h1>
    <p class="sub">${supers.length ? `${supers.length} super-themes over ${themeCount} themes, all folded shut. Unfold what interests you; anything opens as a card.` : 'No super-themes yet.'}</p>
    ${ordered.map(superBlock).join('') || '<div class="empty">The narrative layer is empty — build it with <code>node pipeline/synthesize.js l2</code>.</div>'}
    ${standalone.length ? `<h2>Stand-alone themes</h2>${standalone.map(themeBlock).join('')}` : ''}
  `;

  view.querySelectorAll('[data-xp-toggle]').forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.xpToggle;
    if (explorerOpen.has(id)) explorerOpen.delete(id);
    else explorerOpen.add(id);
    renderExplorer();
  }));
  view.querySelectorAll('[data-concept]').forEach((b) => b.addEventListener('click', () => openConcept(b.dataset.concept, true)));
}

// ---------------------------------------------------------------------------
// Tissue — every lateral tie on the map, in one place. Concept↔concept ties
// live on themes; theme↔theme ties live on super-themes; braids group ties.
// The kind filter is its own state so it survives re-renders (and deletes).
// ---------------------------------------------------------------------------
let tissueKind = 'all';

function renderTissue() {
  const nameOf = (id) => state.map.concepts[id]?.name || (state.map.themes || {})[id]?.name || id;
  const exists = (id) => state.map.concepts[id] || (state.map.themes || {})[id];

  // Every container that carries tissue, super-themes (theme ties) before
  // themes (concept ties); within a level, the richest crossings first.
  const containers = [];
  for (const s of Object.values(state.map.superThemes || {})) {
    const ties = (s.tissue || []).filter((x) => exists(x.from) && exists(x.to));
    if (ties.length) containers.push({ c: s, ties, level: 'super', api: 'superthemes' });
  }
  for (const t of Object.values(state.map.themes || {})) {
    const ties = (t.tissue || []).filter((x) => exists(x.from) && exists(x.to));
    if (ties.length) containers.push({ c: t, ties, level: 'theme', api: 'themes' });
  }
  containers.sort((a, b) => (a.level === b.level ? b.ties.length - a.ties.length : a.level === 'super' ? -1 : 1));

  const allTies = containers.flatMap((g) => g.ties);
  if (!allTies.length) {
    view.innerHTML = `
      <p class="eyebrow">Sheet · Tissue</p>
      <h1>Connective tissue</h1>
      <div class="empty">No tissue yet — mine it with <code>node pipeline/synthesize.js tissue</code>.</div>`;
    return;
  }

  const kindCounts = new Map();
  for (const x of allTies) kindCounts.set(x.kind, (kindCounts.get(x.kind) || 0) + 1);
  const conceptTies = containers.filter((g) => g.level === 'theme').reduce((n, g) => n + g.ties.length, 0);
  const themeTies = allTies.length - conceptTies;
  const braidCount = containers.reduce((n, g) => {
    const live = new Set(g.ties.map((t) => t.id));
    return n + (g.c.superTissue || []).filter((b) => (b.tieIds || []).filter((id) => live.has(id)).length >= 2).length;
  }, 0);

  const chip = (key, label, n) =>
    `<button class="tissue-chip ${tissueKind === key ? 'active' : ''}" data-kind="${esc(key)}">${esc(label)}<span class="n">${n}</span></button>`;
  const filters = [chip('all', 'All', allTies.length)]
    .concat([...kindCounts.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => chip(k, k, n)))
    .join('');

  const tieRow = (x, api, containerId) => `
    <div class="edge-row tissue-row">
      <div class="edge-head">
        <button class="edge-target" data-concept="${esc(x.from)}">${esc(nameOf(x.from))}</button>
        <span class="kind-chip tissue">${TISSUE_SYMMETRIC.has(x.kind) ? '⇄' : '→'} ${esc(x.kind)}</span>
        <button class="edge-target" data-concept="${esc(x.to)}">${esc(nameOf(x.to))}</button>
        ${READONLY ? '' : `<span class="edge-tools"><button class="icon-btn" data-del-tie="${esc(x.id)}" data-api="${esc(api)}" data-container="${esc(containerId)}" title="Remove this tie">✕</button></span>`}
      </div>
      <p class="edge-why">${esc(x.prose)}</p>
    </div>`;

  const section = (g) => {
    const shown = tissueKind === 'all' ? g.ties : g.ties.filter((x) => x.kind === tissueKind);
    if (!shown.length) return '';
    const badge = g.level === 'super' ? '<span class="badge theme l2">L2</span>' : '<span class="badge theme">theme</span>';
    let inner;
    if (tissueKind === 'all') {
      // Braids first — each carries its member ties; loose ties follow.
      const byId = new Map(g.ties.map((t) => [t.id, t]));
      const braids = (g.c.superTissue || [])
        .map((b) => ({ ...b, ties: (b.tieIds || []).map((id) => byId.get(id)).filter(Boolean) }))
        .filter((b) => b.ties.length >= 2);
      const braided = new Set(braids.flatMap((b) => b.ties.map((t) => t.id)));
      const loose = g.ties.filter((t) => !braided.has(t.id));
      inner = braids.map((b) => `
        <div class="tissue-group">
          <div class="tissue-group-head"><span class="badge theme">braid</span> <b>${esc(b.name)}</b></div>
          <p class="edge-why braid-prose">${esc(b.prose)}</p>
          ${b.ties.map((x) => tieRow(x, g.api, g.c.id)).join('')}
        </div>`).join('') + loose.map((x) => tieRow(x, g.api, g.c.id)).join('');
    } else {
      inner = shown.map((x) => tieRow(x, g.api, g.c.id)).join('');
    }
    return `
      <section class="tissue-container">
        <button class="tsc-head" data-concept="${esc(g.c.id)}">
          <span class="tsc-name">${esc(g.c.name)}</span>${badge}
          <span class="tsc-count">${shown.length} tie${shown.length === 1 ? '' : 's'}${g.level === 'super' ? ' · between themes' : ''}</span>
        </button>
        ${inner}
      </section>`;
  };

  view.innerHTML = `
    <p class="eyebrow">Sheet · Tissue</p>
    <h1>Connective tissue</h1>
    <p class="sub">${allTies.length} lateral ties the dependency graph can’t carry — ${conceptTies} between concepts, ${themeTies} between themes${braidCount ? `, braided into ${braidCount} group${braidCount === 1 ? '' : 's'}` : ''}. The rivalries, trade-offs and lineages that run sideways across the map.</p>
    <div class="tissue-filters">${filters}</div>
    ${containers.map(section).join('')}`;

  view.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => {
    tissueKind = b.dataset.kind;
    renderTissue();
  }));
  view.querySelectorAll('[data-concept]').forEach((b) => b.addEventListener('click', () => openConcept(b.dataset.concept, true)));
  view.querySelectorAll('[data-del-tie]').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm('Remove this tie? A braid that falls below two ties unravels; nothing else is touched.')) return;
    await fetch(`/api/${b.dataset.api}/${encodeURIComponent(b.dataset.container)}/tissue/${encodeURIComponent(b.dataset.delTie)}`, { method: 'DELETE' });
    await refresh();
  }));
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
const searchInput = document.getElementById('search');
const searchResults = document.getElementById('search-results');

function searchAll(q) {
  q = q.trim().toLowerCase();
  if (q.length < 2) return { papers: [], supers: [], themes: [], concepts: [] };
  const papers = Object.values(state.map.papers)
    .filter((p) => p.title.toLowerCase().includes(q) || (p.authors || []).join(' ').toLowerCase().includes(q))
    .slice(0, 6);
  const supers = Object.values(state.map.superThemes || {})
    .filter((s) => s.name.toLowerCase().includes(q) || (s.hoverLine || '').toLowerCase().includes(q))
    .slice(0, 3);
  const themes = Object.values(state.map.themes || {})
    .filter((t) => t.name.toLowerCase().includes(q) || (t.hoverLine || '').toLowerCase().includes(q))
    .slice(0, 4);
  const concepts = Object.values(state.map.concepts)
    .filter((c) => c.name.toLowerCase().includes(q) || (c.aliases || []).some((a) => a.toLowerCase().includes(q)) || (c.hoverLine || '').toLowerCase().includes(q))
    .slice(0, 8);
  return { papers, supers, themes, concepts };
}

function renderSearch() {
  const { papers, supers, themes, concepts } = searchAll(searchInput.value);
  if (!papers.length && !supers.length && !themes.length && !concepts.length) { searchResults.hidden = true; return; }
  let html = '';
  if (papers.length) {
    html += '<div class="search-group">Papers</div>' + papers.map((p) =>
      `<button class="search-hit" data-paper="${esc(p.id)}">${esc(p.title)}<small>${p.year || ''}</small></button>`).join('');
  }
  if (supers.length) {
    html += '<div class="search-group">Super-themes</div>' + supers.map((s) =>
      `<button class="search-hit" data-concept="${esc(s.id)}">${esc(s.name)} <span class="badge theme l2">L2</span><small>${esc(s.hoverLine)}</small></button>`).join('');
  }
  if (themes.length) {
    html += '<div class="search-group">Themes</div>' + themes.map((t) =>
      `<button class="search-hit" data-concept="${esc(t.id)}">${esc(t.name)} <span class="badge theme">theme</span><small>${esc(t.hoverLine)}</small></button>`).join('');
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
// Boot
// ---------------------------------------------------------------------------
fetchState().then(route).catch(() => {
  view.innerHTML = '<div class="empty">Could not reach the server. Is <code>npm start</code> running?</div>';
});
