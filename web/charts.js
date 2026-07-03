// Small SVG chart helpers for the dashboard. Marks follow the dataviz specs:
// thin bars with 4px rounded data-ends anchored to the baseline, 2px gaps,
// recessive gridlines, a legend for two series, tooltips on every mark, and
// direct value labels only when the chart is sparse enough to stay readable.

const NS = 'http://www.w3.org/2000/svg';

function el(name, attrs = {}, parent = null) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

// Bar with only the top (data end) rounded; the base stays anchored.
function barPath(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  if (h <= 0) return `M ${x} ${y} h ${w}`;
  return [
    `M ${x} ${y + h}`,
    `V ${y + r}`,
    `Q ${x} ${y} ${x + r} ${y}`,
    `H ${x + w - r}`,
    `Q ${x + w} ${y} ${x + w} ${y + r}`,
    `V ${y + h}`,
    'Z'
  ].join(' ');
}

const tooltip = () => document.getElementById('tooltip');

export function bindTooltip(target, html) {
  target.addEventListener('pointerenter', () => {
    const t = tooltip();
    t.innerHTML = html;
    t.hidden = false;
  });
  target.addEventListener('pointermove', (e) => {
    const t = tooltip();
    const pad = 14;
    let x = e.clientX + pad;
    let y = e.clientY + pad;
    const r = t.getBoundingClientRect();
    if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - pad;
    if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - pad;
    t.style.left = x + 'px';
    t.style.top = y + 'px';
  });
  target.addEventListener('pointerleave', () => { tooltip().hidden = true; });
}

function niceMax(v) {
  if (v <= 5) return 5;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * mag) return m * mag;
  return 10 * mag;
}

/**
 * Grouped/single bar chart.
 * opts: { categories: [..], series: [{name, color, values, format?}],
 *         height?, tooltipFor?(catIdx) -> html, labelValues? }
 */
export function barChart(container, opts) {
  const { categories, series } = opts;
  const H = opts.height || 220;
  const W = Math.max(320, container.clientWidth || 640);
  const m = { top: 12, right: 8, bottom: 26, left: 34 };
  const iw = W - m.left - m.right;
  const ih = H - m.top - m.bottom;

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img' });
  const maxVal = niceMax(Math.max(1, ...series.flatMap((s) => s.values)));
  const y = (v) => m.top + ih - (v / maxVal) * ih;

  // recessive horizontal gridlines + tick labels (integer ticks when possible)
  const ticks = Number.isInteger(maxVal) && maxVal <= 6 ? maxVal : maxVal % 4 === 0 || !Number.isInteger(maxVal) ? 4 : 5;
  for (let i = 0; i <= ticks; i++) {
    const v = (maxVal / ticks) * i;
    const yy = y(v);
    el('line', { x1: m.left, x2: W - m.right, y1: yy, y2: yy, class: 'grid-line' }, svg);
    const t = el('text', { x: m.left - 6, y: yy + 3.5, 'text-anchor': 'end', class: 'tick-label' }, svg);
    t.textContent = Number.isInteger(v) ? v : v.toFixed(1);
  }
  el('line', { x1: m.left, x2: W - m.right, y1: y(0), y2: y(0), class: 'axis-line' }, svg);

  const n = categories.length;
  const groupW = iw / Math.max(1, n);
  const gap = 2; // surface gap between adjacent bars
  const barW = Math.min(28, Math.max(4, (groupW - 10) / series.length - gap));
  const showLabels = opts.labelValues !== false && n * series.length <= 16;

  categories.forEach((cat, i) => {
    const cx = m.left + groupW * i + groupW / 2;
    const total = series.length * (barW + gap) - gap;
    // per-category hover target across the full group height
    const hit = el('rect', {
      x: m.left + groupW * i, y: m.top, width: groupW, height: ih, fill: 'transparent'
    }, svg);
    if (opts.tooltipFor) bindTooltip(hit, opts.tooltipFor(i));

    series.forEach((s, si) => {
      const v = s.values[i] || 0;
      const bx = cx - total / 2 + si * (barW + gap);
      const by = y(v);
      const h = y(0) - by;
      const p = el('path', { d: barPath(bx, by, barW, h, 4), fill: s.color, 'pointer-events': 'none' }, svg);
      p.setAttribute('opacity', '0.95');
      if (showLabels && v > 0) {
        const lbl = el('text', { x: bx + barW / 2, y: by - 4, 'text-anchor': 'middle', class: 'bar-label' }, svg);
        lbl.textContent = s.format ? s.format(v) : v;
      }
    });

    // x tick label (thin out when crowded)
    const every = Math.ceil(n / 12);
    if (i % every === 0) {
      const t = el('text', { x: cx, y: H - 8, 'text-anchor': 'middle', class: 'tick-label' }, svg);
      t.textContent = String(cat).length > 10 ? String(cat).slice(0, 9) + '…' : cat;
    }
  });

  container.appendChild(svg);
  return svg;
}

export function legend(container, series) {
  const div = document.createElement('div');
  div.className = 'chart-legend';
  for (const s of series) {
    const item = document.createElement('span');
    const sw = document.createElement('span');
    sw.className = 'swatch';
    sw.style.background = s.color;
    item.appendChild(sw);
    item.appendChild(document.createTextNode(s.name));
    div.appendChild(item);
  }
  container.appendChild(div);
  return div;
}
