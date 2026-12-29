import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ALLOWED_TRANSLATE_HOSTS = Object.freeze(
  new Set(['translate.googleapis.com', 'api.mymemory.translated.net']),
);

const MAX_CACHE_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 9000;
const GTX_CHUNK_MAX = 1100;
const MYMEMORY_CHUNK_MAX = 480;

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[A-Za-z]/g;

// Match inline backtick code spans, HTTP(S) URLs, and Windows/POSIX file paths (with optional #L line anchors).
const PROTECTED_SPAN_RE =
  /(`[^`\n]+`|https?:\/\/[^\s)>"']+|(?:[A-Za-z]:\\|\/(?:[A-Za-z0-9._-]+\/)+)[A-Za-z0-9._\\/#:-]+)/g;

function assertAllowedHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl || ''));
  } catch {
    throw new Error('Invalid translation URL');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== 'https:' ||
    !ALLOWED_TRANSLATE_HOSTS.has(host) ||
    parsed.username ||
    parsed.password ||
    (parsed.port && parsed.port !== '443')
  ) {
    throw new Error(`Blocked non-allowlisted translation host: ${parsed.protocol}//${host}`);
  }
  return parsed.href;
}

export function isMostlyChinese(text) {
  const s = String(text || '');
  const cjkCount = (s.match(CJK_RE) || []).length;
  if (cjkCount < 4) return false;
  const latinCount = (s.match(LATIN_RE) || []).length;
  const total = cjkCount + latinCount;
  if (total === 0) return false;
  return cjkCount / total >= 0.45;
}

export function maskProtectedSpans(text) {
  const raw = String(text || '');
  const spans = [];
  let tokenPrefix = 'ZZCODE';
  while (raw.toUpperCase().includes(tokenPrefix)) {
    tokenPrefix = `ZZCODE${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  }
  const masked = raw.replace(PROTECTED_SPAN_RE, (match) => {
    const idx = spans.length;
    spans.push(match);
    return `${tokenPrefix}${idx}ZZ`;
  });
  return { masked, spans, tokenPrefix };
}

export function restoreProtectedSpans(translated, spans, tokenPrefix = 'ZZCODE') {
  const text = String(translated || '');
  if (!Array.isArray(spans) || spans.length === 0) return text;
  const escaped = tokenPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${escaped}\\s*(\\d+)\\s*ZZ`, 'gi');
  return text.replace(re, (full, numStr) => {
    const idx = Number(numStr);
    return Number.isInteger(idx) && idx >= 0 && idx < spans.length ? spans[idx] : full;
  });
}

function splitSinglePiece(piece, maxChars) {
  if (piece.length <= maxChars) return [piece];
  const parts = [];
  let cursor = 0;
  while (cursor < piece.length) {
    let end = Math.min(piece.length, cursor + maxChars);
    if (end < piece.length) {
      const floor = cursor + Math.floor(maxChars * 0.55);
      let cut = -1;
      for (const delim of ['\n', '. ', '! ', '? ', '; ', ' ']) {
        const pos = piece.lastIndexOf(delim, end - 1);
        if (pos >= floor) {
          cut = pos + delim.length;
          break;
        }
      }
      if (cut > cursor) {
        end = cut;
      }
      // Avoid splitting a placeholder token ZZCODE...ZZ across chunks
      const windowStart = Math.max(cursor, end - 32);
      const tail = piece.slice(windowStart, Math.min(piece.length, end + 32));
      const tokenRe = /ZZCODE[A-F0-9]*\d+ZZ/gi;
      let m;
      while ((m = tokenRe.exec(tail)) !== null) {
        const tokStart = windowStart + m.index;
        const tokEnd = tokStart + m[0].length;
        if (tokStart < end && end < tokEnd) {
          end = tokStart > cursor ? tokStart : tokEnd;
          break;
        }
      }
    }
    parts.push(piece.slice(cursor, end));
    cursor = end;
  }
  return parts;
}

export function splitChunks(text, maxChars = GTX_CHUNK_MAX) {
  const raw = String(text || '');
  if (!raw) return [];
  if (raw.length <= maxChars) return [{ text: raw, sep: '' }];
  const tokens = raw.split(/(\n{2,})/);
  const out = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const para = tokens[i] ?? '';
    const sep = i + 1 < tokens.length ? tokens[i + 1] ?? '' : '';
    const subParts = splitSinglePiece(para, maxChars);
    for (let j = 0; j < subParts.length; j += 1) {
      out.push({
        text: subParts[j],
        sep: j === subParts.length - 1 ? sep : '',
      });
    }
  }
  return out;
}

