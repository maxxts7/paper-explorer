# Paper Explorer

A personal paper-reading app. You search your library for a research paper and the app explains it: what it introduces, what it builds on. Every concept clicks open and breaks down into the concepts underneath it, as deep as you like — until it hits classical background (the *floor*) and stops.

Underneath all the papers sits **one shared map of concepts**. A concept exists exactly once; papers link to it, never copy it. The map is a single JSON document (`data/map.json`) — the database, the export format, and its own audit log all at once: every concept carries why it exists and where it came from, every connection carries prose and a source, every merge leaves the absorbed name behind as an alias.

The map is built **fully autonomously** by Claude Haiku through the Anthropic API. No review queue, no approval step. The human is a reader (who can edit anything they come across); the pipeline never waits.

## Quick start

```
npm install
copy .env.example .env      # put your ANTHROPIC_API_KEY in .env
npm start                   # → http://localhost:5252
```

The reader works immediately; the map starts empty. Fill it:

```
npm run ingest bootstrap        # fully decompose "Attention Is All You Need"
npm run ingest spine -- --all   # walk the spine: GPT-1 → GPT-3 → scaling laws → InstructGPT → R1 …
```

## The build order

1. **Bootstrap** — `ingest bootstrap` fully decomposes *Attention Is All You Need*: every branch broken down until it reaches the floor.
2. **Spine** — `ingest spine` processes the load-bearing papers one at a time, in order, with the same full-decomposition treatment. The seed list is `sources/spine.json`; the list stays open at the top — `ingest spine -- --propose` asks Haiku what the map still can't support, and the proposal joins the queue.
3. **Branches** — `ingest branch -- --source sources/branches-example.json` opens the general flow: oldest-first, light mode (mostly linking, rarely creating). Deeper breakdown happens lazily when a reader clicks *Break down*.

All ingestion is idempotent — re-running never duplicates a paper.

## Self-healing

Ambiguity is resolved by going deeper, not by asking. When two concepts might be the same idea, both get decomposed — two concepts that decompose into the same parts, wired the same way, are the same concept, and they merge (the losing name kept as an alias). Run the background sweep over the whole index any time:

```
npm run sweep
```

The sweep runs two stages: a **granularity triage** first (any unexplored concept that turns out to be an explanation-fragment or math detail gets floored — named, never explained further; `-- --no-triage` skips it), then **merge checks** over candidate duplicate pairs (`-- --limit N` bounds the pairs).

## Commands

| Command | What it does |
|---|---|
| `npm start` | serve the reader at `localhost:5252` |
| `npm run ingest bootstrap` | ingest + fully decompose the bootstrap paper |
| `npm run ingest spine` | process the next queued spine paper (`-- --all` for all, `-- --propose` to grow the queue) |
| `npm run ingest branch -- --source <file>` | process a branch source config (papers and/or arXiv queries) |
| `npm run ingest paper -- --arxiv <id>` | ad-hoc single paper, light mode |
| `npm run ingest deepen` | decompose every still-shallow concept until each branch reaches the floor (`-- --limit N` to bound it) |
| `npm run ingest status` | map + spend summary |
| `npm run sweep` | merge sweep across the whole index |

## Layout

```
data/map.json        the map — concepts, edges, papers, provenance (keep under version control)
data/pipeline.json   run health: calls, token spend, failures
data/papers/         cached extracted paper text (gitignored, re-fetchable)
lib/                 store, graph invariants (DAG, merges), Haiku client, prompts
pipeline/            fetchers (arXiv/HTML/PDF), processing, ingest CLI, sweep
server/              Express: static UI + small JSON API (thin, Netlify-portable)
web/                 vanilla-JS reader: library, paper pages, concept cards, graph, dashboard
sources/             bootstrap + spine seed + branch source configs
```

## Deployment, eventually

Nothing here fights a Netlify future: the frontend is static files; the API handlers are thin wrappers over `lib/` functions that can become serverless functions; the map is one JSON file that just needs a home the deployed app can read and write; and the Anthropic key lives only in server-side environment config — it never goes near the browser.
