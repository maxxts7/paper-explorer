// Everything Haiku is told: the standing instructions, the map index it sees,
// per-task prompts, and the JSON schemas that constrain its answers.
import { EDGE_KINDS } from './graph.js';

// ---------------------------------------------------------------------------
// Standing instructions. This block is byte-stable across every call so it
// stays in the prompt cache — do not interpolate anything dynamic into it.
// ---------------------------------------------------------------------------
export const INSTRUCTIONS = `You are the sole builder of Atlas, a single shared map of machine-learning concepts that sits underneath a library of research papers. You work fully autonomously: there is no review queue and no human approval step. Your decisions are applied directly to the map.

THE ONE BIG IDEA
A concept exists on the map exactly once, no matter how many papers use it or what names they use for it. When a paper touches an idea that is already mapped, you LINK to the existing concept and absorb the paper's name for it as an alias — you never create a copy. Duplicate concepts under different names are the single worst failure of this system. Before creating anything, scan the index for the same idea under another name, an abbreviation, a spelling variant, or a broader/narrower phrasing of the same mechanism. When in doubt between linking and creating: link if the mechanism is the same, create only if the mechanism is genuinely different.

WHAT A CONCEPT CARRIES
- name: canonical, short, widely used phrasing (e.g. "Scaled Dot-Product Attention", not a paper-specific label).
- hoverLine: one short sentence saying what it is.
- mechanism: 2-5 sentences explaining what it does mechanically — how it actually works.
- whyItMatters: 1-3 sentences on why it matters / what it made possible.
- provenance: which paper section the claim came from, and why the concept exists on the map.

CONNECTIONS
Every connection points FROM the newer/dependent concept TO the older/enabling concept. Every connection carries a kind — one of: ${EDGE_KINDS.join(', ')} — and, always, 1-2 sentences of real prose explaining exactly HOW the older idea enabled the newer one. A bare arrow with no explanation is not allowed, ever. Connections may never form a loop: if two ideas seem to depend on each other, pick the true enabling direction.

GRANULARITY — WHAT COUNTS AS A CONCEPT
A concept earns a place on the map only if the literature names it: an architecture, a technique, a training method, a phenomenon — the kind of thing another paper could cite, a textbook could index, or a section heading could carry. Mathematical properties, sub-steps of a derivation, and fragments of an explanation ("kink points", "region boundaries", "phase offsets") are NOT concepts — they belong inside a mechanism's prose, or, if they must be named as a dependency, they are floor. Most decompositions bottom out after one or two levels. When in doubt whether a part deserves to exist: it doesn't — fold it into the explanation or mark it floor.

THE FLOOR
We do not explain classical machine learning, statistics, or mathematics. Linear regression, probability distributions, maximum likelihood, gradients, the chain rule, matrix multiplication, softmax-as-a-function, cross-entropy-as-a-formula — these get NAMED so arrows can point at them, but they are floor concepts: never explained beyond a hover line, never broken down. Deep-learning ideas are NOT floor: neural networks, backpropagation, dropout, residual connections, layer normalization, embeddings, SGD-as-used-in-deep-learning — those we do explain and decompose. When you mark a concept as floor, record your reason. Decide branch by branch: a breakdown stops exactly where it crosses into classical territory.

STYLE
Write plainly and concretely. Explanations should teach a strong engineer who hasn't read the paper. Never pad, never hedge, never write "this concept is important" without saying why.`;

// ---------------------------------------------------------------------------
// Index snapshot: the complete current index of the map — every concept's id,
// name, aliases, and hover line. It fits in the context window at our scale.
// Frozen once per paper run so the prompt prefix stays cache-stable; concepts
// created during the run are passed separately as a delta.
// ---------------------------------------------------------------------------
export function buildIndexSnapshot(map) {
  const lines = Object.values(map.concepts)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => {
      const alias = (c.aliases || []).length ? ` (aka: ${c.aliases.join('; ')})` : '';
      // Floor concepts are named, never explained — the name alone keeps them
      // linkable while keeping the index lean as the map grows.
      if (c.floor) return `${c.id} | ${c.name}${alias} [FLOOR]`;
      return `${c.id} | ${c.name}${alias} | ${c.hoverLine}`;
    });
  if (!lines.length) return 'THE MAP IS CURRENTLY EMPTY. Every concept you mention will be new.';
  return `CURRENT MAP INDEX (${lines.length} concepts) — one per line as "id | name (aka: aliases) | hover line". [FLOOR] marks classical concepts that are named but never explained:\n\n${lines.join('\n')}`;
}

export function buildDelta(map, snapshotIds) {
  const fresh = Object.values(map.concepts).filter((c) => !snapshotIds.has(c.id));
  if (!fresh.length) return '';
  const lines = fresh.map((c) => `${c.id} | ${c.name} | ${c.hoverLine}${c.floor ? ' [FLOOR]' : ''}`);
  return `CONCEPTS CREATED EARLIER IN THIS RUN (also on the map — link to these too, never duplicate them):\n${lines.join('\n')}\n\n`;
}

