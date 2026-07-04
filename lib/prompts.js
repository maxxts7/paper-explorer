// Everything Haiku is told: the standing instructions, the map index it sees,
// per-task prompts, and the JSON schemas that constrain its answers.
import { EDGE_KINDS, TISSUE_KINDS, themeMembership } from './graph.js';

// ---------------------------------------------------------------------------
// Standing instructions. This block is byte-stable across every call so it
// stays in the prompt cache — do not interpolate anything dynamic into it.
// ---------------------------------------------------------------------------
export const INSTRUCTIONS = `You are the sole builder of Paper Explorer's map — a single shared map of machine-learning concepts that sits underneath a library of research papers. You work fully autonomously: there is no review queue and no human approval step. Your decisions are applied directly to the map.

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
  const memberOf = themeMembership(map);
  const aliasStr = (c) => ((c.aliases || []).length ? ` (aka: ${c.aliases.join('; ')})` : '');
  const lines = [];

  // Themes first: each theme line carries the story; its members are listed
  // name-only underneath (like floor slimming — linkable, but the hover-line
  // bulk is gone). This is what keeps the index inside the recall budget.
  const themes = Object.values(map.themes || {}).sort((a, b) => a.id.localeCompare(b.id));
  for (const t of themes) {
    lines.push(`${t.id} | ${t.name} [THEME] | ${t.hoverLine}`);
    for (const mid of t.memberIds || []) {
      const c = map.concepts[mid];
      if (c) lines.push(`  ${c.id} | ${c.name}${aliasStr(c)}${c.floor ? ' [FLOOR]' : ''}`);
    }
  }

  let conceptCount = 0;
  for (const c of Object.values(map.concepts).sort((a, b) => a.id.localeCompare(b.id))) {
    conceptCount++;
    if (memberOf.has(c.id)) continue; // already listed under its theme
    // Floor concepts are named, never explained — the name alone keeps them
    // linkable while keeping the index lean as the map grows.
    if (c.floor) lines.push(`${c.id} | ${c.name}${aliasStr(c)} [FLOOR]`);
    else lines.push(`${c.id} | ${c.name}${aliasStr(c)} | ${c.hoverLine}`);
  }

  if (!lines.length) return 'THE MAP IS CURRENTLY EMPTY. Every concept you mention will be new.';
  const themeNote = themes.length
    ? ` Lines marked [THEME] are narrative groupings, not concepts: the indented lines under a theme are its member concepts (name-only, still ordinary link targets). NEVER use a theme id as existingId or as a connection endpoint — always point at member concepts.`
    : '';
  return `CURRENT MAP INDEX (${conceptCount} concepts${themes.length ? `, ${themes.length} themes` : ''}) — one per line as "id | name (aka: aliases) | hover line". [FLOOR] marks classical concepts that are named but never explained.${themeNote}\n\n${lines.join('\n')}`;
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

// ---------------------------------------------------------------------------
// The theme layer: standing instructions, schemas, and tasks for the
// Fable-proposes -> Opus-writes -> Fable-reviews -> Opus-revises loop.
// Byte-stable block — do not interpolate anything dynamic into it.
// ---------------------------------------------------------------------------
export const SYNTH_INSTRUCTIONS = `You are building the THEME LAYER of Paper Explorer's map — a single shared map of machine-learning concepts underneath a library of research papers. The concept layer already exists: ~2,000+ concepts extracted by decomposing papers. It has gone too wide — nearly half the concepts are narrow fragments (observations, trade-offs, sub-steps) sitting side by side with nothing above them. A theme is the missing middle layer: it groups the fragments of one story and carries the narrative a flat map cannot.

WHAT A THEME IS
A theme is a folder over member concepts, plus four pieces of prose:
- name: what a survey paper would call this line of work — short, canonical.
- hoverLine: one sentence saying what this theme covers.
- mechanism: 3-8 sentences explaining how the member concepts WORK TOGETHER to form something — the technical composition, what feeds what, where the pieces meet.
- whyItMatters: 1-3 sentences on the motivation — what problem made people build this line of work, what it made possible.
- story: 2-6 sentences of history and lineage — how this line developed across papers and years, what came first, what fixed what, where it stands now.

