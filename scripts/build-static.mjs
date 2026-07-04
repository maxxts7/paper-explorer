// Assemble the static, read-only reader for Netlify: the web/ frontend plus the
// finished map as a plain JSON file, and a rewrite so the unchanged front-end's
// fetch('/api/map') resolves to it. No server, no Anthropic key, no writes — the
// pipeline (ingestion, synthesis, lazy breakdown) stays local and never ships.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(root, 'web'), dist, { recursive: true });

// The map, served as a static asset under /data.
fs.mkdirSync(path.join(dist, 'data'), { recursive: true });
fs.copyFileSync(path.join(root, 'data', 'map.json'), path.join(dist, 'data', 'map.json'));

// Rewrite (200, not a 30x) so the front-end keeps calling /api/map unchanged.
// Everything else is a single hash-routed index.html, so no SPA fallback needed.
fs.writeFileSync(path.join(dist, '_redirects'), '/api/map  /data/map.json  200\n');

const mb = fs.statSync(path.join(dist, 'data', 'map.json')).size / 1e6;
console.log(`built dist/  —  map ${mb.toFixed(1)} MB, redirect /api/map → /data/map.json`);