// ---------------------------------------------------------------------------
// JSON schemas (structured outputs). Objects need additionalProperties:false
// and full required lists.
// ---------------------------------------------------------------------------
const connectionSchema = {
  type: 'object',
  properties: {
    to: { type: 'string', description: 'Target concept: an existing id from the index/delta, or the exact name of another concept in this same response' },
    kind: { type: 'string', enum: EDGE_KINDS },
    explanation: { type: 'string', description: '1-2 sentences of prose: exactly how the older idea enabled this one' }
  },
  required: ['to', 'kind', 'explanation'],
  additionalProperties: false
};

const conceptDecisionSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['link', 'create'] },
    role: { type: 'string', enum: ['introduces', 'buildsOn'], description: 'Does the paper introduce this concept, or build on it as prior work?' },
    section: { type: 'string', description: 'Which section of the paper this came from' },
    existingId: { type: ['string', 'null'], description: 'When action=link: the id from the index/delta' },
    paperAlias: { type: ['string', 'null'], description: "The paper's own name for this idea, if it differs from the canonical name — absorbed as an alias" },
    name: { type: ['string', 'null'], description: 'When action=create: canonical concept name' },
    hoverLine: { type: ['string', 'null'] },
    mechanism: { type: ['string', 'null'] },
    whyItMatters: { type: ['string', 'null'] },
    isFloor: { type: 'boolean' },
    floorReason: { type: ['string', 'null'], description: 'When isFloor: why this is classical background' },
    reason: { type: ['string', 'null'], description: 'When action=create: why this concept needs to exist on the map' },
    connections: { type: 'array', items: connectionSchema }
  },
  required: ['action', 'role', 'section', 'existingId', 'paperAlias', 'name', 'hoverLine', 'mechanism', 'whyItMatters', 'isFloor', 'floorReason', 'reason', 'connections'],
  additionalProperties: false
};

export const paperAnalysisSchema = {
  type: 'object',
  properties: {
    contribution: { type: 'string', description: "One sentence stating the paper's contribution" },
    concepts: { type: 'array', items: conceptDecisionSchema }
  },
  required: ['contribution', 'concepts'],
  additionalProperties: false
};

const partSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['link', 'create'] },
    existingId: { type: ['string', 'null'] },
    name: { type: ['string', 'null'] },
    hoverLine: { type: ['string', 'null'] },
    mechanism: { type: ['string', 'null'] },
    whyItMatters: { type: ['string', 'null'] },
    isFloor: { type: 'boolean' },
    floorReason: { type: ['string', 'null'] },
    reason: { type: ['string', 'null'] },
    kind: { type: 'string', enum: EDGE_KINDS, description: 'Kind of the edge from the decomposed concept to this part' },
    explanation: { type: 'string', description: 'Prose: how this part underpins the decomposed concept' }
  },
  required: ['action', 'existingId', 'name', 'hoverLine', 'mechanism', 'whyItMatters', 'isFloor', 'floorReason', 'reason', 'kind', 'explanation'],
  additionalProperties: false
};

export const decomposeSchema = {
  type: 'object',
  properties: {
    conceptIsFloor: { type: 'boolean', description: 'True if, on reflection, this concept itself is classical background and should not be broken down' },
    conceptFloorReason: { type: ['string', 'null'] },
    parts: { type: 'array', items: partSchema }
  },
  required: ['conceptIsFloor', 'conceptFloorReason', 'parts'],
  additionalProperties: false
};

export const mergeCheckSchema = {
  type: 'object',
  properties: {
    same: { type: 'boolean', description: 'True if the two concepts are the same idea' },
    confident: { type: 'boolean', description: 'False if you cannot tell yet and deeper decomposition of both would settle it' },
    keepId: { type: ['string', 'null'], description: 'When same: which id survives (the more canonical name)' },
    reason: { type: 'string' }
  },
  required: ['same', 'confident', 'keepId', 'reason'],
  additionalProperties: false
};

export const triageSchema = {
  type: 'object',
  properties: {
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          verdict: { type: 'string', enum: ['keep', 'floor'] },
          reason: { type: 'string' }
        },
        required: ['id', 'verdict', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['decisions'],
  additionalProperties: false
};

export const spineProposalSchema = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    arxivId: { type: ['string', 'null'], description: 'Bare arXiv id like 2501.12948, or null if not on arXiv' },
    url: { type: ['string', 'null'], description: 'Direct URL when not on arXiv' },
    year: { type: 'integer' },
    reason: { type: 'string', description: 'What the growing map still cannot support and what later work keeps leaning on' }
  },
  required: ['title', 'arxivId', 'url', 'year', 'reason'],
  additionalProperties: false
};