WHAT MAKES A GOOD THEME
- 3 to 30 members. Below 3 it is not a grouping; above 30 it is a category, not a story.
- Members are the NARROW concepts: fragments, observations, trade-offs, sub-mechanisms that only make sense as part of one line of work.
- A theme tells ONE story. "Distillation versus RL in small models" is a theme; "training techniques" is not.
- Famous standalone concepts (the transformer, attention, GPT-3-scale language modeling) are NOT members — they are landmarks the map navigates by, and they stay at the top level.
- Heavily-shared infrastructure (softmax, matrix multiplication, autoregressive decoding — anything dozens of arrows point at) is NEVER a member: it belongs to every story, so it belongs to none.
- Floor concepts (classical math/stats background) may ride along as background members when a single story leans on them; anything several stories share stays top-level.
- A concept belongs to AT MOST ONE theme.

ID DISCIPLINE
Every member id must be copied VERBATIM from the index you are shown. Never invent, guess, or "correct" an id. An id you cannot find in the index does not exist.

STYLE
Write plainly and concretely, for a strong engineer who has not read the papers. The mechanism explains how the pieces compose; the story names real developments in order; never pad, never write "this is important" without saying why.`;

export const proposeThemesSchema = {
  type: 'object',
  properties: {
    themes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'What a survey would call this line of work' },
          memberIds: { type: 'array', items: { type: 'string' }, description: 'Concept ids copied VERBATIM from the index' },
          reason: { type: 'string', description: 'One sentence: why these concepts form one story' }
        },
        required: ['name', 'memberIds', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['themes'],
  additionalProperties: false
};

export const synthesizeThemeSchema = {
  type: 'object',
  properties: {
    accept: { type: 'boolean', description: 'False if this grouping is not actually one story — the theme is then dropped' },
    rejectReason: { type: ['string', 'null'], description: 'When accept=false: why the grouping fails' },
    rejectedMemberIds: { type: 'array', items: { type: 'string' }, description: 'Members that do not belong to this story (they stay on the map, just not in this theme)' },
    name: { type: ['string', 'null'] },
    hoverLine: { type: ['string', 'null'] },
    mechanism: { type: ['string', 'null'] },
    whyItMatters: { type: ['string', 'null'] },
    story: { type: ['string', 'null'] }
  },
  required: ['accept', 'rejectReason', 'rejectedMemberIds', 'name', 'hoverLine', 'mechanism', 'whyItMatters', 'story'],
  additionalProperties: false
};

export const reviewThemesSchema = {
  type: 'object',
  properties: {
    directives: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['revise', 'merge', 'drop', 'create'] },
          themeId: { type: ['string', 'null'], description: 'revise/drop: the target; merge: the surviving theme' },
          absorbThemeIds: { type: 'array', items: { type: 'string' }, description: 'merge: themes folded into themeId' },
          addMemberIds: { type: 'array', items: { type: 'string' }, description: 'revise: concept ids to pull into the theme (verbatim from the index)' },
          removeMemberIds: { type: 'array', items: { type: 'string' }, description: 'revise: member ids to release back to the top level' },
          name: { type: ['string', 'null'], description: 'create: the new theme name' },
          memberIds: { type: 'array', items: { type: 'string' }, description: 'create: member ids (verbatim from the index)' },
          notes: { type: 'string', description: 'Guidance for the writer applying this directive: what is wrong, what the prose must capture' }
        },
        required: ['action', 'themeId', 'absorbThemeIds', 'addMemberIds', 'removeMemberIds', 'name', 'memberIds', 'notes'],
        additionalProperties: false
      }
    }
  },
  required: ['directives'],
  additionalProperties: false
};

export function proposeThemesTask(targetCount) {
  return `TASK: Read the whole map index above and propose up to ${targetCount} themes over it.

You are looking for the stories the flat index is hiding: clusters of narrow fragments that are really facets of one line of work — a trade-off studied across papers, a technique and its variants and failure modes, a phenomenon and the fragments explaining it. The un-themed fragments (concepts with long compound names, observations, trade-offs) are your raw material; concepts already listed under a [THEME] are taken.

Rules:
- Copy every member id VERBATIM from the index. One theme per concept. 3-30 members each.
- Never include landmark concepts or shared infrastructure; a [FLOOR] concept may join only a theme whose story actually leans on it.
- Prefer many tight single-story themes over few sprawling ones.
- reason: one sentence on why these members are one story — the writer who fleshes out the theme will start from it.`;
}

export function synthesizeThemeTask({ name, reason, memberCards, neighborLines, paperLines, notes }) {
  return `TASK: Write the theme "${name}" from its proposed members below — or reject it if it is not one story.

