// Atlas Reader server: serves the reader UI and a small JSON API over the map.
// The heavy lifting lives in lib/ and pipeline/ so these handlers stay thin —
// each one could become a Netlify function later without rework. The Anthropic
// key stays server-side, only ever read from environment config.
import express from 'express';
import path from 'node:path';
import { loadEnv, projectRoot } from '../lib/env.js';
import { loadMap, saveMap, loadPipeline } from '../lib/store.js';
import { addAlias } from '../lib/graph.js';
import { buildIndexSnapshot } from '../lib/prompts.js';
import { startRun, finishRun, recordFailure } from '../lib/haiku.js';
import { decomposeOne } from '../pipeline/process.js';

loadEnv();

const app = express();
app.use(express.json());

// --- read --------------------------------------------------------------------

app.get('/api/map', (req, res) => res.json(loadMap()));
app.get('/api/pipeline', (req, res) => res.json(loadPipeline()));

// --- human corrections (the reader can edit anything they come across) --------

const EDITABLE = ['name', 'hoverLine', 'mechanism', 'whyItMatters', 'floor', 'floorReason'];

app.patch('/api/concepts/:id', (req, res) => {
  const map = loadMap();
  const concept = map.concepts[req.params.id];
  if (!concept) return res.status(404).json({ error: 'no such concept' });
  for (const key of EDITABLE) {
    if (key in req.body) concept[key] = req.body[key];
  }
  if (Array.isArray(req.body.addAliases)) {
    for (const a of req.body.addAliases) addAlias(map, concept.id, a);
  }
  concept.editedAt = new Date().toISOString();
  saveMap(map);
  res.json(concept);
});

app.patch('/api/edges/:id', (req, res) => {
  const map = loadMap();
  const edge = map.edges.find((e) => e.id === req.params.id);
  if (!edge) return res.status(404).json({ error: 'no such edge' });
  if (typeof req.body.explanation === 'string' && req.body.explanation.trim()) {
    edge.explanation = req.body.explanation.trim();
  }
  if (typeof req.body.kind === 'string') edge.kind = req.body.kind;
  edge.editedAt = new Date().toISOString();
  saveMap(map);
  res.json(edge);
});

app.delete('/api/edges/:id', (req, res) => {
  const map = loadMap();
  const idx = map.edges.findIndex((e) => e.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'no such edge' });
  const [removed] = map.edges.splice(idx, 1);
  saveMap(map);
  res.json({ removed });
});

// --- lazy breakdown: a reader drilling into a shallow concept goes deeper -----

app.post('/api/concepts/:id/breakdown', async (req, res) => {
  const map = loadMap();
  const concept = map.concepts[req.params.id];
  if (!concept) return res.status(404).json({ error: 'no such concept' });
  if (concept.floor) return res.status(400).json({ error: 'floor concepts are never broken down: ' + concept.floorReason });
  if (concept.decomposed) return res.json({ map, newConcepts: [] });

  const run = startRun('lazy-breakdown', concept.name);
  try {
    const snapshot = buildIndexSnapshot(map);
    const snapshotIds = new Set(Object.keys(map.concepts));
    const newIds = await decomposeOne(map, concept.id, {
      run, snapshot, snapshotIds, paperText: null,
      contextNote: 'A reader drilled into this concept; break it down one level.'
    });
    saveMap(map);
    finishRun(run);
    res.json({ map: loadMap(), newConcepts: newIds });
  } catch (err) {
    recordFailure(run, err.message);
    finishRun(run, 'failed');
    res.status(502).json({ error: err.message });
  }
});

// --- static frontend -----------------------------------------------------------

app.use(express.static(path.join(projectRoot, 'web')));

const PORT = process.env.PORT || 5252;
app.listen(PORT, () => {
  console.log(`Atlas Reader → http://localhost:${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.log('note: no ANTHROPIC_API_KEY set — reading works, but lazy breakdown and ingestion need it (.env)');
  }
});
