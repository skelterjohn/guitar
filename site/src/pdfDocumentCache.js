import * as pdfjs from 'pdfjs-dist';
import PdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker';
import { fetchPdfBytes, formatBytes, pdfLogLabel, resolvePdfUrl } from './pdfCache.js';

const pdfWorker = new PdfjsWorker();
pdfWorker.addEventListener('error', (event) => {
  console.error('[pdf] worker error event (worker likely crashed):', event.message || event);
});
pdfWorker.addEventListener('messageerror', (event) => {
  console.error('[pdf] worker messageerror event:', event);
});
pdfjs.GlobalWorkerOptions.workerPort = pdfWorker;

// Budget by raw PDF bytes, not entry count: a flat count treats a 300 KB
// vector-engraved part the same as a 20+ MB scanned score whose every page
// is a full-resolution embedded JPEG — each of those pages also gets its
// own always-mounted <canvas> in PdfViewer, so a handful of image-heavy
// documents can hold far more GPU/decode memory resident than 15 ordinary
// ones. That's the same failure category pdfRenderCache.js's byte budget
// was added for (see its comment) — flipping through enough scores first
// left just enough resident memory pressure that a later image-heavy score
// would blow past the tablet's budget and never finish its first render,
// even though the exact same file opened fine from a cold reload.
const MAX_BYTES = 60 * 1024 * 1024;
const docCache = new Map();

// Every document's parsing and page rendering is serialized through the one
// shared worker above. If it silently wedges (no crash event, just stops
// responding — e.g. from memory pressure on weaker hardware), every future
// render() across every document hangs forever with no error. This probes
// a *different* already-parsed document's liveness so a stuck render can
// tell "the whole worker is dead" apart from "this one document/page is
// just slow."
export async function probeWorkerHealth(excludeUrl, { timeoutMs = 4000 } = {}) {
  const excludeResolved = excludeUrl ? resolvePdfUrl(excludeUrl) : null;
  let candidate = null;
  for (const [key, entry] of docCache) {
    if (key === excludeResolved) continue;
    if (!entry.doc) continue;
    candidate = entry.doc;
    break;
  }
  if (!candidate) return null; // inconclusive — nothing else cached to test against

  const TIMEOUT = Symbol('timeout');
  const timeout = new Promise((resolve) => setTimeout(() => resolve(TIMEOUT), timeoutMs));

  try {
    const result = await Promise.race([candidate.getStats(), timeout]);
    return result !== TIMEOUT;
  } catch {
    // An error response still proves the worker is alive and responding.
    return true;
  }
}

function evictOldestDocument() {
  let oldestKey = null;
  let oldestAccess = Infinity;

  for (const [key, entry] of docCache) {
    if ((entry.refCount ?? 0) > 0) continue;
    // Still loading — not safe to destroy() yet, and it'll clean itself up
    // in acquirePdfDocument() once the load settles if still unwanted.
    if (!entry.doc) continue;
    if (entry.lastAccess < oldestAccess) {
      oldestAccess = entry.lastAccess;
      oldestKey = key;
    }
  }

  if (!oldestKey) return false;

  const entry = docCache.get(oldestKey);
  docCache.delete(oldestKey);
  void entry.doc.destroy();
  return true;
}

function parsedCacheStats() {
  let bytes = 0;
  for (const entry of docCache.values()) {
    bytes += entry.byteLength ?? 0;
  }
  return { count: docCache.size, bytes };
}

async function loadDocument(url, options) {
  const { onPhase, loadBytes } = options;
  const data = loadBytes
    ? await loadBytes(onPhase)
    : await fetchPdfBytes(url, { onPhase });
  const byteLength = data.byteLength;
  onPhase?.('loading');
  const loadingTask = pdfjs.getDocument({ data });
  const doc = await loadingTask.promise;
  return { doc, loadingTask, byteLength };
}

export async function acquirePdfDocument(url, options = {}) {
  const resolved = resolvePdfUrl(url);

  // The cache entry is created synchronously, before the (possibly slow)
  // load even starts, so a releasePdfDocument() that arrives while it's
  // still loading — e.g. the user flips to a different score before this
  // one finishes parsing — always has a real entry to decrement. Creating
  // the entry only after the load resolved (the previous approach) left
  // that release with nothing to decrement, silently discarding it; the
  // load then landed anyway and pinned itself at refCount 1 forever, since
  // nothing was left to release it. Enough quick flips between scores leak
  // enough permanently-pinned parsed documents in the single shared pdf.js
  // worker to eventually wedge it, which is what was producing renders that
  // stall and never recover even after the watchdog's fresh-canvas retry.
  let entry = docCache.get(resolved);
  if (entry) {
    entry.refCount = (entry.refCount ?? 0) + 1;
    entry.lastAccess = Date.now();
    if (!entry.pending) {
      console.log(`[pdf] cache hit (parsed): ${pdfLogLabel(resolved)}`);
      return entry.doc;
    }
    return entry.pending;
  }

  entry = { doc: null, loadingTask: null, byteLength: 0, lastAccess: Date.now(), refCount: 1 };
  docCache.set(resolved, entry);

  entry.pending = loadDocument(url, options)
    .then(({ doc, loadingTask, byteLength }) => {
      entry.doc = doc;
      entry.loadingTask = loadingTask;
      entry.byteLength = byteLength;
      entry.pending = null;

      if ((entry.refCount ?? 0) <= 0) {
        // Every viewer that wanted this navigated away before the load
        // finished — nobody is left to release it, so clean up now instead
        // of leaving it pinned with no owner.
        if (docCache.get(resolved) === entry) docCache.delete(resolved);
        void doc.destroy();
        return doc;
      }

      while (parsedCacheStats().bytes > MAX_BYTES && evictOldestDocument()) {
        // keep evicting
      }

      const { count, bytes } = parsedCacheStats();
      const sizeLabel = `${count} pdfs, ${formatBytes(bytes)} / ${formatBytes(MAX_BYTES)}`;
      console.log(`[pdf] cache add (parsed): ${pdfLogLabel(resolved)} [${sizeLabel}]`);
      return doc;
    })
    .catch((err) => {
      entry.pending = null;
      if (docCache.get(resolved) === entry) docCache.delete(resolved);
      throw err;
    });

  return entry.pending;
}

export function releasePdfDocument(url) {
  const resolved = resolvePdfUrl(url);
  const entry = docCache.get(resolved);
  if (!entry) return;

  entry.refCount = Math.max(0, (entry.refCount ?? 1) - 1);
}