WHY THESE WERE GROUPED: ${reason}
${notes ? `\nREVIEWER NOTES (address these directly):\n${notes}\n` : ''}
PROPOSED MEMBERS (id | name | what we know about it):
${memberCards}

WHAT THE MEMBERS CONNECT TO OUTSIDE THE THEME (context above and below — do not add these as members):
${neighborLines || '(nothing recorded)'}

PAPERS THESE MEMBERS CAME FROM (raw material for the story):
${paperLines || '(unknown)'}

Rules:
- First judge the grouping: if the members are genuinely facets of one story, accept and write; if not, set accept=false and say why.
- Evict members that do not belong via rejectedMemberIds — a theme with 8 right members beats one with 12 loose ones. If eviction would leave fewer than 3, reject the theme instead.
- The mechanism must explain how the members COMPOSE — what feeds what — not summarize each in turn.
- The story must be a real lineage: what came first, what fixed what, in what order. Use the papers listed.
- Plain concrete prose for an engineer who has not read the papers.`;
}

export function reviewThemesTask(themeBlock, unthemedNote) {
  return `TASK: Review the theme layer as a whole, now that the themes below have been written onto the map (the index above shows how they sit in it). Emit directives ONLY for what should change — no directive means a theme stands as written.

Look for:
- Two themes telling the same story -> merge (survivor keeps the better name; notes say what the combined prose must cover).
- A member sitting in the wrong theme, or an obvious member left un-themed -> revise with add/removeMemberIds.
- A theme that is really two stories, or no story at all -> drop (optionally create the replacements).
- A strong cluster of still-unthemed fragments the first pass missed -> create.
- Prose that misses the point of its members -> revise with notes saying what the mechanism/story must actually capture.

Rules:
- Every id VERBATIM from the index or the theme list below. One theme per concept still holds.
- Be conservative: directives cost a rewrite each. A theme that is merely imperfect stands.

THE THEMES AS WRITTEN (id | name | members, then the prose):
${themeBlock}

${unthemedNote}`;
}

// ---------------------------------------------------------------------------
// Adoption: filing the concepts still outside every theme. The mechanical
// edge-vote pass in the pipeline goes first; Fable only sees what it left.
// ---------------------------------------------------------------------------
export const adoptFreeSchema = {
  type: 'object',
  properties: {
    assignments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          conceptId: { type: 'string', description: 'Un-themed concept id, copied VERBATIM from the list' },
          themeId: { type: ['string', 'null'], description: 'The existing theme id it belongs inside (verbatim from the index), or null if it must stay top-level' }
        },
        required: ['conceptId', 'themeId'],
        additionalProperties: false
      }
    }
  },
  required: ['assignments'],
  additionalProperties: false
};

export function adoptFreeTask(freeLines) {
  return `TASK: The theme layer already exists — your job is to file the leftovers. Below are the concepts still sitting OUTSIDE every theme. For EACH of them, either assign it to the one existing theme whose story it belongs to, or rule that it stays top-level.

Set themeId to:
- an existing theme id (copied VERBATIM from the index above) when the concept would appear in that theme's survey section — this includes [FLOOR] background concepts that only that one story leans on;
- null when it must stay top-level: a famous landmark (the Transformer, Self-Attention, …), shared infrastructure many stories lean on, or a concept no current theme honestly covers.

Rules:
- Emit exactly one assignment for every concept listed below, in order. Copy both ids VERBATIM.
- Do not force a fit: null beats a wrong theme.

UN-THEMED CONCEPTS (id | name | hover):
${freeLines}`;
}

// ---------------------------------------------------------------------------
// The L2 layer: super-themes bundling whole themes, same propose -> write
// shape as themes one level down.
// ---------------------------------------------------------------------------
export const proposeSuperThemesSchema = {
  type: 'object',
  properties: {
    superThemes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'What a textbook part-title would call this arc' },
          memberThemeIds: { type: 'array', items: { type: 'string' }, description: 'Theme ids copied VERBATIM from the list' },
          reason: { type: 'string', description: 'One sentence: how these themes come together into one arc' }
        },
        required: ['name', 'memberThemeIds', 'reason'],
        additionalProperties: false
      }
    }
  },
  required: ['superThemes'],
  additionalProperties: false
};

export function proposeSuperThemesTask(targetCount, themeBlock) {
  return `TASK: The map's themes are listed below. Bundle them into up to ${targetCount} SUPER-THEMES — the L2 layer: the big arcs of the field, one level above individual themes. A super-theme is what a textbook would make a Part, with its member themes as the chapters.

