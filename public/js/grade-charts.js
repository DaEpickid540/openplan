// grade-charts.js — the two charts in a class's detail view: the grade over
// time, and every graded item's score. Plain SVG, drawn at the container's
// real pixel width so text never scales with it, and redrawn when that width
// changes.
//
// Both are one series against one reference line (the A cutoff), so neither
// has a legend — the heading names the series, and the line is labelled
// where it sits. Colour comes from the app's theme tokens, which is what
// keeps the charts legible anywhere on the brightness slider. Every point
// has a hover readout; the Graded list under the charts is the table view.

import { esc } from './ui.js';

const H = 190;
const PAD = { top: 14, right: 14, bottom: 26, left: 38 };

/** Draws a chart into `host` and keeps it fitted to the host's width.
 *
 *  points: [{ value, label, detail }] in x order, evenly spaced. `label` is
 *  the x-axis text (only the first and last are drawn), `detail` the tooltip.
 *  kind: 'line' (a 2px line with a crosshair) or 'dots' (≥8px markers).
 *  target: the A cutoff, drawn as a dashed reference line. */
export function drawChart(host, { points, kind, target, targetLabel, ariaLabel }) {
  if (!host) return;
  const paint = () => paintChart(host, { points, kind, target, targetLabel, ariaLabel });
  paint();
  host._chartObserver?.disconnect();
  let lastWidth = host.clientWidth;
  const ro = new ResizeObserver(() => {
    if (Math.abs(host.clientWidth - lastWidth) < 2) return;
    lastWidth = host.clientWidth;
    paint();
  });
  ro.observe(host);
  host._chartObserver = ro;
}

function niceDomain(values, target) {
  const lo = Math.min(...values, target ?? Infinity);
  const hi = Math.max(...values, target ?? -Infinity, 100);
  // Floor to the 10 below, with a little room, so the A line is never on the
  // bottom edge; never below 0.
  const min = Math.max(0, Math.floor((lo - 3) / 10) * 10);
  const max = Math.ceil(hi / 5) * 5;
  return [min, max === min ? min + 10 : max];
}

function ticks(min, max) {
  const span = max - min;
  const step = span > 60 ? 20 : span > 30 ? 10 : 5;
  const out = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(v);
  return out;
}

function paintChart(host, { points, kind, target, targetLabel, ariaLabel }) {
  const W = Math.max(260, host.clientWidth || 600);
  if (!points.length) {
    host.innerHTML = '<p class="small-text muted-text">Nothing graded yet.</p>';
    return;
  }

  const [ymin, ymax] = niceDomain(points.map(p => p.value), target);
  const iw = W - PAD.left - PAD.right;
  const ih = H - PAD.top - PAD.bottom;
  const x = (i) => PAD.left + (points.length === 1 ? iw / 2 : (i * iw) / (points.length - 1));
  const y = (v) => PAD.top + ih - ((v - ymin) / (ymax - ymin)) * ih;

  const grid = ticks(ymin, ymax).map(v => `
    <line class="gc-grid" x1="${PAD.left}" x2="${W - PAD.right}" y1="${y(v)}" y2="${y(v)}" />
    <text class="gc-axis" x="${PAD.left - 6}" y="${y(v)}" text-anchor="end" dominant-baseline="middle">${v}</text>`).join('');

  const ref = target == null ? '' : `
    <line class="gc-ref" x1="${PAD.left}" x2="${W - PAD.right}" y1="${y(target)}" y2="${y(target)}" />
    <text class="gc-ref-label" x="${W - PAD.right}" y="${y(target) - 5}" text-anchor="end">${esc(targetLabel || '')}</text>`;

  const first = points[0].label, last = points[points.length - 1].label;
  const xlabels = `
    ${first ? `<text class="gc-axis" x="${PAD.left}" y="${H - 6}" text-anchor="start">${esc(first)}</text>` : ''}
    ${last && points.length > 1 ? `<text class="gc-axis" x="${W - PAD.right}" y="${H - 6}" text-anchor="end">${esc(last)}</text>` : ''}`;

  let marks;
  if (kind === 'line') {
    const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
    // The last point is marked and labelled: it is the number the line is for.
    const li = points.length - 1;
    marks = `
      <path class="gc-line" d="${d}" />
      <circle class="gc-end" cx="${x(li)}" cy="${y(points[li].value)}" r="4" />
      <text class="gc-end-label" x="${x(li) - 8}" y="${y(points[li].value) - 9}" text-anchor="end">${points[li].value.toFixed(1)}%</text>`;
  } else {
    marks = points.map((p, i) => `<circle class="gc-dot" cx="${x(i)}" cy="${y(p.value)}" r="4.5" />`).join('');
  }

  host.innerHTML = `
    <div class="gc-wrap">
      <svg class="gc-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(ariaLabel || '')}">
        ${grid}${ref}${xlabels}${marks}
        <line class="gc-cross" x1="0" x2="0" y1="${PAD.top}" y2="${PAD.top + ih}" visibility="hidden" />
        <circle class="gc-focus" r="6" visibility="hidden" />
        <rect class="gc-hit" x="${PAD.left - 10}" y="0" width="${iw + 20}" height="${H}" />
      </svg>
      <div class="gc-tip" hidden></div>
    </div>`;

  // Hover: the nearest point by x, so the target is the whole column rather
  // than a 9px dot.
  const svg = host.querySelector('svg');
  const tip = host.querySelector('.gc-tip');
  const cross = svg.querySelector('.gc-cross');
  const focus = svg.querySelector('.gc-focus');
  const hit = svg.querySelector('.gc-hit');

  const show = (clientX) => {
    const box = svg.getBoundingClientRect();
    const px = clientX - box.left;
    let i = points.length === 1 ? 0 : Math.round(((px - PAD.left) / iw) * (points.length - 1));
    i = Math.max(0, Math.min(points.length - 1, i));
    const p = points[i];
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
    cross.setAttribute('visibility', kind === 'line' ? 'visible' : 'hidden');
    focus.setAttribute('cx', x(i)); focus.setAttribute('cy', y(p.value));
    focus.setAttribute('visibility', 'visible');
    tip.innerHTML = p.detail;
    tip.hidden = false;
    // Keep the readout inside the chart: flip to the left of the point past
    // the midline.
    const left = x(i) > W / 2 ? x(i) - tip.offsetWidth - 12 : x(i) + 12;
    tip.style.left = `${Math.max(0, left)}px`;
    tip.style.top = `${Math.max(0, Math.min(H - tip.offsetHeight, y(p.value) - tip.offsetHeight / 2))}px`;
  };
  const hide = () => {
    tip.hidden = true;
    cross.setAttribute('visibility', 'hidden');
    focus.setAttribute('visibility', 'hidden');
  };
  hit.addEventListener('pointermove', (e) => show(e.clientX));
  hit.addEventListener('pointerdown', (e) => show(e.clientX));
  hit.addEventListener('pointerleave', hide);
}