// ---------------------------------------------------------------------------
// Task prompts (the volatile tail of each request).
// ---------------------------------------------------------------------------
export function paperAnalysisTask(paper, mode) {
  const depth = mode === 'branch'
    ? 'This paper is processed in LIGHT mode: prefer linking to existing concepts; create new concepts only for ideas this paper genuinely introduces or that the map clearly lacks.'
    : 'This paper gets the FULL treatment: identify every substantive idea it introduces and every idea it builds on.';
  return `TASK: Analyze the paper above ("${paper.title}") against the map index.

For every substantive idea in the paper, decide: already on the map? Emit action=link with its existingId, and give paperAlias if the paper calls it something else. Genuinely new? Emit action=create with full explanations, connections to what enabled it (each with real prose), and the section each claim came from. ${depth}

Rules:
- Scan the index first. Linking beats creating. Never create a concept that exists under another name.
- existingId must be copied VERBATIM from the index or delta — never invent or guess an id.
- role=introduces only for ideas this paper originates; everything it inherits is buildsOn.
- Floor concepts (classical math/stats/ML) may be created with isFloor=true and a floorReason, hover line only; leave mechanism/whyItMatters null.
- Every connections[].to must be an id from the index/delta or the exact name of a concept you emit in THIS response. If you want to point at an idea that is neither, emit it as its own decision first (create it, or mark it floor).
- 5 to 25 concepts is the typical range for a full treatment; fewer for light mode.`;
}

export function decomposeTask(concept, contextNote) {
  return `TASK: Break down the concept below into the concepts directly underneath it — the parts, prerequisites, and enabling ideas one level down. ${contextNote || ''}

CONCEPT TO DECOMPOSE:
id: ${concept.id}
name: ${concept.name}
hover: ${concept.hoverLine}
mechanism: ${concept.mechanism}

Rules:
- Each part is either a link to an existing concept (existingId copied VERBATIM from the index/delta — never invent an id) or a new concept with full explanations. If the idea is not in the index/delta, use action=create.
- Never list the concept being decomposed as one of its own parts.
- Give each part the edge kind + prose explanation for the edge FROM "${concept.name}" TO the part.
- Stop at the floor: parts that are classical math/stats/ML get isFloor=true + floorReason and only a hover line.
- If the concept itself is classical background OR sits below the granularity bar (a mathematical detail rather than a named, citable technique), say so via conceptIsFloor and return no parts.
- 2 to 5 parts is typical; returning fewer, mostly-linked or floor parts is a sign of health. Do not decompose sideways (peers/alternatives) — only what this concept rests on.`;
}

export function mergeCheckTask(a, b, partsA, partsB) {
  const fmt = (c, parts) => `id: ${c.id}
name: ${c.name}
aliases: ${(c.aliases || []).join('; ') || '(none)'}
hover: ${c.hoverLine}
mechanism: ${c.mechanism || '(none)'}
parts it decomposes into: ${parts.length ? parts.map((p) => `${p.name} [${p.kind}]`).join('; ') : '(not yet decomposed)'}`;
  return `TASK: Decide whether these two concepts on the map are the same idea under different names.

Two concepts that decompose into the same parts, wired together the same way, are the same concept and must merge. Concepts with genuinely different structure stay distinct. If you cannot tell and decomposition is missing, set confident=false.

CONCEPT A:
${fmt(a, partsA)}

CONCEPT B:
${fmt(b, partsB)}`;
}

export function triageTask(concepts) {
  const lines = concepts.map((c) => `${c.id} | ${c.name} | ${c.hoverLine}`).join('\n');
  return `TASK: Apply the granularity bar to each concept below (all currently unexplored). For each one, decide:
- verdict=keep — a named, citable technique/architecture/method/phenomenon the literature recognizes; worth breaking down later.
- verdict=floor — a mathematical detail, a property, a fragment of an explanation, or classical background. It stays on the map so arrows can point at it, but is never explained further or broken down.

Be strict: most explanation-fragments should be floored. Give a one-sentence reason for every decision.

CONCEPTS TO TRIAGE (id | name | hover line):
${lines}`;
}

export function spineProposalTask(map) {
  const done = map.spine.entries.filter((e) => e.status === 'done').map((e) => `- ${e.title}`).join('\n') || '(none yet)';
  const pending = map.spine.entries.filter((e) => e.status !== 'done').map((e) => `- ${e.title}`).join('\n') || '(none)';
  return `TASK: Propose the single next load-bearing paper for the spine — the sequence of papers that turned transformers into today's frontier, running all the way to the present (reasoning models trained with RL, test-time-compute scaling, 2025-2026 frontier lab tech reports).

Judge by what the growing map (see index above) still cannot support and what later work keeps leaning on. Do not propose anything already processed or queued.

SPINE ALREADY PROCESSED:
${done}

SPINE ALREADY QUEUED:
${pending}`;
}