A good super-theme:
- bundles 3-15 themes that are chapters of ONE larger arc (a problem and the successive lines of work it forced, a capability and what it cost, a phenomenon and its exploitation);
- explains something no single theme can: how the lines of work feed and provoke each other;
- is NOT a topic bin ("evaluation stuff") — it is an arc with a direction.

Rules:
- Copy every theme id VERBATIM from the list. A theme joins at most one super-theme.
- Most themes should end up bundled, but a theme that genuinely stands alone stays out — do not force it.
- reason: one sentence on how the members form one arc; the writer starts from it.

THE THEMES (id | name | concepts inside | hover line):
${themeBlock}`;
}

export const synthesizeSuperThemeSchema = {
  type: 'object',
  properties: {
    accept: { type: 'boolean', description: 'False if these themes are not really one arc — the super-theme is then dropped' },
    rejectReason: { type: ['string', 'null'], description: 'When accept=false: why the bundle fails' },
    rejectedThemeIds: { type: 'array', items: { type: 'string' }, description: 'Member themes that do not belong to this arc (they stay on the map, just unbundled)' },
    name: { type: ['string', 'null'] },
    hoverLine: { type: ['string', 'null'] },
    mechanism: { type: ['string', 'null'], description: 'How the member themes feed and provoke each other — the shape of the arc' },
    whyItMatters: { type: ['string', 'null'] },
    story: { type: ['string', 'null'], description: 'The arc in time: which line of work came first, what it forced next' }
  },
  required: ['accept', 'rejectReason', 'rejectedThemeIds', 'name', 'hoverLine', 'mechanism', 'whyItMatters', 'story'],
  additionalProperties: false
};

export function synthesizeSuperThemeTask({ name, reason, themeCards, crossLines }) {
  return `TASK: Write the super-theme "${name}" — the L2 entry explaining how the member themes below come together into one arc — or reject it if they do not.

WHY THESE WERE BUNDLED: ${reason}

MEMBER THEMES (id | name | what each one is):
${themeCards}

WHERE THE MEMBER THEMES TOUCH (concept-level connections between them):
${crossLines || '(none recorded — argue the arc from the themes themselves)'}

Rules:
- First judge the bundle: if it is one arc, accept and write; if it is a topic bin, set accept=false and say why.
- Evict themes that do not belong via rejectedThemeIds; if fewer than 2 would remain, reject instead.
- The mechanism must explain how the LINES OF WORK feed each other — which theme produces the problem the next one solves — not summarize each theme in turn.
- The story is the arc in time across the themes, naming real developments in order.
- Plain concrete prose for an engineer who has not read the papers.`;
}

// ---------------------------------------------------------------------------
// Connective tissue: the lateral relations the dependency DAG cannot carry —
// rivalries, trade-offs, complements, lineages — found by Fable inside each
// theme (between member concepts) and inside each super-theme (between member
// themes), then written as prose by Opus. Same discipline as everywhere else:
// models propose ids, code validates them, pairs the DAG already wires die
// before they cost a writing call.
// ---------------------------------------------------------------------------
const TISSUE_KIND_GUIDE = `Tie kinds (read "from <kind> to"):
- contrasts-with: two rival approaches to the same problem.
- in-tension-with: a trade-off — strengthening one weakens the other.
- complements: the two cover each other's gaps; together they do what neither does alone.
- evolves-into: from grew into / was superseded by to.
- explains: from is the mechanism or evidence behind to.
- enables: from supplies something to needs, in a way no dependency edge records.`;

const proposedTie = (what) => ({
  type: 'object',
  properties: {
    from: { type: 'string', description: `${what} id, copied VERBATIM` },
    to: { type: 'string', description: `${what} id, copied VERBATIM` },
    kind: { type: 'string', enum: TISSUE_KINDS },
    hint: { type: 'string', description: 'One sentence for the writer: what this tie actually is' }
  },
  required: ['from', 'to', 'kind', 'hint'],
  additionalProperties: false
});

export const proposeTissueSchema = {
  type: 'object',
  properties: {
    themeTies: {
      type: 'array',
      description: 'Ties between whole member THEMES of this super-theme',
      items: proposedTie('Theme')
    },
    conceptTies: {
      type: 'array',
      description: 'Per member theme: ties between that theme\'s member concepts',
      items: {
        type: 'object',
        properties: {
          themeId: { type: 'string', description: 'The member theme id, copied VERBATIM' },
          ties: { type: 'array', items: proposedTie('Concept') }
        },
        required: ['themeId', 'ties'],
        additionalProperties: false
      }
    }
  },
  required: ['themeTies', 'conceptTies'],
  additionalProperties: false
};

const writtenTie = {
  type: 'object',
  properties: {
    from: { type: 'string', description: 'Copied from the proposed tie (flip with to if the direction reads better)' },
    to: { type: 'string' },
    kind: { type: 'string', enum: TISSUE_KINDS, description: 'Correct the kind if the proposal mislabeled the relation' },
    keep: { type: 'boolean', description: 'False to drop a proposed tie that does not hold up — prose then null' },
    prose: { type: ['string', 'null'], description: '2-4 sentences: the relation, concretely — what each side does, where exactly they meet or clash, and what a reader should take from seeing them side by side' }
  },
  required: ['from', 'to', 'kind', 'keep', 'prose'],
  additionalProperties: false
};

export const writeTissueSchema = {
  type: 'object',
  properties: {
    themeTies: { type: 'array', items: writtenTie },
    conceptTies: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          themeId: { type: 'string' },
          ties: { type: 'array', items: writtenTie }
        },
        required: ['themeId', 'ties'],
        additionalProperties: false
      }
    }
  },
  required: ['themeTies', 'conceptTies'],
  additionalProperties: false
};

export function proposeTissueTask(superBlock) {
  return `TASK: Find the CONNECTIVE TISSUE of the super-theme below, at both levels:

