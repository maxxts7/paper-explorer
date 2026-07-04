// Single doorway to the Anthropic API. Every interactive call goes through
// callModel(), which assembles a cache-friendly prompt (stable instructions ->
// per-run map snapshot -> paper text -> volatile task), enforces a JSON schema
// on the output, and records token usage + cost on a pipeline run. Batch work
// (the theme synthesis waves) goes through runBatch()/collectBatch() over the
// Message Batches API at 50% of standard prices.
import Anthropic from '@anthropic-ai/sdk';
import { loadEnv } from './env.js';
import { loadPipeline, savePipeline } from './store.js';
import { INSTRUCTIONS } from './prompts.js';

loadEnv();

export const MODEL = 'claude-haiku-4-5';
export const OPUS = 'claude-opus-4-8';
export const FABLE = 'claude-fable-5';

// $ per MTok. Cache reads ~0.1x input, writes ~1.25x input, on every model.
const MODELS = {
  [MODEL]: { input: 1.0, output: 5.0 },
  [OPUS]: { input: 5.0, output: 25.0 },
  [FABLE]: { input: 10.0, output: 50.0 }
};
const CACHE = { read: 0.1, write: 1.25 };

let client = null;
export function getClient() {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
      throw new Error(
        'No Anthropic credentials. Put ANTHROPIC_API_KEY=sk-ant-... in a .env file at the project root (see .env.example).'
      );
    }
    // Explicit timeout (ms): a healthy call finishes in 1-3 min; without this
    // the SDK stretches large-request timeouts toward an hour and a dead
    // connection hangs the whole pipeline silently.
    client = new Anthropic({ timeout: 5 * 60 * 1000 });
  }
  return client;
}

export function costUSD(u, model = MODEL, discount = 1) {
  const p = MODELS[model] || MODELS[MODEL];
  return (
    ((u.inputTokens * p.input +
      u.outputTokens * p.output +
      u.cacheReadTokens * p.input * CACHE.read +
      u.cacheWriteTokens * p.input * CACHE.write) / 1e6) * discount
  );
}

// A run is one unit of pipeline work (one paper, one sweep, one synthesis).
// It is the dashboard's source of truth for pipeline health and token spend.
export function startRun(kind, label) {
  const run = {
    id: 'run-' + Date.now().toString(36),
    kind, // bootstrap | spine | branch | sweep | propose | lazy-breakdown | synthesize
    label,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUSD: 0,
    failures: []
  };
  const pipeline = loadPipeline();
  pipeline.runs.push(run);
  savePipeline(pipeline);
  return run;
}

function persistRun(run) {
  const pipeline = loadPipeline();
  const idx = pipeline.runs.findIndex((r) => r.id === run.id);
  if (idx !== -1) pipeline.runs[idx] = run;
  else pipeline.runs.push(run);
  savePipeline(pipeline);
}

export function recordFailure(run, message) {
  run.failures.push({ at: new Date().toISOString(), message: String(message).slice(0, 500) });
  persistRun(run);
}

export function finishRun(run, status = 'done') {
  run.finishedAt = new Date().toISOString();
  run.status = run.failures.length && status === 'done' ? 'done-with-failures' : status;
  persistRun(run);
}

// Cost accumulates per call at that call's model price (runs can mix models:
// a synthesis run pays Fable and Opus rates; batch results get the 50% off).
function recordUsage(run, usage, model = MODEL, discount = 1) {
  run.calls += 1;
  run.inputTokens += usage.input_tokens || 0;
  run.outputTokens += usage.output_tokens || 0;
  run.cacheReadTokens += usage.cache_read_input_tokens || 0;
  run.cacheWriteTokens += usage.cache_creation_input_tokens || 0;
  const callCost = costUSD({
    inputTokens: usage.input_tokens || 0,
    outputTokens: usage.output_tokens || 0,
    cacheReadTokens: usage.cache_read_input_tokens || 0,
    cacheWriteTokens: usage.cache_creation_input_tokens || 0
  }, model, discount);
  run.costUSD = Number((run.costUSD + callCost).toFixed(4));
  persistRun(run);
}

