import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

export const ALLOWED_TRANSLATE_HOSTS = Object.freeze(
  new Set(['translate.googleapis.com', 'api.mymemory.translated.net']),
);

export const OPENAI_PRESETS = Object.freeze([
  Object.freeze({
    id: 'ollama',
    label: 'Ollama 本机',
    baseUrl: 'http://127.0.0.1:11434/v1',
  }),
  Object.freeze({
    id: 'lmstudio',
    label: 'LM Studio 本机',
    baseUrl: 'http://127.0.0.1:1234/v1',
  }),
]);

const USER_AGENT = 'antigravity-thought-monitor/1.2.0';
const MAX_CACHE_ENTRIES = 500;
const REQUEST_TIMEOUT_MS = 9000;
const GTX_CHUNK_MAX = 1100;
const MYMEMORY_CHUNK_MAX = 480;
const OPENAI_CHUNK_MAX = 3500;
const DEFAULT_OPENAI_BASE_URL = 'http://127.0.0.1:11434/v1';
const DEFAULT_OPENAI_TIMEOUT_MS = 30000;
const MIN_OPENAI_TIMEOUT_MS = 3000;
const MAX_OPENAI_TIMEOUT_MS = 120000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_LIST = 50;

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[A-Za-z]/g;

// Match inline backtick code spans, HTTP(S) URLs, and Windows/POSIX file paths (with optional #L line anchors).
const PROTECTED_SPAN_RE =
  /(`[^`\n]+`|https?:\/\/[^\s)>"']+|(?:[A-Za-z]:\\|\/(?:[A-Za-z0-9._-]+\/)+)[A-Za-z0-9._\\/#:-]+)/g;

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

function hasProxyEnv() {
  for (const key of [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
  ]) {
    if (process.env[key]?.trim()) return true;
  }
  return false;
}

function parseIpv4Octets(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isPrivateOrReservedIpv4(octets) {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/4 multicast + reserved
  return false;
}

function expandIpv6(rawIp) {
  const ip = String(rawIp || '').toLowerCase();
  const zoneIdx = ip.indexOf('%');
  const cleaned = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  if (cleaned.includes('.')) {
    const lastColon = cleaned.lastIndexOf(':');
    if (lastColon < 0) return null;
    const v4 = parseIpv4Octets(cleaned.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    return expandIpv6(`${cleaned.slice(0, lastColon)}:${hi}:${lo}`);
  }
  const halves = cleaned.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (full.length !== 8) return null;
  const groups = full.map((g) => parseInt(g, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function isPrivateOrReservedIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const octets = parseIpv4Octets(ip);
    return octets ? isPrivateOrReservedIpv4(octets) : true;
  }
  if (family === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;
    const allZeroPrefix = groups.slice(0, 5).every((g) => g === 0);
    // Unspecified (::) and loopback (::1)
    if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
      return true;
    }
    // IPv4-mapped IPv6 (::ffff:a.b.c.d / ::ffff:xxxx:xxxx)
    if (allZeroPrefix && groups[5] === 0xffff) {
      const octets = [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ];
      return isPrivateOrReservedIpv4(octets);
    }
    // fc00::/7 unique local
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 link-local
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 multicast
    if ((groups[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

export function validateOpenAIBaseUrl(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str) {
    throw new ValidationError('Base URL 不能为空');
  }
  if (str.length > 512) {
    throw new ValidationError('Base URL 过长（最多 512 字符）');
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    throw new ValidationError('Base URL 格式无效');
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError('Base URL 不允许包含用户名或密码');
  }
  if (parsed.search || parsed.hash) {
    throw new ValidationError('Base URL 不允许包含查询参数或锚点');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError('Base URL 仅支持 http:// 或 https://');
  }

  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!bareHost) {
    throw new ValidationError('Base URL 缺少主机名');
  }
  const isLoopback =
    bareHost === '127.0.0.1' || bareHost === 'localhost' || bareHost === '::1';

  if (!isLoopback) {
    if (parsed.protocol !== 'https:') {
      throw new ValidationError(
        '远端 API 仅允许使用 https://（本机 127.0.0.1 / localhost 可使用 http://）',
      );
    }
    if (
      bareHost.endsWith('.localhost') ||
      bareHost.endsWith('.local') ||
      bareHost.endsWith('.internal')
    ) {
      throw new ValidationError(`已拦截内网保留域名：${bareHost}`);
    }
    if (net.isIP(bareHost) && isPrivateOrReservedIp(bareHost)) {
      throw new ValidationError(`已拦截内网或保留 IP 地址：${bareHost}`);
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.origin}${cleanPath}`;
  return {
    normalizedUrl,
    origin: parsed.origin,
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    bareHost,
    port: parsed.port,
    isLoopback,
  };
}