1. themeTies — ties between its member THEMES: how one line of work feeds, provokes, rivals, or constrains another. This is the glue that binds the arc together; without it the super-theme is just a list of chapters. Propose the 3-8 ties that make the arc legible.
2. conceptTies — for EACH member theme, ties between that theme's member concepts: the relations the dependency graph cannot carry, the glue a reader needs to see the members as one story instead of a list. Propose the 2-8 ties per theme that carry the most story — the rivalry the theme revolves around, the trade-off it keeps hitting, the succession of fixes, the evidence behind its central claim.

${TISSUE_KIND_GUIDE}
(For themeTies, from/to are THEME ids and the tie relates two whole lines of work; for conceptTies, from/to are CONCEPT ids inside the one theme named by themeId.)

Rules:
- Copy every id VERBATIM from the block below. Theme ties join two member themes of this super-theme; concept ties join two members of the SAME theme.
- Never propose a concept pair listed under "already wired" (in either direction) — the map already explains those; tissue is for what the arrows cannot say.
- Use the recorded cross-theme crossings as evidence for theme ties, but the tie itself is between the themes' stories, not between two concepts.
- A theme with no ties worth writing gets an empty ties list — do not invent glue.
- hint: one concrete sentence the writer starts from.

${superBlock}`;
}

export function writeTissueTask({ name, hoverLine, mechanism, story, themeCards, conceptCards, wiredLines, crossLines, themeTieLines, conceptTieLines }) {
  return `TASK: Write the connective tissue of the super-theme "${name}" — prose for every proposed tie below. Theme ties explain how two member THEMES (whole lines of work) relate inside this arc; concept ties explain how two concepts relate inside their theme.

${TISSUE_KIND_GUIDE}

THE SUPER-THEME:
${name} — ${hoverLine}
mechanism: ${mechanism}
story: ${story}

THE MEMBER THEMES (id | name | what each line of work is):
${themeCards}

WHERE THE THEMES TOUCH AT THE CONCEPT LEVEL (evidence for the theme ties):
${crossLines || '(none recorded — argue from the themes themselves)'}

THE CONCEPTS INVOLVED IN CONCEPT TIES (id | name | what we know), GROUPED BY THEME:
${conceptCards}

HOW THE THEMES ARE ALREADY WIRED INTERNALLY (dependency edges — your prose must not restate these):
${wiredLines || '(no internal dependency edges)'}

PROPOSED THEME TIES (from -> kind -> to — hint):
${themeTieLines || '(none)'}

PROPOSED CONCEPT TIES, GROUPED BY THEME (from -> kind -> to — hint):
${conceptTieLines || '(none)'}

