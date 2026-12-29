(() => {
  'use strict';

  const params = new URLSearchParams(window.location.search);
  const TOKEN = (params.get('token') || '').trim();
  const POLL_ACTIVE_MS = 1000;
  const POLL_HIDDEN_MS = 4000;
  const REQUEST_TIMEOUT_MS = 8000;
  const TRANSLATE_TIMEOUT_MS = 15000;
  const TRANSLATE_CONCURRENCY = 2;
  const LIVE_WINDOW_MS = 30000;

  const THEME_MODES = ['auto', 'dark', 'light'];
  const THEME_LABELS = { auto: '自动', dark: '深色', light: '浅色' };
  const TRANSLATE_MODES = ['off', 'bilingual', 'zh'];
  const TRANSLATE_LABELS = { off: '原文', bilingual: '双语', zh: '译文' };

  const state = {
    selectedId: 'auto',
    resolvedId: null,
    activeId: null,
    fingerprint: '',
    conversations: [],
    data: null,
    paused: false,
    onlyThinking: true,
    autoScroll: true,
    search: '',
    allCollapsed: false,
    collapsedSteps: new Set(),
    pollTimer: null,
    inFlight: false,
    toastTimer: null,
    theme: 'auto',
    translateMode: 'off',
    translationCache: new Map(),
    translateQueue: [],
    translateInFlight: 0,
  };

  const els = {
    statusDot: document.getElementById('statusDot'),
    statusText: document.getElementById('statusText'),
    translateBtn: document.getElementById('translateBtn'),
    pauseBtn: document.getElementById('pauseBtn'),
    themeBtn: document.getElementById('themeBtn'),
    conversationSelect: document.getElementById('conversationSelect'),
    refreshBtn: document.getElementById('refreshBtn'),
    searchInput: document.getElementById('searchInput'),
    onlyThinkingToggle: document.getElementById('onlyThinkingToggle'),
    autoScrollToggle: document.getElementById('autoScrollToggle'),
    expandAllBtn: document.getElementById('expandAllBtn'),
    statsBar: document.getElementById('statsBar'),
    timeline: document.getElementById('timeline'),
    scrollBottomBtn: document.getElementById('scrollBottomBtn'),
    toast: document.getElementById('toast'),
  };

  function readPref(key, fallback) {
    try {
      const val = localStorage.getItem(`thought-monitor:${key}`);
      return val === null ? fallback : val;
    } catch {
      return fallback;
    }
  }

  function writePref(key, val) {
    try {
      localStorage.setItem(`thought-monitor:${key}`, String(val));
    } catch {}
  }

  function applyTheme(mode, persist = true) {
    const next = THEME_MODES.includes(mode) ? mode : 'auto';
    state.theme = next;
    document.documentElement.setAttribute('data-theme', next);
    els.themeBtn.textContent = THEME_LABELS[next];
    if (persist) writePref('theme', next);
  }

  function applyTranslateMode(mode, persist = true) {
    const next = TRANSLATE_MODES.includes(mode) ? mode : 'off';
    state.translateMode = next;
    els.translateBtn.textContent = TRANSLATE_LABELS[next];
    els.translateBtn.classList.toggle('active', next !== 'off');
    if (persist) writePref('translateMode', next);
  }

  function textHash(str) {
    let h1 = 0xdeadbeef ^ str.length;
    let h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${(h2 >>> 0).toString(16)}_${(h1 >>> 0).toString(16)}_${str.length}`;
  }

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 1800);
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('zh-CN', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function formatRelativeTime(ms) {
    if (!Number.isFinite(ms)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return `${diffSec}s前`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h前`;
    return `${Math.floor(diffHr / 24)}d前`;
  }

  function formatModelLabel(raw) {
    if (!raw) return '';
    const m = raw.toLowerCase();
    const parts = [];
    if (m.includes('neon')) parts.push('Neon');
    else if (m.includes('hydrogen')) parts.push('Hydrogen');
    else if (m.includes('carbon')) parts.push('Carbon');
    else if (m.includes('helium')) parts.push('Helium');
    else if (m.includes('orchestrator')) parts.push('Orchestrator');
    else return raw;
    if (m.includes('xhigh')) parts.push('Extra');
    else if (m.includes('high')) parts.push('High');
    else if (m.includes('medium')) parts.push('Medium');
    else if (m.includes('low')) parts.push('Low');
    return parts.join(' ');
  }

  function setStatus(kind, text) {
    els.statusDot.className = `status-dot ${kind}`;
    els.statusText.textContent = text;
  }

  async function apiFetch(pathname) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers = {};
      if (TOKEN) headers['X-Sidecar-Token'] = TOKEN;
      const res = await fetch(pathname, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}${errText ? ': ' + errText : ''}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function apiPost(pathname, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TRANSLATE_TIMEOUT_MS);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (TOKEN) headers['X-Sidecar-Token'] = TOKEN;
      const res = await fetch(pathname, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: controller.signal,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || data.ok !== true) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  function renderParagraphs(container, text, kw) {
    const paragraphs = String(text || '').split(/\n{2,}/);
    for (const para of paragraphs) {
      const p = document.createElement('p');
      const lines = para.split('\n');
      lines.forEach((line, i) => {
        if (i > 0) p.appendChild(document.createElement('br'));
        appendHighlightedText(p, line, kw);
      });
      container.appendChild(p);
    }
  }

  function enqueueTranslations(steps) {
    if (state.translateMode === 'off') return;
    // Prioritize newest steps first so latest reasoning translates immediately
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const text = steps[i].thinking;
      if (!text) continue;
      const key = textHash(text);
      if (state.translationCache.has(key)) continue;
      state.translationCache.set(key, { status: 'pending' });
      state.translateQueue.push({ key, text });
    }
    pumpTranslateQueue();
  }

  function pumpTranslateQueue() {
    while (
      state.translateMode !== 'off' &&
      state.translateInFlight < TRANSLATE_CONCURRENCY &&
      state.translateQueue.length > 0
    ) {
      const task = state.translateQueue.shift();
      state.translateInFlight += 1;
      apiPost('/api/translate', { text: task.text, targetLang: 'zh-CN' })
        .then((res) => {
          state.translationCache.set(task.key, {
            status: 'done',
            text: res.translated || task.text,
            skipped: Boolean(res.skipped),
            provider: res.provider || 'gtx',
          });
        })
        .catch((err) => {
          state.translationCache.set(task.key, {
            status: 'error',
            error: err?.message || '翻译失败',
          });
        })
        .finally(() => {
          state.translateInFlight -= 1;
          renderTimeline();
          pumpTranslateQueue();
        });
    }
  }

  function appendHighlightedText(container, text, keyword) {
    if (!keyword) {
      container.textContent = text;
      return;
    }
    const lowerText = text.toLowerCase();
    const lowerKw = keyword.toLowerCase();
    let cursor = 0;
    while (cursor < text.length) {
      const idx = lowerText.indexOf(lowerKw, cursor);
      if (idx === -1) {
        container.appendChild(document.createTextNode(text.slice(cursor)));
        break;
      }
      if (idx > cursor) {
        container.appendChild(document.createTextNode(text.slice(cursor, idx)));
      }
      const mark = document.createElement('mark');
      mark.textContent = text.slice(idx, idx + keyword.length);
      container.appendChild(mark);
      cursor = idx + keyword.length;
    }
  }

  function isNearBottom() {
    const el = els.timeline;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 64;
  }

  function scrollToBottom(force = false) {
    if (force || state.autoScroll) {
      els.timeline.scrollTop = els.timeline.scrollHeight;
      els.scrollBottomBtn.hidden = true;
    }
  }

  function updateConversationsSelect() {
    const select = els.conversationSelect;
    const prevValue = state.selectedId;
    select.textContent = '';

    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    const activeConv = state.conversations.find((c) => c.id === state.activeId);
    autoOpt.textContent = activeConv
      ? `自动跟随最新 (${activeConv.title.slice(0, 22)})`
      : '自动跟随最新会话';
    select.appendChild(autoOpt);

    for (const conv of state.conversations) {
      const opt = document.createElement('option');
      opt.value = conv.id;
      const rel = formatRelativeTime(conv.mtimeMs);
      opt.textContent = `[${rel} · ${conv.thoughtCount}思] ${conv.title.slice(0, 32)}`;
      select.appendChild(opt);
    }

    const hasPrev =
      prevValue === 'auto' || state.conversations.some((c) => c.id === prevValue);
    select.value = hasPrev ? prevValue : 'auto';
  }

  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {}
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    document.body.removeChild(ta);
    return ok;
  }

  function renderTimeline() {
    const data = state.data;
    const timeline = els.timeline;
    const wasNearBottom = isNearBottom();

    timeline.textContent = '';

    if (!data || !Array.isArray(data.turns) || data.turns.length === 0) {
      els.statsBar.hidden = true;
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '暂无可显示的会话记录。';
      timeline.appendChild(empty);
      return;
    }

    const kw = state.search.trim();
    const kwLower = kw.toLowerCase();
    let visibleStepCount = 0;
    const stepsToTranslate = [];

    for (const turn of data.turns) {
      const matchedSteps = [];
      for (const step of turn.steps || []) {
        if (state.onlyThinking && !step.hasThinking) continue;
        if (kwLower) {
          const cachedTr = step.hasThinking
            ? state.translationCache.get(textHash(step.thinking))
            : null;
          const inThinking = (step.thinking || '').toLowerCase().includes(kwLower);
          const inTranslation = Boolean(
            cachedTr?.status === 'done' &&
              (cachedTr.text || '').toLowerCase().includes(kwLower),
          );
          const inTools = (step.toolCalls || []).some(
            (tc) =>
              (tc.name || '').toLowerCase().includes(kwLower) ||
              (tc.preview || '').toLowerCase().includes(kwLower),
          );
          const inContent = (step.contentPreview || '')
            .toLowerCase()
            .includes(kwLower);
          if (!inThinking && !inTranslation && !inTools && !inContent) continue;
        }
        matchedSteps.push(step);
      }

      if (matchedSteps.length === 0) continue;

      const group = document.createElement('section');
      group.className = 'turn-group';

      const turnHeader = document.createElement('div');
      turnHeader.className = 'turn-header';

      const turnMeta = document.createElement('div');
      turnMeta.className = 'turn-meta';
      const badge = document.createElement('span');
      badge.className = 'turn-badge';
      badge.textContent = turn.turnIndex > 0 ? `第 ${turn.turnIndex} 轮` : '前置步骤';
      turnMeta.appendChild(badge);

      const timeStr = formatTime(turn.createdAt);
      if (timeStr) {
        const t = document.createElement('span');
        t.textContent = timeStr;
        turnMeta.appendChild(t);
      }

      const countSpan = document.createElement('span');
      countSpan.className = 'turn-count';
      countSpan.textContent = `${matchedSteps.length} 步`;
      turnMeta.appendChild(countSpan);
      turnHeader.appendChild(turnMeta);

      if (turn.userText) {
        const userEl = document.createElement('div');
        userEl.className = 'turn-user-text';
        userEl.textContent = turn.userText;
        turnHeader.appendChild(userEl);
      }

      group.appendChild(turnHeader);

      for (const step of matchedSteps) {
        visibleStepCount += 1;
        const cardKey = `${data.resolvedId}:${step.stepIndex}`;
        const card = document.createElement('article');
        card.className = 'step-card';
        if (!step.hasThinking) card.classList.add('no-thinking');
        if (state.collapsedSteps.has(cardKey)) card.classList.add('collapsed');

        const header = document.createElement('div');
        header.className = 'step-header';
        header.addEventListener('click', (e) => {
          if (e.target.closest('.copy-btn')) return;
          if (state.collapsedSteps.has(cardKey)) {
            state.collapsedSteps.delete(cardKey);
            card.classList.remove('collapsed');
          } else {
            state.collapsedSteps.add(cardKey);
            card.classList.add('collapsed');
          }
        });

        const chevron = document.createElement('span');
        chevron.className = 'step-chevron';
        chevron.textContent = '▾';
        header.appendChild(chevron);

        const idxEl = document.createElement('span');
        idxEl.className = 'step-index';
        idxEl.textContent = `#${step.stepIndex}`;
        header.appendChild(idxEl);

        const modelLabel = formatModelLabel(step.model);
        if (modelLabel) {
          const mEl = document.createElement('span');
          mEl.className = 'model-badge';
          mEl.textContent = modelLabel;
          header.appendChild(mEl);
        }

        const stepTime = formatTime(step.createdAt);
        if (stepTime) {
          const stEl = document.createElement('span');
          stEl.className = 'step-time';
          stEl.textContent = stepTime;
          header.appendChild(stEl);
        }

        if (step.tokens && step.tokens.output > 0) {
          const tkEl = document.createElement('span');
          tkEl.className = 'token-badge';
          tkEl.textContent = `${step.tokens.output} tok`;
          header.appendChild(tkEl);
        }

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'copy-btn';
        copyBtn.textContent = '复制纠偏';
        copyBtn.addEventListener('click', async () => {
          const trEntry =
            state.translateMode !== 'off' && step.hasThinking
              ? state.translationCache.get(textHash(step.thinking))
              : null;
          const baseText =
            trEntry?.status === 'done' && trEntry.text
              ? trEntry.text
              : step.thinking || step.contentPreview || '';
          const summary = baseText
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 60);
          const snippet = summary
            ? `关于第 #${step.stepIndex} 步的思路（「${summary}${summary.length >= 60 ? '…' : ''}」），方向略有偏差，请调整为：`
            : `关于第 #${step.stepIndex} 步的执行方向，请调整为：`;
          const ok = await copyText(snippet);
          showToast(ok ? '已复制纠偏模板' : '复制失败，请手动复制');
        });
        header.appendChild(copyBtn);
        card.appendChild(header);

        const body = document.createElement('div');
        body.className = 'step-body';
        if (step.hasThinking) {
          const trKey = textHash(step.thinking);
          const trEntry =
            state.translateMode !== 'off' ? state.translationCache.get(trKey) : null;
          if (state.translateMode !== 'off' && !trEntry) {
            stepsToTranslate.push(step);
          }

          if (state.translateMode === 'off') {
            renderParagraphs(body, step.thinking, kw);
          } else if (trEntry?.status === 'done') {
            if (trEntry.skipped || state.translateMode === 'zh') {
              const zhBox = document.createElement('div');
              zhBox.className = 'step-translation';
              renderParagraphs(zhBox, trEntry.text, kw);
              body.appendChild(zhBox);
            } else {
              const zhBox = document.createElement('div');
              zhBox.className = 'step-translation';
              renderParagraphs(zhBox, trEntry.text, kw);
              body.appendChild(zhBox);
              const origBox = document.createElement('div');
              origBox.className = 'step-original-muted';
              renderParagraphs(origBox, step.thinking, kw);
              body.appendChild(origBox);
            }
          } else {
            const statusRow = document.createElement('div');
            statusRow.className = 'translate-status';
            if (trEntry?.status === 'error') {
              const errLabel = document.createElement('span');
              errLabel.textContent = '翻译失败';
              errLabel.title = trEntry.error || '';
              statusRow.appendChild(errLabel);
              const retryBtn = document.createElement('button');
              retryBtn.type = 'button';
              retryBtn.className = 'translate-retry';
              retryBtn.textContent = '重试';
              retryBtn.addEventListener('click', () => {
                state.translationCache.delete(trKey);
                enqueueTranslations([step]);
                renderTimeline();
              });
              statusRow.appendChild(retryBtn);
            } else {
              const pendingLabel = document.createElement('span');
              pendingLabel.textContent = '正在翻译…';
              statusRow.appendChild(pendingLabel);
            }
            body.appendChild(statusRow);
            renderParagraphs(body, step.thinking, kw);
          }
        } else {
          const muted = document.createElement('div');
          muted.className = 'step-muted';
          muted.textContent = step.contentPreview
            ? `无思考摘要 · 输出：${step.contentPreview}`
            : '该步骤无思考摘要记录';
          body.appendChild(muted);
        }
        card.appendChild(body);

        if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) {
          const toolsEl = document.createElement('div');
          toolsEl.className = 'step-tools';
          for (const tc of step.toolCalls) {
            const pill = document.createElement('span');
            pill.className = 'tool-pill';
            const n = document.createElement('span');
            n.className = 'tool-name';
            appendHighlightedText(n, tc.name, kw);
            pill.appendChild(n);
            if (tc.preview) {
              const p = document.createElement('span');
              appendHighlightedText(p, tc.preview, kw);
              pill.appendChild(p);
            }
            toolsEl.appendChild(pill);
          }
          card.appendChild(toolsEl);
        }

        group.appendChild(card);
      }

      timeline.appendChild(group);
    }

    if (visibleStepCount === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = kw
        ? `没有找到包含「${kw}」的步骤。`
        : '当前筛选条件下没有可显示的思考步骤。';
      timeline.appendChild(empty);
    }

    els.statsBar.hidden = false;
    const latestModelText = formatModelLabel(data.latestModel);
    els.statsBar.textContent = `思考 ${data.thoughtCount} / 共 ${data.stepCount} 步 · 显示 ${visibleStepCount} 步${latestModelText ? ' · ' + latestModelText : ''}`;

    if (stepsToTranslate.length > 0) {
      enqueueTranslations(stepsToTranslate);
    }

    if (state.autoScroll && wasNearBottom) {
      requestAnimationFrame(() => scrollToBottom(true));
    } else if (!wasNearBottom && state.data) {
      els.scrollBottomBtn.hidden = false;
    }
  }

  function refreshLiveBadge() {
    if (state.paused) {
      setStatus('paused', '已暂停');
      return;
    }
    const mtimeMs = state.data?.mtimeMs || 0;
    if (!mtimeMs) {
      setStatus('idle', '等待会话');
      return;
    }
    const isLive = Date.now() - mtimeMs < LIVE_WINDOW_MS;
    if (isLive) {
      setStatus('live', '实时监控');
    } else {
      setStatus('idle', `空闲 · ${formatRelativeTime(mtimeMs)}`);
    }
  }

  async function pollOnce(force = false) {
    if (state.inFlight) return;
    if (state.paused && !force) return;
    state.inFlight = true;
    try {
      const convResp = await apiFetch('/api/conversations');
      if (convResp && convResp.ok) {
        state.conversations = Array.isArray(convResp.conversations)
          ? convResp.conversations
          : [];
        state.activeId = convResp.activeId || null;
        updateConversationsSelect();
      }

      const targetId = state.selectedId || 'auto';
      const fpParam = force ? '' : state.fingerprint;
      const qs = new URLSearchParams({ id: targetId });
      if (fpParam) qs.set('fingerprint', fpParam);

      const trResp = await apiFetch(`/api/transcript?${qs.toString()}`);
      if (trResp && trResp.ok) {
        if (trResp.resolvedId !== state.resolvedId) {
          state.collapsedSteps.clear();
          state.allCollapsed = false;
          els.expandAllBtn.textContent = '折叠全部';
        }
        state.resolvedId = trResp.resolvedId;
        state.activeId = trResp.activeId || state.activeId;
        state.fingerprint = trResp.fingerprint || '';
        if (!trResp.unchanged) {
          state.data = trResp;
          renderTimeline();
        }
        refreshLiveBadge();
      }
    } catch (err) {
      setStatus('error', '连接异常');
      if (!state.data) {
        els.timeline.textContent = '';
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = `无法读取本地思维链：${err?.message || err}`;
        els.timeline.appendChild(empty);
      }
    } finally {
      state.inFlight = false;
    }
  }

  function scheduleNextPoll() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    const delay = document.hidden ? POLL_HIDDEN_MS : POLL_ACTIVE_MS;
    state.pollTimer = setTimeout(async () => {
      if (!state.paused) {
        await pollOnce(false);
      }
      scheduleNextPoll();
    }, delay);
  }

  // Event bindings
  els.translateBtn.addEventListener('click', () => {
    const idx = TRANSLATE_MODES.indexOf(state.translateMode);
    const next = TRANSLATE_MODES[(idx + 1) % TRANSLATE_MODES.length];
    applyTranslateMode(next);
    if (next === 'off') {
      state.translateQueue = [];
    }
    renderTimeline();
  });

  els.pauseBtn.addEventListener('click', () => {
    state.paused = !state.paused;
    els.pauseBtn.textContent = state.paused ? '继续' : '暂停';
    els.pauseBtn.classList.toggle('active', state.paused);
    refreshLiveBadge();
    if (!state.paused) {
      void pollOnce(false);
    }
  });

  els.themeBtn.addEventListener('click', () => {
    const idx = THEME_MODES.indexOf(state.theme);
    const next = THEME_MODES[(idx + 1) % THEME_MODES.length];
    applyTheme(next);
  });

  els.refreshBtn.addEventListener('click', () => {
    void pollOnce(true);
  });

  els.conversationSelect.addEventListener('change', () => {
    state.selectedId = els.conversationSelect.value || 'auto';
    state.fingerprint = '';
    void pollOnce(true);
  });

  els.searchInput.addEventListener('input', () => {
    state.search = els.searchInput.value;
    renderTimeline();
  });

  els.onlyThinkingToggle.addEventListener('change', () => {
    state.onlyThinking = els.onlyThinkingToggle.checked;
    writePref('onlyThinking', state.onlyThinking ? '1' : '0');
    renderTimeline();
  });

  els.autoScrollToggle.addEventListener('change', () => {
    state.autoScroll = els.autoScrollToggle.checked;
    writePref('autoScroll', state.autoScroll ? '1' : '0');
    if (state.autoScroll) {
      scrollToBottom(true);
    }
  });

  els.expandAllBtn.addEventListener('click', () => {
    if (!state.data) return;
    state.allCollapsed = !state.allCollapsed;
    state.collapsedSteps.clear();
    if (state.allCollapsed) {
      for (const turn of state.data.turns || []) {
        for (const step of turn.steps || []) {
          state.collapsedSteps.add(`${state.data.resolvedId}:${step.stepIndex}`);
        }
      }
    }
    els.expandAllBtn.textContent = state.allCollapsed ? '展开全部' : '折叠全部';
    renderTimeline();
  });

  els.timeline.addEventListener('scroll', () => {
    const near = isNearBottom();
    if (near) {
      els.scrollBottomBtn.hidden = true;
    } else if (state.autoScroll) {
      state.autoScroll = false;
      els.autoScrollToggle.checked = false;
      writePref('autoScroll', '0');
      els.scrollBottomBtn.hidden = false;
    }
  });

  els.scrollBottomBtn.addEventListener('click', () => {
    state.autoScroll = true;
    els.autoScrollToggle.checked = true;
    writePref('autoScroll', '1');
    scrollToBottom(true);
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.paused) {
      void pollOnce(false);
    }
    scheduleNextPoll();
  });

  // Initialize preferences (allow optional URL query overrides without mutating saved prefs)
  const queryTheme = params.get('theme');
  const queryTranslate = params.get('translate');
  if (THEME_MODES.includes(queryTheme)) {
    applyTheme(queryTheme, false);
  } else {
    applyTheme(readPref('theme', 'auto'));
  }
  if (TRANSLATE_MODES.includes(queryTranslate)) {
    applyTranslateMode(queryTranslate, false);
  } else {
    applyTranslateMode(readPref('translateMode', 'off'));
  }
  state.onlyThinking = readPref('onlyThinking', '1') !== '0';
  els.onlyThinkingToggle.checked = state.onlyThinking;
  state.autoScroll = readPref('autoScroll', '1') !== '0';
  els.autoScrollToggle.checked = state.autoScroll;

  void pollOnce(true).then(() => {
    requestAnimationFrame(() => scrollToBottom(true));
  });
  scheduleNextPoll();
})();