async function fetchJson(url) {
  const safeUrl = assertAllowedHttpsUrl(url);
  const res = await fetch(safeUrl, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'antigravity-thought-monitor/1.1.0',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Translation provider HTTP ${res.status}`);
  }
  return await res.json();
}

async function translateViaGtx(text, targetLang) {
  const chunks = splitChunks(text, GTX_CHUNK_MAX);
  const results = [];
  for (const chunk of chunks) {
    if (!chunk.text.trim()) {
      results.push(chunk.text + chunk.sep);
      continue;
    }
    const url = new URL('https://translate.googleapis.com/translate_a/single');
    url.searchParams.set('client', 'gtx');
    url.searchParams.set('sl', 'auto');
    url.searchParams.set('tl', targetLang);
    url.searchParams.set('dt', 't');
    url.searchParams.set('q', chunk.text);
    const data = await fetchJson(url);
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error('Unexpected GTX response shape');
    }
    const piece = data[0]
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('');
    results.push(piece + chunk.sep);
  }
  return results.join('');
}

async function translateViaMyMemory(text, targetLang) {
  const chunks = splitChunks(text, MYMEMORY_CHUNK_MAX);
  const results = [];
  for (const chunk of chunks) {
    if (!chunk.text.trim()) {
      results.push(chunk.text + chunk.sep);
      continue;
    }
    const url = new URL('https://api.mymemory.translated.net/get');
    url.searchParams.set('q', chunk.text);
    url.searchParams.set('langpair', `en|${targetLang}`);
    const data = await fetchJson(url);
    const piece = data?.responseData?.translatedText;
    if (typeof piece !== 'string' || !piece.trim()) {
      throw new Error('Unexpected MyMemory response shape');
    }
    results.push(piece + chunk.sep);
  }
  return results.join('');
}

function makeCacheKey(targetLang, text) {
  return crypto
    .createHash('sha256')
    .update(`${targetLang}\0${text}`, 'utf-8')
    .digest('hex')
    .slice(0, 24);
}

export function createTranslator({ cachePath } = {}) {
  const entries = new Map();
  let cacheLoaded = false;
  let flushTimer = null;

  function loadCacheOnce() {
    if (cacheLoaded) return;
    cacheLoaded = true;
    if (!cachePath) return;
    try {
      if (!fs.existsSync(cachePath)) return;
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v.text === 'string' && typeof v.provider === 'string') {
            entries.set(k, { text: v.text, provider: v.provider });
          }
        }
      }
    } catch {}
  }

  function trimCache() {
    while (entries.size > MAX_CACHE_ENTRIES) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  function flushToDisk() {
    if (!cachePath) return;
    try {
      const dir = path.dirname(cachePath);
      fs.mkdirSync(dir, { recursive: true });
      const obj = {};
      for (const [k, v] of entries.entries()) {
        obj[k] = v;
      }
      const tmpPath = `${cachePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(obj), 'utf-8');
      fs.renameSync(tmpPath, cachePath);
    } catch {}
  }

  function scheduleFlush() {
    if (!cachePath || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDisk();
    }, 300);
    flushTimer.unref?.();
  }

  async function translateText(inputText, targetLang = 'zh-CN') {
    const text = String(inputText || '').trim();
    const lang = String(targetLang || 'zh-CN').trim() || 'zh-CN';
    if (!text) {
      return { translated: '', provider: 'native', cached: false, skipped: true };
    }
    if (lang.toLowerCase().startsWith('zh') && isMostlyChinese(text)) {
      return { translated: text, provider: 'native', cached: false, skipped: true };
    }

    loadCacheOnce();
    const key = makeCacheKey(lang, text);
    const hit = entries.get(key);
    if (hit) {
      // Refresh insertion order for LRU behavior
      entries.delete(key);
      entries.set(key, hit);
      return {
        translated: hit.text,
        provider: hit.provider,
        cached: true,
        skipped: false,
      };
    }

    const { masked, spans, tokenPrefix } = maskProtectedSpans(text);
    const errors = [];
    const providers = [
      { id: 'gtx', fn: translateViaGtx },
      { id: 'mymemory', fn: translateViaMyMemory },
    ];

    for (const p of providers) {
      try {
        const rawTranslated = await p.fn(masked, lang);
        const restored = restoreProtectedSpans(rawTranslated, spans, tokenPrefix).trim();
        if (!restored) {
          throw new Error(`${p.id} returned empty translation`);
        }
        entries.set(key, { text: restored, provider: p.id });
        trimCache();
        flushToDisk();
        return {
          translated: restored,
          provider: p.id,
          cached: false,
          skipped: false,
        };
      } catch (err) {
        errors.push(`${p.id}: ${err?.message || String(err)}`);
      }
    }

    throw new Error(`All translation routes failed (${errors.join('; ')})`);
  }

  return {
    translateText,
    scheduleFlush,
  };
}