// One request body, shared by the interactive and batch paths so both stay
// cache-friendly and schema-enforced.
function buildRequest({ model, system, snapshot, paperText, task, schema, maxTokens, thinking, effort }) {
  const content = [];
  if (snapshot) {
    content.push({ type: 'text', text: snapshot, cache_control: { type: 'ephemeral' } });
  }
  if (paperText) {
    content.push({ type: 'text', text: 'FULL PAPER TEXT:\n\n' + paperText, cache_control: { type: 'ephemeral' } });
  }
  content.push({ type: 'text', text: task });

  const request = {
    model,
    max_tokens: maxTokens,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
    output_config: { format: { type: 'json_schema', schema } }
  };
  // Fable thinks always and thinking shares max_tokens: effort is the lever
  // that keeps a big enumeration task from thinking through the whole budget.
  if (effort) request.output_config.effort = effort;
  // Opus 4.8 runs without thinking when the field is omitted; adaptive is an
  // explicit opt-in. Fable thinks always — it must NOT receive the field.
  if (thinking) request.thinking = thinking;
  return request;
}

function parseResponse(message) {
  if (message.stop_reason === 'refusal') throw new Error('model refused the request');
  const text = message.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('no text block in response (stop_reason: ' + message.stop_reason + ')');
  if (message.stop_reason === 'max_tokens') throw new Error('output truncated at max_tokens');
  return JSON.parse(text);
}

/**
 * One structured interactive call.
 * @param {object} opts
 *   run           pipeline run to charge usage to
 *   model         model id (default Haiku)
 *   system        standing instructions (default the map-builder INSTRUCTIONS)
 *   snapshot      index snapshot text (stable within a run) — optional
 *   paperText     full paper text or null (stable within a run)
 *   task          volatile tail: delta + task prompt
 *   schema        JSON schema the response must satisfy
 *   maxTokens     output cap (default 16000)
 *   thinking      thinking config or null (omit for Haiku/Fable; adaptive for Opus judgment calls)
 *   timeoutMs     per-request override (Fable reading the whole index needs more than 5 min)
 */
export async function callModel({
  run, model = MODEL, system = INSTRUCTIONS, snapshot, paperText, task, schema,
  maxTokens = 16000, thinking = null, effort = null, timeoutMs = null
}) {
  const request = buildRequest({ model, system, snapshot, paperText, task, schema, maxTokens, thinking, effort });
  // Stream and accumulate: bytes flow from the first token, so a dead
  // connection fails fast instead of hanging until a long timeout.
  const stream = getClient().messages.stream(request, timeoutMs ? { timeout: timeoutMs } : undefined);
  const response = await stream.finalMessage();
  recordUsage(run, response.usage || {}, model);
  return parseResponse(response);
}

// Back-compat name: the original pipeline is written against callHaiku().
export const callHaiku = callModel;

/**
 * Submit a wave of structured requests through the Message Batches API
 * (50% of standard prices, no rate-limit juggling), then poll and collect.
 * @param {object} opts
 *   run       pipeline run to charge usage to
 *   model     model id for every request in the wave
 *   system    standing instructions shared by the wave
 *   requests  [{ customId, snapshot?, paperText?, task, schema, maxTokens? }]
 *   thinking  thinking config applied to every request, or null
 *   onSubmit  called with the batch id as soon as it exists (persist for crash-resume)
 * Returns Map customId -> { ok, value | error }.
 */
export async function runBatch({ run, model, system = INSTRUCTIONS, requests, maxTokens = 10000, thinking = null, pollMs = 60000, onSubmit = null, onPoll = null }) {
  const batch = await getClient().messages.batches.create({
    requests: requests.map((r) => ({
      custom_id: r.customId,
      params: buildRequest({
        model, system,
        snapshot: r.snapshot || null,
        paperText: r.paperText || null,
        task: r.task,
        schema: r.schema,
        maxTokens: r.maxTokens || maxTokens,
        thinking
      })
    }))
  });
  if (onSubmit) onSubmit(batch.id);
  return collectBatch({ run, model, batchId: batch.id, pollMs, onPoll });
}

/** Poll an existing batch to completion and collect results (also the crash-resume path). */
export async function collectBatch({ run, model, batchId, pollMs = 60000, onPoll = null }) {
  let batch;
  for (;;) {
    batch = await getClient().messages.batches.retrieve(batchId);
    if (batch.processing_status === 'ended') break;
    if (onPoll) onPoll(batch);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  const out = new Map();
  for await (const result of await getClient().messages.batches.results(batchId)) {
    const r = result.result;
    if (r.type !== 'succeeded') {
      out.set(result.custom_id, { ok: false, error: 'batch request ' + r.type });
      continue;
    }
    recordUsage(run, r.message.usage || {}, model, 0.5); // batch = half price
    try {
      out.set(result.custom_id, { ok: true, value: parseResponse(r.message) });
    } catch (err) {
      out.set(result.custom_id, { ok: false, error: err.message });
    }
  }
  return out;
}
