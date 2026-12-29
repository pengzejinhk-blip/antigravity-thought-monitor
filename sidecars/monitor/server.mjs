import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTranslator } from './translate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = '127.0.0.1';
const DEFAULT_PORT = 18412;
const SERVER_VERSION = '1.2.0';
const CONV_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

const FALLBACK_PRELOAD_JS = `(function() {
  let currentWorkspaceUris = [];
  let hasInitialWorkspace = false;
  const workspaceListeners = new Set();
  let resolveInitialWorkspace;
  const initialWorkspacePromise = new Promise((r) => { resolveInitialWorkspace = r; });

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent && event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'workspace-change') {
      const payload = msg.payload || {};
      currentWorkspaceUris = Array.isArray(payload.workspaceUris) ? [...payload.workspaceUris] : [];
      hasInitialWorkspace = true;
      resolveInitialWorkspace();
      for (const fn of workspaceListeners) {
        try { fn([...currentWorkspaceUris]); } catch {}
      }
    }
  });

  window.sidecar = window.sidecar || {
    async getWorkspaceUris() {
      if (window.parent === window) return [];
      await Promise.race([initialWorkspacePromise, new Promise((r) => setTimeout(r, 400))]);
      return [...currentWorkspaceUris];
    },
    onWorkspaceChange(listener) {
      if (typeof listener !== 'function') return () => {};
      workspaceListeners.add(listener);
      if (hasInitialWorkspace) {
        queueMicrotask(() => {
          if (workspaceListeners.has(listener)) listener([...currentWorkspaceUris]);
        });
      }
      return () => { workspaceListeners.delete(listener); };
    }
  };
})();`;

let cachedPreloadJs = null;
function loadPreloadJs() {
  if (cachedPreloadJs !== null) return cachedPreloadJs;
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim()
      ? path.join(
          process.env.ANTIGRAVITY_APP_DATA_DIR.trim(),
          'lib',
          'node_modules',
          'sidecar_sdk',
          'preload.js',
        )
      : '',
    path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'lib',
      'node_modules',
      'sidecar_sdk',
      'preload.js',
    ),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const content = fs.readFileSync(candidate, 'utf-8');
        if (content.trim()) {
          cachedPreloadJs = content;
          return cachedPreloadJs;
        }
      }
    } catch {}
  }
  cachedPreloadJs = FALLBACK_PRELOAD_JS;
  return cachedPreloadJs;
}

function getCliArg(prefix) {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length).trim();
    }
  }
  return undefined;
}

function resolvePort() {
  const cli = getCliArg('--port=');
  if (cli !== undefined) {
    const n = Number(cli);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const envPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '');
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  return DEFAULT_PORT;
}

function resolveAuthToken() {
  const cli = getCliArg('--token=');
  if (cli !== undefined) return cli;
  return (
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
    process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
    process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ??
    ''
  ).trim();
}

function resolveBrainDir() {
  const cli = getCliArg('--brain-dir=');
  if (cli) return path.resolve(cli);
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appDataDir, 'brain');
}

function safeTokenEquals(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader) return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
}

function isAllowedLoopbackOrigin(originHeader) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(
    originHeader.trim(),
  );
}

function extractPresentedToken(req, urlObj) {
  const hdr =
    typeof req.headers['x-sidecar-token'] === 'string'
      ? req.headers['x-sidecar-token'].trim()
      : '';
  if (hdr) return hdr;
  const auth =
    typeof req.headers.authorization === 'string'
      ? req.headers.authorization.trim()
      : '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  return (urlObj.searchParams.get('token') || '').trim();
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function extractUserRequestText(raw) {
  if (typeof raw !== 'string') return '';
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const text = match ? match[1] : raw;
  return text.replace(/\s+/g, ' ').trim();
}

function truncateText(str, maxLen) {
  if (typeof str !== 'string') return '';
  const trimmed = str.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return trimmed.slice(0, maxLen) + '…';
}

function unwrapArgValue(val) {
  if (typeof val !== 'string') {
    if (val === null || val === undefined) return '';
    return String(val);
  }
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
      return JSON.stringify(parsed);
    } catch {}
  }
  return trimmed;
}