async function assertRemoteDnsSafe(bareHost) {
  if (net.isIP(bareHost)) {
    if (isPrivateOrReservedIp(bareHost)) {
      throw new ValidationError(`已拦截内网或保留 IP 地址：${bareHost}`);
    }
    return;
  }
  if (hasProxyEnv()) {
    return;
  }
  let records;
  try {
    records = await dns.lookup(bareHost, { all: true });
  } catch (err) {
    throw new Error(`DNS 解析失败（${bareHost}）：${err?.message || String(err)}`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new ValidationError(`已拦截解析到内网/保留地址的域名：${bareHost}`);
    }
  }
}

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

export function stripReasoningTags(rawText) {
  let text = String(rawText || '');
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  text = text.replace(/<think>[\s\S]*$/gi, '');
  text = text.replace(/<\/think>/gi, '');
  text = text.trim();
  const fenceMatch = text.match(/^```[^\n]*\r?\n([\s\S]*?)\r?\n```$/);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  return text;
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
      'User-Agent': USER_AGENT,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Translation provider HTTP ${res.status}`);
  }
  return await res.json();
}

function loopbackHttpRequestJson(targetUrl, { method = 'GET', headers = {}, body = null, timeoutMs }) {
  const parsed = new URL(targetUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : 80;
  const reqPath = `${parsed.pathname}${parsed.search}`;
  const reqHeaders = { ...headers };
  if (body !== null) {
    reqHeaders['Content-Length'] = String(Buffer.byteLength(body, 'utf-8'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = http.request(
      {
        hostname: host,
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          finish(new Error(`本机接口返回重定向 HTTP ${res.statusCode}，已拒绝跟随`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy();
            finish(new Error('接口响应体积超过限制'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            finish(new Error(`OpenAI 兼容接口 HTTP ${res.statusCode}`));
            return;
          }
          try {
            finish(null, JSON.parse(text));
          } catch {
            finish(new Error('接口返回了无效的 JSON 响应'));
          }
        });
        res.on('error', (err) => {
          finish(new Error(`接口响应读取失败：${err?.message || String(err)}`));
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`));
    });
    req.on('error', (err) => {
      finish(new Error(`无法连接本机接口：${err?.message || String(err)}`));
    });
    if (body !== null) req.write(body);
    req.end();
  });
}

