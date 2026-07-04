// Getting papers in: arXiv metadata + full text (HTML preferred, ar5iv
// fallback, PDF as last resort), generic URLs, and arXiv search queries.
// Extracted text is cached under data/papers/ so re-runs are free.
import { readCachedPaperText, writeCachedPaperText } from '../lib/store.js';

const UA = 'paper-explorer/0.1 (personal research reader)';
// Leave room in Haiku's 200K context for the instructions + map index.
const MAX_TEXT_CHARS = 150_000;

async function get(url, accept = '*/*') {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res;
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

export function htmlToText(html) {
  let s = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(nav|header|footer)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|h[1-6]|li|tr|figcaption)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return s.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function clip(text) {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return text.slice(0, MAX_TEXT_CHARS) + '\n\n[TEXT TRUNCATED FOR LENGTH]';
}

// --- arXiv ------------------------------------------------------------------

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decodeEntities(m[1].trim()) : null;
}

export async function fetchArxivMeta(arxivId) {
  const res = await get(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`);
  const xml = await res.text();
  const entry = xml.split('<entry>')[1];
  if (!entry) throw new Error(`arXiv metadata not found for ${arxivId}`);
  const title = (tag(entry, 'title') || '').replace(/\s+/g, ' ').trim();
  const abstract = (tag(entry, 'summary') || '').replace(/\s+/g, ' ').trim();
  const published = tag(entry, 'published') || '';
  const authors = [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => decodeEntities(m[1].trim()));
  return {
    id: 'arxiv-' + arxivId.replace(/\//g, '-'),
    arxivId,
    title,
    abstract,
    authors,
    year: published ? Number(published.slice(0, 4)) : null,
    url: `https://arxiv.org/abs/${arxivId}`
  };
}

async function tryHtmlSource(url) {
  try {
    const res = await get(url, 'text/html');
    const text = htmlToText(await res.text());
    // A real paper body is long; short responses are error pages.
    return text.length > 5000 ? text : null;
  } catch {
    return null;
  }
}

export async function fetchPdfText(url) {
  const res = await get(url, 'application/pdf');
  const buf = Buffer.from(await res.arrayBuffer());
  // Lazy import: pdf-parse only loads when a PDF is actually needed.
  const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
  const parsed = await pdfParse(buf);
  const text = (parsed.text || '').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < 2000) throw new Error('PDF text extraction produced too little text');
  return text;
}

// Full text for an arXiv paper: native HTML -> ar5iv -> PDF -> abstract.
export async function fetchArxivText(meta) {
  let text = await tryHtmlSource(`https://arxiv.org/html/${meta.arxivId}`);
  if (!text) text = await tryHtmlSource(`https://ar5iv.labs.arxiv.org/html/${meta.arxivId}`);
  if (!text) {
    try {
      text = await fetchPdfText(`https://arxiv.org/pdf/${meta.arxivId}`);
    } catch { /* fall through */ }
  }
  if (!text) {
    return { text: `TITLE: ${meta.title}\n\nABSTRACT: ${meta.abstract}`, source: 'abstract-only' };
  }
  return { text: clip(text), source: 'fulltext' };
}

// --- generic URL entries ------------------------------------------------------

export async function fetchUrlPaper(entry) {
  const url = entry.url;
  const id = entry.id || 'url-' + url.replace(/^https?:\/\//, '').replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 60);
  let text;
  if (/\.pdf($|\?)/i.test(url)) {
    text = await fetchPdfText(url);
  } else {
    const res = await get(url, 'text/html,application/pdf');
    const type = res.headers.get('content-type') || '';
    if (type.includes('pdf')) {
      const buf = Buffer.from(await res.arrayBuffer());
      const { default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js');
      text = (await pdfParse(buf)).text || '';
    } else {
      text = htmlToText(await res.text());
    }
  }
  text = clip(text.trim());
  if (text.length < 2000) throw new Error(`too little text extracted from ${url}`);
  return {
    meta: {
      id,
      arxivId: null,
      title: entry.title || url,
      abstract: '',
      authors: entry.authors || [],
      year: entry.year || null,
      url
    },
    text,
    source: 'fulltext'
  };
}

// --- unified entry point ------------------------------------------------------

/**
 * Resolve a source entry ({arxivId} or {url,title?,...}) to {meta, text, textSource}.
 * Uses the on-disk cache; safe to call repeatedly.
 */
export async function resolvePaper(entry) {
  if (entry.arxivId) {
    const meta = await fetchArxivMeta(entry.arxivId);
    if (entry.title) meta.title = entry.title; // allow overrides from source config
    const cached = readCachedPaperText(meta.id);
    if (cached) return { meta, text: cached, textSource: 'cache' };
    const { text, source } = await fetchArxivText(meta);
    writeCachedPaperText(meta.id, text);
    return { meta, text, textSource: source };
  }
  if (entry.url) {
    const provisionalId = entry.id || 'url-' + entry.url.replace(/^https?:\/\//, '').replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 60);
    const cached = readCachedPaperText(provisionalId);
    if (cached) {
      return {
        meta: { id: provisionalId, arxivId: null, title: entry.title || entry.url, abstract: '', authors: entry.authors || [], year: entry.year || null, url: entry.url },
        text: cached,
        textSource: 'cache'
      };
    }
    const { meta, text, source } = await fetchUrlPaper(entry);
    writeCachedPaperText(meta.id, text);
    return { meta, text, textSource: source };
  }
  throw new Error('source entry needs arxivId or url: ' + JSON.stringify(entry));
}

// --- arXiv search (branch mode sources) ---------------------------------------

export async function arxivSearch(query, maxResults = 20) {
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(query)}&sortBy=submittedDate&sortOrder=ascending&max_results=${maxResults}`;
  const res = await get(url);
  const xml = await res.text();
  const entries = xml.split('<entry>').slice(1);
  return entries.map((e) => {
    const idUrl = tag(e, 'id') || '';
    const arxivId = idUrl.replace(/^.*\/abs\//, '').replace(/v\d+$/, '');
    return { arxivId, title: (tag(e, 'title') || '').replace(/\s+/g, ' ').trim() };
  }).filter((e) => e.arxivId);
}