Rules:
- Return one entry per proposed tie, under the same themeId grouping for concept ties. keep=false for any tie that does not hold up under the actual mechanisms — a dropped tie beats invented glue.
- Copy from/to ids from the proposal; flip them (and fix the kind) only if the relation genuinely reads the other way.
- The prose must be concrete about WHERE the two meet or clash — name the shared quantity, the common problem, the artifact one hands the other — never "these are closely related".
- 2-4 plain sentences per tie, for an engineer who has not read the papers.`;
}

// ---------------------------------------------------------------------------
// Super-tissue: one level above the ties. A super-tissue names 2+ ties of one
// container (theme or super-theme) that work together — a braid — and carries
// prose explaining how, together, they FORM the container: how the rivalry,
// the trade-off, and the lineage compose into the story the container tells.
// Fable identifies the braids over the written ties; Opus writes them.
// ---------------------------------------------------------------------------
const proposedGroup = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'What this braid is — short, concrete ("the calibration loop", "the rivalry and its referee")' },
    tieIds: { type: 'array', items: { type: 'string' }, description: 'Tie ids copied VERBATIM, 2 or more, all from the same container' },
    hint: { type: 'string', description: 'One sentence for the writer: how these ties work together' }
  },
  required: ['name', 'tieIds', 'hint'],
  additionalProperties: false
};

export const proposeSuperTissueSchema = {
  type: 'object',
  properties: {
    superGroups: {
      type: 'array',
      description: 'Braids over the SUPER-THEME\'s own theme-level ties',
      items: proposedGroup
    },
    themeGroups: {
      type: 'array',
      description: 'Per member theme: braids over that theme\'s concept-level ties',
      items: {
        type: 'object',
        properties: {
          themeId: { type: 'string', description: 'The member theme id, copied VERBATIM' },
          groups: { type: 'array', items: proposedGroup }
        },
        required: ['themeId', 'groups'],
        additionalProperties: false
      }
    }
  },
  required: ['superGroups', 'themeGroups'],
  additionalProperties: false
};

export const writeSuperTissueSchema = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          groupId: { type: 'string', description: 'Copied VERBATIM from the proposed group' },
          name: { type: 'string', description: 'The braid\'s name — keep or sharpen the proposed one' },
          keep: { type: 'boolean', description: 'False to drop a braid that does not hold up — prose then null' },
          prose: { type: ['string', 'null'], description: '3-6 sentences: how these ties work together to form the container — what the braid builds that no single tie does' }
        },
        required: ['groupId', 'name', 'keep', 'prose'],
        additionalProperties: false
      }
    }
  },
  required: ['groups'],
  additionalProperties: false
};

export function proposeSuperTissueTask(superBlock) {
  return `TASK: The connective tissue below has been written: each tie relates two members of a container (theme ties inside the super-theme, concept ties inside each member theme). Now find the SUPER-TISSUE: for each container, group its ties into braids — sets of 2+ ties that work TOGETHER to form the container's story.

A braid is not a topic bin. It is a working mechanism made of ties: the rivalry two ties set up and a third resolves; the trade-off one tie states and two others navigate; the lineage several evolves-into ties trace end to end. Ask of every group: what do these ties build together that no one of them says alone? That answer is the braid.

Rules:
- superGroups: braids over the super-theme's own theme-level ties. themeGroups: for each member theme, braids over ITS concept-level ties. Never mix ties from different containers in one braid.
- Copy every tie id VERBATIM. A tie joins at most one braid. 2+ ties per braid.
- 1-4 braids per container is typical; a container whose ties genuinely stand apart gets none — do not invent structure.
- A braid may span all of a container's ties when they truly form one mechanism.
- hint: one concrete sentence the writer starts from.

${superBlock}`;
}

export function writeSuperTissueTask({ name, hoverLine, mechanism, groupBlocks }) {
  return `TASK: Write the SUPER-TISSUE of the super-theme "${name}" — prose for each braid below. A braid names ties (already written, shown in full) that work together; your prose explains HOW they work together to form their container: what the braid builds that no single tie says alone.

THE SUPER-THEME:
${name} — ${hoverLine}
mechanism: ${mechanism}

THE BRAIDS (each with its container, its proposed name and hint, and its member ties in full):

${groupBlocks}

Rules:
- Return one entry per braid, groupId copied VERBATIM. keep=false for a braid that does not hold up — a dropped braid beats invented structure.
- The prose must show the composition: how one tie's outcome becomes another tie's premise, how the pieces close a loop or complete an argument — never summarize the ties in turn.
- Do not restate the ties' own prose; build on it. The reader has just read the ties.
- 3-6 plain sentences per braid, for an engineer who has not read the papers.`;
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