async function readFetchTextLimited(res) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf-8') > MAX_RESPONSE_BYTES) {
      throw new Error('接口响应体积超过限制');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('接口响应体积超过限制');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function requestOpenAIJson(validated, suffixPath, { method = 'GET', apiKey = '', payload = null, timeoutMs = DEFAULT_OPENAI_TIMEOUT_MS } = {}) {
  const targetUrl = `${validated.normalizedUrl}${suffixPath}`;
  const headers = {
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  let body = null;
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }

  // Bypass NODE_USE_ENV_PROXY=1 for loopback HTTP requests (Ollama / LM Studio)
  if (validated.isLoopback && validated.protocol === 'http:') {
    return await loopbackHttpRequestJson(targetUrl, { method, headers, body, timeoutMs });
  }

  if (!validated.isLoopback) {
    await assertRemoteDnsSafe(validated.bareHost);
  }

  let res;
  try {
    res = await fetch(targetUrl, {
      method,
      headers,
      body: body ?? undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`);
    }
    throw new Error(`无法连接 API 接口：${err?.message || String(err)}`);
  }

  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`OpenAI 兼容接口 HTTP ${res.status}`);
  }
  const text = await readFetchTextLimited(res);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('接口返回了无效的 JSON 响应');
  }
}

function buildTargetLanguageLabel(targetLang) {
  const lower = String(targetLang || 'zh-CN').toLowerCase();
  if (lower.startsWith('zh')) return 'Simplified Chinese';
  return targetLang || 'Simplified Chinese';
}

async function translateViaOpenAI(text, targetLang, { validated, model, apiKey, timeoutMs, tokenPrefix }) {
  const chunks = splitChunks(text, OPENAI_CHUNK_MAX);
  const langLabel = buildTargetLanguageLabel(targetLang);
  const placeholderHint = `${tokenPrefix}0ZZ`;
  const results = [];

  for (const chunk of chunks) {
    if (!chunk.text.trim()) {
      results.push(chunk.text + chunk.sep);
      continue;
    }
    const payload = {
      model,
      temperature: 0.1,
      stream: false,
      messages: [
        {
          role: 'system',
          content: `You are a concise technical translator. Translate the user text into ${langLabel}. Keep placeholders like ${placeholderHint} completely unchanged (no spaces or edits). Preserve paragraph breaks. Output only the translated text.`,
        },
        {
          role: 'user',
          content: chunk.text,
        },
      ],
    };
    const data = await requestOpenAIJson(validated, '/chat/completions', {
      method: 'POST',
      apiKey,
      payload,
      timeoutMs,
    });
    const rawContent = data?.choices?.[0]?.message?.content;
    if (typeof rawContent !== 'string') {
      throw new Error('OpenAI 兼容接口返回格式异常（缺少 choices[0].message.content）');
    }
    const cleaned = stripReasoningTags(rawContent);
    if (!cleaned) {
      throw new Error('LLM 返回了空译文');
    }
    results.push(cleaned + chunk.sep);
  }
  return results.join('');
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

function makeCacheKey(engineTag, targetLang, text) {
  // Keep v1.1.0 cache key format compatible for the free engine
  const payload =
    engineTag === 'free' ? `${targetLang}\0${text}` : `${engineTag}\0${targetLang}\0${text}`;
  return crypto
    .createHash('sha256')
    .update(payload, 'utf-8')
    .digest('hex')
    .slice(0, 24);
}

function clampTimeoutMs(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return DEFAULT_OPENAI_TIMEOUT_MS;
  return Math.min(MAX_OPENAI_TIMEOUT_MS, Math.max(MIN_OPENAI_TIMEOUT_MS, Math.round(num)));
}

function maskApiKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function createDefaultConfig() {
  return {
    engine: 'free',
    openai: {
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      model: '',
      apiKey: '',
      timeoutMs: DEFAULT_OPENAI_TIMEOUT_MS,
      fallbackToFree: false,
    },
  };
}

export function createTranslator({ cachePath, configPath } = {}) {
  const entries = new Map();
  let cacheLoaded = false;
  let flushTimer = null;

  let config = createDefaultConfig();
  let configLoaded = false;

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
            entries.set(k, {
              text: v.text,
              provider: v.provider,
              ...(typeof v.model === 'string' ? { model: v.model } : {}),
            });
          }
        }
      }
    } catch {}
  }

  function loadConfigOnce() {
    if (configLoaded) return;
    configLoaded = true;
    if (!configPath) return;
    try {
      if (!fs.existsSync(configPath)) return;
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;

      const engine = parsed.engine === 'openai' ? 'openai' : 'free';
      const rawOpenAI =
        parsed.openai && typeof parsed.openai === 'object' ? parsed.openai : {};
      let baseUrl = DEFAULT_OPENAI_BASE_URL;
      if (typeof rawOpenAI.baseUrl === 'string' && rawOpenAI.baseUrl.trim()) {
        try {
          baseUrl = validateOpenAIBaseUrl(rawOpenAI.baseUrl).normalizedUrl;
        } catch {
          baseUrl = DEFAULT_OPENAI_BASE_URL;
        }
      }
      const model =
        typeof rawOpenAI.model === 'string' ? rawOpenAI.model.trim().slice(0, 160) : '';
      const apiKey =
        typeof rawOpenAI.apiKey === 'string' ? rawOpenAI.apiKey.trim().slice(0, 512) : '';
      const timeoutMs = clampTimeoutMs(rawOpenAI.timeoutMs);
      const fallbackToFree = Boolean(rawOpenAI.fallbackToFree);

      config = {
        engine,
        openai: { baseUrl, model, apiKey, timeoutMs, fallbackToFree },
      };
    } catch {
      config = createDefaultConfig();
    }
  }

  function saveConfigToDisk() {
    if (!configPath) return;
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${configPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', 'utf-8');
    fs.renameSync(tmpPath, configPath);
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {}
  }

  function getPublicConfig() {
    loadConfigOnce();
    let isLoopback = true;
    try {
      isLoopback = validateOpenAIBaseUrl(config.openai.baseUrl).isLoopback;
    } catch {
      isLoopback = false;
    }
    return {
      engine: config.engine,
      openai: {
        baseUrl: config.openai.baseUrl,
        model: config.openai.model,
        timeoutMs: config.openai.timeoutMs,
        fallbackToFree: config.openai.fallbackToFree,
        hasApiKey: Boolean(config.openai.apiKey),
        apiKeyMask: maskApiKey(config.openai.apiKey),
        isLoopback,
      },
      presets: OPENAI_PRESETS,
    };
  }

  function updateConfig(patch) {
    loadConfigOnce();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new ValidationError('配置内容格式无效');
    }
    const engine = patch.engine === 'openai' ? 'openai' : patch.engine === 'free' ? 'free' : null;
    if (!engine) {
      throw new ValidationError('未知的翻译引擎（仅支持 free 或 openai）');
    }
    const rawOpenAI =
      patch.openai && typeof patch.openai === 'object' && !Array.isArray(patch.openai)
        ? patch.openai
        : {};

    const rawBaseUrl =
      typeof rawOpenAI.baseUrl === 'string' && rawOpenAI.baseUrl.trim()
        ? rawOpenAI.baseUrl
        : config.openai.baseUrl;
    const validated = validateOpenAIBaseUrl(rawBaseUrl);

    const prevOrigin = (() => {
      try {
        return validateOpenAIBaseUrl(config.openai.baseUrl).origin;
      } catch {
        return '';
      }
    })();

    const model =
      rawOpenAI.model !== undefined
        ? String(rawOpenAI.model || '').trim()
        : config.openai.model;
    if (model.length > 160) {
      throw new ValidationError('模型名称过长（最多 160 字符）');
    }
    if (engine === 'openai' && !model) {
      throw new ValidationError('请先填写或拉取模型名称');
    }

    let apiKey = config.openai.apiKey;
    if (rawOpenAI.clearApiKey === true) {
      apiKey = '';
    } else if (typeof rawOpenAI.apiKey === 'string' && rawOpenAI.apiKey.trim()) {
      const candidate = rawOpenAI.apiKey.trim();
      if (candidate.length > 512) {
        throw new ValidationError('API Key 过长');
      }
      apiKey = candidate;
    } else if (validated.origin !== prevOrigin) {
      // Never carry a saved API key over to a different origin
      apiKey = '';
    }

    if (engine === 'openai' && !validated.isLoopback && !apiKey) {
      throw new ValidationError('远端 API 需要填写 API Key（本机 127.0.0.1 / localhost 可留空）');
    }

    const timeoutMs =
      rawOpenAI.timeoutMs !== undefined
        ? clampTimeoutMs(rawOpenAI.timeoutMs)
        : config.openai.timeoutMs;
    const fallbackToFree =
      rawOpenAI.fallbackToFree !== undefined
        ? Boolean(rawOpenAI.fallbackToFree)
        : config.openai.fallbackToFree;

    config = {
      engine,
      openai: {
        baseUrl: validated.normalizedUrl,
        model,
        apiKey,
        timeoutMs,
        fallbackToFree,
      },
    };
    saveConfigToDisk();
    return getPublicConfig();
  }

  async function testOpenAIConfig(draft = {}) {
    loadConfigOnce();
    const raw = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : {};
    const action = raw.action === 'models' ? 'models' : 'translate';
    const rawBaseUrl =
      typeof raw.baseUrl === 'string' && raw.baseUrl.trim()
        ? raw.baseUrl
        : config.openai.baseUrl;
    const validated = validateOpenAIBaseUrl(rawBaseUrl);

    const savedOrigin = (() => {
      try {
        return validateOpenAIBaseUrl(config.openai.baseUrl).origin;
      } catch {
        return '';
      }
    })();

    let effectiveApiKey = '';
    if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
      effectiveApiKey = raw.apiKey.trim();
    } else if (raw.clearApiKey !== true && validated.origin === savedOrigin) {
      effectiveApiKey = config.openai.apiKey;
    }

    if (!validated.isLoopback && !effectiveApiKey) {
      throw new ValidationError('远端 API 需要填写 API Key（本机 127.0.0.1 / localhost 可留空）');
    }

    const timeoutMs =
      raw.timeoutMs !== undefined ? clampTimeoutMs(raw.timeoutMs) : config.openai.timeoutMs;
    const draftModel =
      typeof raw.model === 'string' ? raw.model.trim().slice(0, 160) : '';

    let models = [];
    let modelsError = null;
    try {
      const modelsData = await requestOpenAIJson(validated, '/models', {
        method: 'GET',
        apiKey: effectiveApiKey,
        timeoutMs: Math.min(timeoutMs, 10000),
      });
      if (Array.isArray(modelsData?.data)) {
        const seen = new Set();
        for (const item of modelsData.data) {
          const id = typeof item?.id === 'string' ? item.id.trim() : '';
          if (id && !seen.has(id)) {
            seen.add(id);
            models.push(id);
            if (models.length >= MAX_MODEL_LIST) break;
          }
        }
      }
    } catch (err) {
      modelsError = err;
    }

    if (action === 'models') {
      if (modelsError) throw modelsError;
      return {
        isLoopback: validated.isLoopback,
        baseUrl: validated.normalizedUrl,
        models,
      };
    }

    const preferredAutoModel =
      models.find((m) => !/embed/i.test(m)) || models[0] || '';
    const testedModel = draftModel || config.openai.model || preferredAutoModel;
    if (!testedModel) {
      if (modelsError) throw modelsError;
      return {
        isLoopback: validated.isLoopback,
        baseUrl: validated.normalizedUrl,
        models,
        testedModel: '',
        sampleTranslation: '',
        latencyMs: 0,
        note: '已连通接口，请选择一个模型后再测试翻译。',
      };
    }

    const sampleSource = 'Inspecting `server.mjs` configuration before applying the patch.';
    const { masked, spans, tokenPrefix } = maskProtectedSpans(sampleSource);
    const t0 = Date.now();
    const rawTranslated = await translateViaOpenAI(masked, 'zh-CN', {
      validated,
      model: testedModel,
      apiKey: effectiveApiKey,
      timeoutMs,
      tokenPrefix,
    });
    const latencyMs = Date.now() - t0;
    const sampleTranslation = restoreProtectedSpans(rawTranslated, spans, tokenPrefix).trim();

    return {
      isLoopback: validated.isLoopback,
      baseUrl: validated.normalizedUrl,
      models,
      testedModel,
      latencyMs,
      sampleTranslation,
    };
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

  async function translateWithFreeProviders(masked, spans, tokenPrefix, lang, freeKey) {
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
        entries.set(freeKey, { text: restored, provider: p.id });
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

  async function translateText(inputText, targetLang = 'zh-CN') {
    const text = String(inputText || '').trim();
    const lang = String(targetLang || 'zh-CN').trim() || 'zh-CN';
    if (!text) {
      return { translated: '', provider: 'native', cached: false, skipped: true };
    }
    if (lang.toLowerCase().startsWith('zh') && isMostlyChinese(text)) {
      return { translated: text, provider: 'native', cached: false, skipped: true };
    }

    loadConfigOnce();
    loadCacheOnce();

    const useOpenAI = config.engine === 'openai' && Boolean(config.openai.model);
    const engineTag = useOpenAI ? `openai:${config.openai.model}` : 'free';
    const key = makeCacheKey(engineTag, lang, text);
    const hit = entries.get(key);
    if (hit) {
      // Refresh insertion order for LRU behavior
      entries.delete(key);
      entries.set(key, hit);
      return {
        translated: hit.text,
        provider: hit.provider,
        ...(hit.model ? { model: hit.model } : {}),
        cached: true,
        skipped: false,
      };
    }

    const { masked, spans, tokenPrefix } = maskProtectedSpans(text);
    const freeKey = makeCacheKey('free', lang, text);

    if (useOpenAI) {
      try {
        const validated = validateOpenAIBaseUrl(config.openai.baseUrl);
        if (!validated.isLoopback && !config.openai.apiKey) {
          throw new ValidationError('远端 API 缺少 API Key');
        }
        const rawTranslated = await translateViaOpenAI(masked, lang, {
          validated,
          model: config.openai.model,
          apiKey: config.openai.apiKey,
          timeoutMs: config.openai.timeoutMs,
          tokenPrefix,
        });
        const restored = restoreProtectedSpans(rawTranslated, spans, tokenPrefix).trim();
        if (!restored) {
          throw new Error('LLM 返回了空译文');
        }
        entries.set(key, {
          text: restored,
          provider: 'openai',
          model: config.openai.model,
        });
        trimCache();
        flushToDisk();
        return {
          translated: restored,
          provider: 'openai',
          model: config.openai.model,
          cached: false,
          skipped: false,
        };
      } catch (err) {
        if (!config.openai.fallbackToFree) {
          throw new Error(`本地/自定义 LLM 翻译失败：${err?.message || String(err)}`);
        }
        const fallbackHit = entries.get(freeKey);
        if (fallbackHit) {
          entries.delete(freeKey);
          entries.set(freeKey, fallbackHit);
          return {
            translated: fallbackHit.text,
            provider: fallbackHit.provider,
            cached: true,
            skipped: false,
            fallback: true,
          };
        }
        const freeRes = await translateWithFreeProviders(masked, spans, tokenPrefix, lang, freeKey);
        return { ...freeRes, fallback: true };
      }
    }

    return await translateWithFreeProviders(masked, spans, tokenPrefix, lang, freeKey);
  }

  return {
    translateText,
    scheduleFlush,
    getPublicConfig,
    updateConfig,
    testOpenAIConfig,
  };
}
