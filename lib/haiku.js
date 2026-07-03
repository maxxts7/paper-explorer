// Single doorway to the Anthropic API. Every call goes through callHaiku(),
// which assembles a cache-friendly prompt (stable instructions -> per-run map
// snapshot -> paper text -> volatile task), enforces a JSON schema on the
// output, and records token usage + cost on a pipeline run.
import Anthropic from '@anthropic-ai/sdk';
import { loadEnv } from './env.js';
import { loadPipeline, savePipeline } from './store.js';
import { INSTRUCTIONS } from './prompts.js';

loadEnv();

export const MODEL = 'claude-haiku-4-5';
// Haiku 4.5: $1 / MTok input, $5 / MTok output; cache reads ~0.1x, writes ~1.25x.
const PRICE = { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 };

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

export function costUSD(u) {
  return (
    (u.inputTokens * PRICE.input +
      u.outputTokens * PRICE.output +
      u.cacheReadTokens * PRICE.input * PRICE.cacheRead +
      u.cacheWriteTokens * PRICE.input * PRICE.cacheWrite) / 1e6
  );
}

// A run is one unit of pipeline work (one paper, one sweep, one proposal).
// It is the dashboard's source of truth for pipeline health and token spend.
export function startRun(kind, label) {
  const run = {
    id: 'run-' + Date.now().toString(36),
    kind, // bootstrap | spine | branch | sweep | propose | lazy-breakdown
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

function recordUsage(run, usage) {
  run.calls += 1;
  run.inputTokens += usage.input_tokens || 0;
  run.outputTokens += usage.output_tokens || 0;
  run.cacheReadTokens += usage.cache_read_input_tokens || 0;
  run.cacheWriteTokens += usage.cache_creation_input_tokens || 0;
  run.costUSD = Number(costUSD({
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    cacheReadTokens: run.cacheReadTokens,
    cacheWriteTokens: run.cacheWriteTokens
  }).toFixed(4));
  persistRun(run);
}

/**
 * One structured call to Haiku.
 * @param {object} opts
 *   run           pipeline run to charge usage to
 *   snapshot      index snapshot text (stable within a paper run)
 *   paperText     full paper text or null (stable within a paper run)
 *   task          volatile tail: delta + task prompt
 *   schema        JSON schema the response must satisfy
 *   maxTokens     output cap (default 16000, non-streaming safe)
 */
export async function callHaiku({ run, snapshot, paperText, task, schema, maxTokens = 16000 }) {
  const content = [];
  content.push({ type: 'text', text: snapshot, cache_control: { type: 'ephemeral' } });
  if (paperText) {
    content.push({ type: 'text', text: 'FULL PAPER TEXT:\n\n' + paperText, cache_control: { type: 'ephemeral' } });
  }
  content.push({ type: 'text', text: task });

  const request = {
    model: MODEL,
    max_tokens: maxTokens,
    system: [{ type: 'text', text: INSTRUCTIONS, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
    output_config: { format: { type: 'json_schema', schema } }
  };

  // Stream and accumulate: bytes flow from the first token, so a dead
  // connection fails fast instead of hanging until a long timeout.
  const stream = getClient().messages.stream(request);
  const response = await stream.finalMessage();
  recordUsage(run, response.usage || {});

  if (response.stop_reason === 'refusal') {
    throw new Error('model refused the request');
  }
  const text = response.content.find((b) => b.type === 'text')?.text;
  if (!text) throw new Error('no text block in response (stop_reason: ' + response.stop_reason + ')');
  if (response.stop_reason === 'max_tokens') {
    throw new Error('output truncated at max_tokens');
  }
  return JSON.parse(text);
}
