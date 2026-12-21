// Captura Completa Local — service worker (Manifest V3, ES module).
// Fluxo: clique no ícone -> injeta content.js -> rola a página em etapas ->
// captureVisibleTab por quadro -> grava Blobs no IndexedDB -> abre viewer.html?id=...
// Nenhuma requisição de rede é feita. Nenhum dado sai do navegador.

import { putCapture, pruneCaptures } from './lib/db.js';

const MAX_FRAMES = 80;          // teto para páginas com rolagem infinita
const MIN_CAPTURE_GAP_MS = 550; // Chrome limita captureVisibleTab a ~2 chamadas/s
const LOCK_KEY = 'captureInProgress';

const BLOCKED_PATTERNS = [
  /^chrome:\/\//i,
  /^chrome-untrusted:\/\//i,
  /^devtools:\/\//i,
  /^edge:\/\//i,
  /^about:/i,
  /^view-source:/i,
  /^chrome-extension:\/\//i,
  /^https:\/\/chromewebstore\.google\.com\//i,
  /^https:\/\/chrome\.google\.com\/webstore/i,
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function newId() {
  return `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
}

function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(head)?.[1] || 'image/png';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function setBadge(text, color = '#2563eb') {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
  } catch { /* ignore */ }
}

async function exec(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args, world: 'ISOLATED' });
  return res?.result;
}

let lastCaptureAt = 0;
async function captureFrame(windowId) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = MIN_CAPTURE_GAP_MS - (Date.now() - lastCaptureAt);
    if (wait > 0) await sleep(wait);
    try {
      const url = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      lastCaptureAt = Date.now();
      return url;
    } catch (err) {
      lastCaptureAt = Date.now();
      const msg = String(err?.message || err);
      if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(msg) && attempt < 3) {
        await sleep(1000);
        continue;
      }
      throw err;
    }
  }
  throw new Error('Limite de capturas por segundo excedido.');
}

async function assertStillActive(tabId) {
  const t = await chrome.tabs.get(tabId);
  if (!t.active) throw new Error('A aba deixou de estar ativa durante a captura. Mantenha a aba em primeiro plano e tente de novo.');
}

async function openViewer(id, openerTab) {
  const url = chrome.runtime.getURL(`viewer.html?id=${encodeURIComponent(id)}`);
  await chrome.tabs.create({
    url,
    index: openerTab ? openerTab.index + 1 : undefined,
    openerTabId: openerTab?.id,
  });
}

/** Página bloqueada para scripts (PDF nativo, etc.): tenta ao menos a área visível. */
async function visibleOnlyFallback(tab, reason) {
  try {
    const dataUrl = await captureFrame(tab.windowId);
    const blob = dataUrlToBlob(dataUrl);
    const bmp = await createImageBitmap(blob);
    const dpr = 1;
    const record = {
      id: newId(),
      createdAt: Date.now(),
      status: 'ok',
      meta: {
        title: tab.title || '',
        hostname: safeHostname(tab.url),
        viewportWidth: bmp.width / dpr,
        viewportHeight: bmp.height / dpr,
        fullHeight: bmp.height / dpr,
        devicePixelRatio: dpr,
      },
      frames: [{ y: 0, blob }],
      warnings: [`Captura apenas da área visível: ${reason}`],
      markdown: null,
      markdownError: 'esta página não aceita scripts de extensão, então o texto não pôde ser lido.',
    };
    bmp.close();
    await putCapture(record);
    return record.id;
  } catch (err) {
    return saveError(tab, `${reason} A área visível também não pôde ser capturada (${err?.message || err}).`);
  }
}

function safeHostname(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

async function saveError(tab, message) {
  const record = {
    id: newId(),
    createdAt: Date.now(),
    status: 'error',
    error: message,
    meta: { title: tab?.title || '', hostname: safeHostname(tab?.url) },
    frames: [],
    warnings: [],
  };
  await putCapture(record);
  return record.id;
}

/** Converte o conteúdo principal da página em Markdown. Falha aqui não derruba a captura. */
async function extractMarkdown(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/markdown.js'] });
    const res = await exec(tabId, () => globalThis.__CCL_MD__.toMarkdown());
    if (!res?.markdown) return { markdown: null, markdownError: 'o conversor não devolveu texto.' };
    return { markdown: res.markdown, markdownError: null };
  } catch (err) {
    console.warn('[Captura Completa Local] Markdown indisponível:', err);
    return { markdown: null, markdownError: String(err?.message || err) };
  }
}

async function fullPageCapture(tab) {
  const tabId = tab.id;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });

  const meta = await exec(tabId, () => globalThis.__CCL__.prepare());
  if (!meta) throw new Error('Não foi possível medir a página.');

  const frames = [];
  const warnings = [];
  let y = 0;
  let fullHeight = meta.fullHeight;
  let viewportHeight = meta.viewportHeight;

  try {
    for (let i = 0; i < MAX_FRAMES; i++) {
      await assertStillActive(tabId);
      const pos = await exec(tabId, (yy, idx) => globalThis.__CCL__.scrollTo(yy, idx), [y, i]);
      fullHeight = Math.max(fullHeight, pos.fullHeight);
      viewportHeight = pos.viewportHeight;

      const pct = Math.min(99, Math.round(((pos.scrollY + viewportHeight) / fullHeight) * 100));
      setBadge(`${pct}%`);

      const dataUrl = await captureFrame(tab.windowId);
      frames.push({ y: pos.scrollY, blob: dataUrlToBlob(dataUrl) });

      const reachedEnd = pos.scrollY + viewportHeight >= pos.fullHeight - 1;
      const stuck = i > 0 && pos.scrollY <= frames[frames.length - 2].y;
      if (reachedEnd || stuck) break;
      if (i === MAX_FRAMES - 1) {
        warnings.push(`Página muito longa: captura limitada a ${MAX_FRAMES} telas.`);
      }
      y = pos.scrollY + viewportHeight;
    }
  } finally {
    await exec(tabId, () => globalThis.__CCL__ && globalThis.__CCL__.restore()).catch(() => {});
  }

  // Depois do restore (elementos fixed visíveis de novo e lazy-load já carregado pela rolagem).
  const { markdown, markdownError } = await extractMarkdown(tabId);

  const last = frames[frames.length - 1];
  const capturedHeight = Math.min(fullHeight, last.y + viewportHeight);

  if (frames.length === 1 && fullHeight > viewportHeight + 1) {
    warnings.push('A página não rolou (provável rolagem interna em um contêiner). Foi capturada apenas a área visível.');
  }

  const record = {
    id: newId(),
    createdAt: Date.now(),
    status: 'ok',
    meta: { ...meta, fullHeight: capturedHeight, viewportHeight },
    frames,
    warnings,
    markdown,
    markdownError,
  };
  await putCapture(record);
  return record.id;
}

async function handleActionClick(tab) {
  const { [LOCK_KEY]: busy } = await chrome.storage.session.get(LOCK_KEY);
  if (busy && Date.now() - busy < 120000) return; // evita cliques duplos
  await chrome.storage.session.set({ [LOCK_KEY]: Date.now() });

  let id;
  try {
    await setBadge('…');
    pruneCaptures().catch(() => {});
    const url = tab.url || '';

    if (BLOCKED_PATTERNS.some((re) => re.test(url))) {
      id = await saveError(tab, 'O Chrome não permite que extensões capturem esta página (páginas internas chrome://, about:, Chrome Web Store ou de outras extensões). Abra um site comum e tente novamente.');
    } else {
      try {
        id = await fullPageCapture(tab);
      } catch (err) {
        const msg = String(err?.message || err);
        if (/Cannot access a chrome|chrome:\/\/|chrome-extension:|edge:\/\/|extensions gallery|webstore/i.test(msg)) {
          id = await saveError(tab, 'O Chrome não permite que extensões capturem esta página (páginas internas chrome://, about:, Chrome Web Store ou de outras extensões). Abra um site comum e tente novamente.');
        } else if (/Cannot access|cannot be scripted|extensions gallery|Missing host permission|file:\/\//i.test(msg)
            || /\.pdf($|\?|#)/i.test(url)) {
          id = await visibleOnlyFallback(tab, 'esta página não aceita scripts de extensão (ex.: PDF nativo do Chrome ou arquivo local sem permissão).');
        } else {
          id = await saveError(tab, `Falha na captura: ${msg}`);
        }
      }
    }
    await openViewer(id, tab);
    await setBadge('');
  } catch (err) {
    console.error('[Captura Completa Local]', err);
    await setBadge('ERR', '#dc2626');
    setTimeout(() => setBadge(''), 4000);
  } finally {
    await chrome.storage.session.remove(LOCK_KEY);
  }
}

chrome.action.onClicked.addListener(handleActionClick);
