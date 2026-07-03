// The map is a single JSON document: concepts, connections, papers, provenance.
// This module owns loading/saving it (and the pipeline-health file) atomically.
import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from './env.js';

export const dataDir = path.join(projectRoot, 'data');
export const papersDir = path.join(dataDir, 'papers');
const mapFile = path.join(dataDir, 'map.json');
const pipelineFile = path.join(dataDir, 'pipeline.json');

export function emptyMap() {
  return {
    version: 1,
    // id -> concept. A concept exists exactly once; papers link to it, never copy it.
    concepts: {},
    // Directed edges: from = the newer/dependent concept, to = the enabling/older one.
    // Every edge carries kind + prose explanation + source. Cycles are forbidden.
    edges: [],
    // id -> paper metadata + which concepts it introduces / builds on.
    papers: {},
    // Open-ended ordered spine: processed entries stay, proposals append at the top.
    spine: { entries: [] }
  };
}

export function emptyPipeline() {
  return { version: 1, runs: [] };
}

function ensureDirs() {
  fs.mkdirSync(papersDir, { recursive: true });
}

function readJson(file, fallback) {
  ensureDirs();
  if (!fs.existsSync(file)) return fallback();
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, value) {
  ensureDirs();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function loadMap() {
  return readJson(mapFile, emptyMap);
}

export function saveMap(map) {
  writeJsonAtomic(mapFile, map);
}

export function loadPipeline() {
  return readJson(pipelineFile, emptyPipeline);
}

export function savePipeline(pipeline) {
  writeJsonAtomic(pipelineFile, pipeline);
}

export function paperTextPath(paperId) {
  ensureDirs();
  // Paper ids can contain characters unfit for filenames.
  return path.join(papersDir, paperId.replace(/[^a-zA-Z0-9._-]/g, '_') + '.txt');
}

export function readCachedPaperText(paperId) {
  const p = paperTextPath(paperId);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
}

export function writeCachedPaperText(paperId, text) {
  fs.writeFileSync(paperTextPath(paperId), text);
}