const TOOL_PREVIEW_KEYS = [
  'focus',
  'toolSummary',
  'Path',
  'query',
  'CommandLine',
  'Action',
  'Description',
  'Message',
  'Role',
  'Url',
];

function formatToolCall(tc) {
  const name = typeof tc?.name === 'string' ? tc.name : 'unknown';
  const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
  let preview = '';
  for (const key of TOOL_PREVIEW_KEYS) {
    if (Object.prototype.hasOwnProperty.call(args, key)) {
      const val = unwrapArgValue(args[key]).replace(/\s+/g, ' ').trim();
      if (val) {
        preview = val;
        break;
      }
    }
  }
  if (!preview) {
    for (const [key, rawVal] of Object.entries(args)) {
      const val = unwrapArgValue(rawVal).replace(/\s+/g, ' ').trim();
      if (val) {
        preview = `${key}: ${val}`;
        break;
      }
    }
  }
  return {
    name,
    preview: truncateText(preview, 100),
  };
}

function transcriptPathFor(brainDir, id) {
  return path.join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
}

function parseTranscriptFile(filePath, id, mtimeMs, size) {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split(/\r?\n/);
  const turns = [];
  let currentTurn = null;
  let turnCounter = 0;
  let thoughtCount = 0;
  let stepCount = 0;
  let latestModel = '';
  let title = '';

  const ensureTurn = (fallbackStepIndex, fallbackCreatedAt) => {
    if (!currentTurn) {
      currentTurn = {
        turnIndex: turnCounter,
        stepIndex: fallbackStepIndex ?? 0,
        createdAt: fallbackCreatedAt || '',
        userText: '',
        steps: [],
      };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  for (const line of lines) {
    if (!line || !line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'USER_INPUT') {
      const userText = extractUserRequestText(obj.content);
      if (!title && userText) {
        title = truncateText(userText, 80);
      }
      turnCounter += 1;
      currentTurn = {
        turnIndex: turnCounter,
        stepIndex: Number.isFinite(obj.step_index) ? obj.step_index : 0,
        createdAt: typeof obj.created_at === 'string' ? obj.created_at : '',
        userText: truncateText(userText, 240),
        steps: [],
      };
      turns.push(currentTurn);
      continue;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      const thinking = typeof obj.thinking === 'string' ? obj.thinking.trim() : '';
      const hasThinking = thinking.length > 0;
      const model = typeof obj.model === 'string' ? obj.model : '';
      if (model) latestModel = model;
      const toolCalls = Array.isArray(obj.tool_calls)
        ? obj.tool_calls.map(formatToolCall)
        : [];
      const contentText =
        typeof obj.content === 'string' ? obj.content.replace(/\s+/g, ' ').trim() : '';
      const step = {
        stepIndex: Number.isFinite(obj.step_index) ? obj.step_index : 0,
        createdAt: typeof obj.created_at === 'string' ? obj.created_at : '',
        model,
        status: typeof obj.status === 'string' ? obj.status : '',
        thinking,
        hasThinking,
        toolCalls,
        contentPreview: truncateText(contentText, 160),
        tokens: {
          input: Number.isFinite(obj.input_tokens) ? obj.input_tokens : 0,
          cacheRead: Number.isFinite(obj.cache_read_tokens)
            ? obj.cache_read_tokens
            : 0,
          output: Number.isFinite(obj.output_tokens) ? obj.output_tokens : 0,
        },
      };
      const turn = ensureTurn(step.stepIndex, step.createdAt);
      turn.steps.push(step);
      stepCount += 1;
      if (hasThinking) thoughtCount += 1;
    }
  }

  return {
    id,
    title: title || id.slice(0, 12),
    mtimeMs,
    size,
    fingerprint: `${id}:${Math.floor(mtimeMs)}:${size}`,
    thoughtCount,
    stepCount,
    latestModel,
    turns,
  };
}

function main() {
  const port = resolvePort();
  let listeningPort = port || DEFAULT_PORT;
  const token = resolveAuthToken();
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.gemini', 'antigravity');
  const brainDir = resolveBrainDir();
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'thought-monitor');
  const translator = createTranslator({
    cachePath: path.join(pluginDataDir, 'translate-cache.json'),
    configPath: path.join(pluginDataDir, 'translate-config.json'),
  });

  // LRU-like caches keyed by conversation id
  const metaCache = new Map();
  const transcriptCache = new Map();
  const assetCache = new Map();

  function readAssetCached(filename) {
    const full = path.join(__dirname, filename);
    const st = fs.statSync(full);
    const hit = assetCache.get(filename);
    if (hit && hit.mtimeMs === st.mtimeMs) {
      return hit.buf;
    }
    const buf = fs.readFileSync(full);
    assetCache.set(filename, { mtimeMs: st.mtimeMs, buf });
    return buf;
  }

  function isAuthorized(req, urlObj) {
    if (!token) return true;
    const presented = extractPresentedToken(req, urlObj);
    return safeTokenEquals(presented, token);
  }

  function listConversationFiles() {
    let entries;
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!CONV_ID_RE.test(entry.name)) continue;
      const fp = transcriptPathFor(brainDir, entry.name);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) continue;
        items.push({
          id: entry.name,
          filePath: fp,
          mtimeMs: st.mtimeMs,
          size: st.size,
          fingerprint: `${entry.name}:${Math.floor(st.mtimeMs)}:${st.size}`,
        });
      } catch {}
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items;
  }

  function getParsedTranscript(item) {
    const cached = transcriptCache.get(item.id);
    if (cached && cached.fingerprint === item.fingerprint) {
      return cached;
    }
    const parsed = parseTranscriptFile(item.filePath, item.id, item.mtimeMs, item.size);
    transcriptCache.set(item.id, parsed);
    if (transcriptCache.size > 12) {
      const oldestKey = transcriptCache.keys().next().value;
      if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
    }
    metaCache.set(item.id, {
      id: parsed.id,
      title: parsed.title,
      mtimeMs: parsed.mtimeMs,
      size: parsed.size,
      fingerprint: parsed.fingerprint,
      thoughtCount: parsed.thoughtCount,
      stepCount: parsed.stepCount,
      latestModel: parsed.latestModel,
    });
    return parsed;
  }

  function getConversationMeta(item) {
    const cached = metaCache.get(item.id);
    if (cached && cached.fingerprint === item.fingerprint) {
      return cached;
    }
    const parsed = getParsedTranscript(item);
    return {
      id: parsed.id,
      title: parsed.title,
      mtimeMs: parsed.mtimeMs,
      size: parsed.size,
      fingerprint: parsed.fingerprint,
      thoughtCount: parsed.thoughtCount,
      stepCount: parsed.stepCount,
      latestModel: parsed.latestModel,
    };
  }

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'forbidden_host' });
      return;
    }

    const origin =
      typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (origin) {
      if (isAllowedLoopbackOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, X-Sidecar-Token, Authorization',
        );
      } else if (req.method === 'OPTIONS') {
        sendJson(res, 403, { error: 'forbidden_origin' });
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(
      req.url || '/',
      `http://${BIND_HOST}:${listeningPort}`,
    );
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, version: SERVER_VERSION });
        return;
      }

      if (req.method === 'GET' && pathname === '/preload.js') {
        const script = loadPreloadJs();
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(script);
        return;
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/ui.html')) {
        const buf = readAssetCached('ui.html');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(buf.byteLength),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': UI_CSP,
        });
        res.end(buf);
        return;
      }

      if (req.method === 'GET' && pathname === '/app.js') {
        const buf = readAssetCached('app.js');
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': String(buf.byteLength),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(buf);
        return;
      }

      if (req.method === 'GET' && pathname === '/styles.css') {
        const buf = readAssetCached('styles.css');
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': String(buf.byteLength),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(buf);
        return;
      }

      if (pathname.startsWith('/api/')) {
        if (!isAuthorized(req, urlObj)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/api/conversations') {
        const files = listConversationFiles();
        const conversations = [];
        for (const item of files.slice(0, 50)) {
          try {
            conversations.push(getConversationMeta(item));
          } catch {}
        }
        sendJson(res, 200, {
          ok: true,
          activeId: conversations[0]?.id || null,
          conversations,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/transcript') {
        const requestedId = (urlObj.searchParams.get('id') || 'auto').trim();
        const prevFingerprint = (urlObj.searchParams.get('fingerprint') || '').trim();
        const files = listConversationFiles();
        const activeId = files[0]?.id || null;

        let target = null;
        if (!requestedId || requestedId === 'auto') {
          target = files[0] || null;
        } else {
          if (!CONV_ID_RE.test(requestedId)) {
            sendJson(res, 400, { error: 'invalid_conversation_id' });
            return;
          }
          target = files.find((f) => f.id === requestedId) || null;
          if (!target) {
            const fp = transcriptPathFor(brainDir, requestedId);
            try {
              const st = fs.statSync(fp);
              if (st.isFile()) {
                target = {
                  id: requestedId,
                  filePath: fp,
                  mtimeMs: st.mtimeMs,
                  size: st.size,
                  fingerprint: `${requestedId}:${Math.floor(st.mtimeMs)}:${st.size}`,
                };
              }
            } catch {}
          }
        }

        if (!target) {
          sendJson(res, 404, { error: 'conversation_not_found', activeId });
          return;
        }

        if (prevFingerprint && prevFingerprint === target.fingerprint) {
          sendJson(res, 200, {
            ok: true,
            unchanged: true,
            resolvedId: target.id,
            activeId,
            fingerprint: target.fingerprint,
            mtimeMs: target.mtimeMs,
            size: target.size,
          });
          return;
        }

        const parsed = getParsedTranscript(target);
        sendJson(res, 200, {
          ok: true,
          unchanged: false,
          resolvedId: parsed.id,
          activeId,
          title: parsed.title,
          fingerprint: parsed.fingerprint,
          mtimeMs: parsed.mtimeMs,
          size: parsed.size,
          thoughtCount: parsed.thoughtCount,
          stepCount: parsed.stepCount,
          latestModel: parsed.latestModel,
          turns: parsed.turns,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/translate/config') {
        sendJson(res, 200, { ok: true, config: translator.getPublicConfig() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate/config') {
        let body;
        try {
          body = await readJsonBody(req, 64 * 1024);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'invalid_body' });
          return;
        }
        try {
          const config = translator.updateConfig(body);
          sendJson(res, 200, { ok: true, config });
        } catch (err) {
          const status = err?.statusCode === 400 || err?.name === 'ValidationError' ? 400 : 500;
          sendJson(res, status, {
            ok: false,
            error: err?.message || 'config_update_failed',
          });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate/test') {
        let body;
        try {
          body = await readJsonBody(req, 64 * 1024);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'invalid_body' });
          return;
        }
        try {
          const result = await translator.testOpenAIConfig(body);
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err?.statusCode === 400 || err?.name === 'ValidationError' ? 400 : 502;
          sendJson(res, status, {
            ok: false,
            error: err?.message || 'connection_test_failed',
          });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/translate') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'invalid_body' });
          return;
        }
        const rawText = typeof body?.text === 'string' ? body.text : '';
        const text = rawText.trim();
        if (!text || rawText.length > 16000) {
          sendJson(res, 400, {
            ok: false,
            error: 'text must be a non-empty string up to 16000 characters',
          });
          return;
        }
        const targetLang =
          typeof body?.targetLang === 'string' && body.targetLang.trim()
            ? body.targetLang.trim()
            : 'zh-CN';
        try {
          const result = await translator.translateText(text, targetLang);
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 502, {
            ok: false,
            error: err?.message || 'translation_failed',
          });
        }
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err?.message || String(err) });
      }
    }
  });

  server.keepAliveTimeout = 5000;
  server.headersTimeout = 15000;

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('uncaughtException', (err) => {
    console.error('[thought-monitor] uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[thought-monitor] unhandledRejection:', reason);
  });

  server.on('error', (err) => {
    console.error('[thought-monitor] server error:', err);
    process.exit(1);
  });

  server.listen(port, BIND_HOST, () => {
    const addr = server.address();
    listeningPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(
      `[thought-monitor] listening on http://${BIND_HOST}:${listeningPort} (brainDir=${brainDir})`,
    );
  });
}

main();
