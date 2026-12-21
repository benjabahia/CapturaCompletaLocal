// Captura Completa Local — visualizador.
// Lê os quadros do IndexedDB, monta a imagem completa em um <canvas> e oferece
// três ações: PNG (copiar / baixar), PDF multipáginas (download automático) e
// Markdown do texto da página (copiar / baixar .md).

import { getCapture } from './lib/db.js';
import { buildFilename } from './lib/filename.js';
import { buildPdf } from './lib/pdf.js';

// Limites seguros de <canvas> no Chrome (dimensão e área).
const MAX_CANVAS_DIM = 32000;
const MAX_CANVAS_AREA = 250_000_000;

// PDF: A4 retrato, margens de 10 mm.
const A4 = { w: 595.28, h: 841.89 };
const MARGIN_PT = 28.35;
const JPEG_QUALITY = 0.92;

const $ = (id) => document.getElementById(id);
const ui = {
  title: $('page-title'),
  meta: $('page-meta'),
  warnings: $('warnings'),
  loading: $('loading'),
  error: $('error'),
  errorText: $('error-text'),
  preview: $('preview'),
  canvas: $('canvas'),
  btnPng: $('btn-png'),
  pngPanel: $('png-panel'),
  btnCopy: $('btn-copy'),
  btnDownloadPng: $('btn-download-png'),
  btnPdf: $('btn-pdf'),
  btnMd: $('btn-md'),
  mdPanel: $('md-panel'),
  btnCopyMd: $('btn-copy-md'),
  btnDownloadMd: $('btn-download-md'),
  mdInfo: $('md-info'),
  toast: $('toast'),
};

const state = {
  meta: null,
  pngBlobPromise: null,
  markdown: null,
};

// ---------- feedback ----------

let toastTimer;
function toast(message, kind = 'info', ms = 3200) {
  ui.toast.textContent = message;
  ui.toast.className = `toast${kind === 'ok' ? ' toast--ok' : kind === 'err' ? ' toast--err' : ''}`;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, ms);
}

function showError(message) {
  ui.loading.hidden = true;
  ui.preview.hidden = true;
  ui.error.hidden = false;
  ui.errorText.textContent = message;
  ui.title.textContent = 'Captura indisponível';
}

function showWarnings(list) {
  if (!list?.length) return;
  ui.warnings.replaceChildren(...list.map((w) => {
    const p = document.createElement('p');
    p.textContent = w;
    return p;
  }));
  ui.warnings.hidden = false;
}

// ---------- montagem ----------

async function stitch(record) {
  const { meta, frames } = record;
  const bitmaps = await Promise.all(frames.map((f) => createImageBitmap(f.blob)));
  try {
    const first = bitmaps[0];
    const pxPerCss = first.width / meta.viewportWidth; // inclui DPR e zoom da aba
    const fullW = first.width;
    const fullH = Math.max(first.height, Math.round(meta.fullHeight * pxPerCss));

    const k = Math.min(1, MAX_CANVAS_DIM / fullW, MAX_CANVAS_DIM / fullH, Math.sqrt(MAX_CANVAS_AREA / (fullW * fullH)));
    const W = Math.floor(fullW * k);
    const H = Math.floor(fullH * k);

    const canvas = ui.canvas;
    canvas.width = W;
    canvas.height = H;
    // willReadFrequently: o exportador de PDF lê pixels várias vezes (getImageData).
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';

    frames.forEach((f, i) => {
      const bmp = bitmaps[i];
      const dy = Math.round(f.y * pxPerCss * k);
      ctx.drawImage(bmp, 0, dy, Math.round(bmp.width * k), Math.round(bmp.height * k));
    });

    return { W, H, downscaled: k < 1, pxPerCss };
  } finally {
    bitmaps.forEach((b) => b.close());
  }
}

// ---------- PNG ----------

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Falha ao codificar a imagem.'))), type, quality);
  });
}

function getPngBlob() {
  if (!state.pngBlobPromise) {
    state.pngBlobPromise = canvasToBlob(ui.canvas, 'image/png').catch((err) => {
      state.pngBlobPromise = null;
      throw err;
    });
  }
  return state.pngBlobPromise;
}

async function copyPng() {
  try {
    if (!('ClipboardItem' in window) || !navigator.clipboard?.write) {
      throw new Error('API de área de transferência indisponível neste navegador.');
    }
    // A Promise dentro do ClipboardItem preserva o "gesto do usuário" enquanto o PNG é gerado.
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': getPngBlob() })]);
    toast('PNG copiado para a área de transferência.', 'ok');
  } catch (err) {
    const hint = /Document is not focused/i.test(String(err?.message)) ? ' Clique na página e tente de novo.' : '';
    toast(`Não foi possível copiar: ${err?.message || err}.${hint}`, 'err', 5000);
  }
}

async function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({ url, filename, saveAs: false, conflictAction: 'uniquify' });
    // Libera o blob quando o download terminar (ou após 2 minutos, por segurança).
    const release = () => { URL.revokeObjectURL(url); chrome.downloads.onChanged.removeListener(onChanged); };
    const onChanged = (delta) => {
      if (delta.id === id && delta.state && delta.state.current !== 'in_progress') release();
    };
    chrome.downloads.onChanged.addListener(onChanged);
    setTimeout(release, 120000);
    return id;
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function downloadPng() {
  const name = buildFilename(state.meta, 'png');
  try {
    toast('Preparando PNG…', 'info', 10000);
    await downloadBlob(await getPngBlob(), name);
    toast(`PNG salvo em Downloads: ${name}`, 'ok', 4500);
  } catch (err) {
    toast(`Falha ao baixar PNG: ${err?.message || err}`, 'err', 5000);
  }
}

// ---------- PDF ----------

/** Procura, perto do fim da fatia, uma linha "lisa" (fundo uniforme) para não cortar texto. */
function findCleanBreak(ctx, width, start, idealEnd, searchPx) {
  const from = Math.max(start + 1, idealEnd - searchPx);
  const h = idealEnd - from;
  if (h <= 0) return idealEnd;
  const step = Math.max(1, Math.floor(width / 400)); // amostra ~400 pixels por linha
  const data = ctx.getImageData(0, from, width, h).data;
  for (let row = h - 1; row >= 0; row--) {
    const base = row * width * 4;
    const r0 = data[base], g0 = data[base + 1], b0 = data[base + 2];
    let uniform = true;
    for (let x = step; x < width; x += step) {
      const i = base + x * 4;
      if (Math.abs(data[i] - r0) + Math.abs(data[i + 1] - g0) + Math.abs(data[i + 2] - b0) > 24) {
        uniform = false;
        break;
      }
    }
    if (uniform) return from + row + 1;
  }
  return idealEnd;
}

async function exportPdf() {
  const btn = ui.btnPdf;
  if (btn.classList.contains('is-busy')) return;
  btn.classList.add('is-busy');
  btn.disabled = true;
  const label = btn.textContent;

  try {
    const src = ui.canvas;
    const W = src.width;
    const H = src.height;
    const contentW = A4.w - 2 * MARGIN_PT;
    const contentH = A4.h - 2 * MARGIN_PT;
    let scale = contentW / W;                         // pontos por pixel
    let sliceIdeal = Math.floor(contentH / scale);    // pixels por página
    // Evita a "página-fantasma": se sobraria só uma faixa fina (até 8% de uma página)
    // no fim, reduz levemente a escala para tudo caber nas páginas anteriores.
    const fullPages = Math.floor(H / sliceIdeal);
    const leftover = H - fullPages * sliceIdeal;
    if (fullPages >= 1 && leftover > 0 && leftover <= sliceIdeal * 0.08) {
      sliceIdeal = Math.ceil(H / fullPages);
      scale = contentH / sliceIdeal;
    }
    const srcCtx = src.getContext('2d'); // reaproveita o contexto criado em stitch()

    const slice = document.createElement('canvas');
    const sctx = slice.getContext('2d', { alpha: false });

    const pages = [];
    let y = 0;
    while (y < H) {
      let end = Math.min(H, y + sliceIdeal);
      if (end < H) end = findCleanBreak(srcCtx, W, y, end, Math.floor(sliceIdeal * 0.12));
      const h = end - y;

      slice.width = W;
      slice.height = h;
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, W, h);
      sctx.drawImage(src, 0, y, W, h, 0, 0, W, h);

      const jpegBlob = await canvasToBlob(slice, 'image/jpeg', JPEG_QUALITY);
      pages.push({ jpeg: new Uint8Array(await jpegBlob.arrayBuffer()), width: W, height: h });

      y = end;
      btn.textContent = `PDF ${Math.round((y / H) * 100)}%`;
    }

    const pdf = buildPdf(pages, {
      pageWidthPt: A4.w,
      pageHeightPt: A4.h,
      marginPt: MARGIN_PT,
      scale,
      title: state.meta.title || state.meta.hostname || 'Captura',
    });
    const name = buildFilename(state.meta, 'pdf');
    await downloadBlob(pdf, name);
    toast(`PDF com ${pages.length} página${pages.length > 1 ? 's' : ''} salvo em Downloads: ${name}`, 'ok', 5000);
  } catch (err) {
    toast(`Falha ao gerar PDF: ${err?.message || err}`, 'err', 6000);
  } finally {
    btn.textContent = label;
    btn.disabled = false;
    btn.classList.remove('is-busy');
  }
}

// ---------- Markdown ----------

/** Estimativa grosseira: ~4 caracteres por token em textos latinos. */
function estimateTokens(text) {
  return Math.max(1, Math.round(text.length / 4));
}

function formatTokens(n) {
  return n >= 1000 ? `${(n / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil` : String(n);
}

async function copyMarkdown() {
  try {
    await navigator.clipboard.writeText(state.markdown);
    toast(`Markdown copiado (≈ ${formatTokens(estimateTokens(state.markdown))} tokens).`, 'ok');
  } catch (err) {
    const hint = /Document is not focused/i.test(String(err?.message)) ? ' Clique na página e tente de novo.' : '';
    toast(`Não foi possível copiar: ${err?.message || err}.${hint}`, 'err', 5000);
  }
}

async function downloadMarkdown() {
  const name = buildFilename(state.meta, 'md');
  try {
    await downloadBlob(new Blob([state.markdown], { type: 'text/markdown;charset=utf-8' }), name);
    toast(`Markdown salvo em Downloads: ${name}`, 'ok', 4500);
  } catch (err) {
    toast(`Falha ao baixar Markdown: ${err?.message || err}`, 'err', 5000);
  }
}

/** Explica por que a captura não tem Markdown. */
function markdownUnavailableReason(record) {
  if (!('markdown' in record)) {
    return 'Markdown indisponível: esta captura foi feita pela versão anterior da extensão. '
      + 'Em chrome://extensions, clique no ícone de recarregar (seta) da Captura Completa Local e capture de novo.';
  }
  if (record.markdownError) return `Markdown indisponível: ${record.markdownError}`;
  return 'Markdown indisponível para esta página (ela não aceita scripts de extensão).';
}

// ---------- interação ----------

const panels = {
  png: { btn: ui.btnPng, panel: ui.pngPanel, scope: '.action--png', first: ui.btnCopy },
  md: { btn: ui.btnMd, panel: ui.mdPanel, scope: '.action--md', first: ui.btnCopyMd },
};

function togglePanel(name, force) {
  const p = panels[name];
  const open = force ?? p.panel.hidden;
  if (open) for (const other of Object.keys(panels)) if (other !== name) togglePanel(other, false);
  p.panel.hidden = !open;
  p.btn.setAttribute('aria-expanded', String(open));
  if (open) {
    if (name === 'png') getPngBlob().catch(() => {}); // pré-gera o PNG em segundo plano
    p.first.focus();
  }
}

const closePanels = () => { togglePanel('png', false); togglePanel('md', false); };

function wireUi() {
  ui.btnPng.addEventListener('click', () => togglePanel('png'));
  ui.btnCopy.addEventListener('click', () => { copyPng(); });
  ui.btnDownloadPng.addEventListener('click', () => { closePanels(); downloadPng(); });
  ui.btnPdf.addEventListener('click', () => { closePanels(); exportPdf(); });
  ui.btnMd.addEventListener('click', () => togglePanel('md'));
  ui.btnCopyMd.addEventListener('click', () => { closePanels(); copyMarkdown(); });
  ui.btnDownloadMd.addEventListener('click', () => { closePanels(); downloadMarkdown(); });

  document.addEventListener('click', (e) => {
    for (const [name, p] of Object.entries(panels)) {
      if (!p.panel.hidden && !e.target.closest(p.scope)) togglePanel(name, false);
    }
  });

  document.addEventListener('keydown', (e) => {
    const open = Object.entries(panels).find(([, p]) => !p.panel.hidden);
    if (e.key === 'Escape' && open) { togglePanel(open[0], false); open[1].btn.focus(); return; }
    const isCopy = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c';
    if (isCopy && !ui.btnPng.disabled && !String(window.getSelection())) {
      e.preventDefault();
      copyPng();
    }
  });
}

// ---------- início ----------

function formatMeta(meta, dims, record) {
  const parts = [];
  if (meta.hostname) parts.push(meta.hostname);
  parts.push(`${dims.W.toLocaleString('pt-BR')} × ${dims.H.toLocaleString('pt-BR')} px`);
  parts.push(`${record.frames.length} tela${record.frames.length > 1 ? 's' : ''}`);
  parts.push(new Date(record.createdAt).toLocaleString('pt-BR'));
  return parts.join(' · ');
}

async function main() {
  wireUi();
  const id = new URLSearchParams(location.search).get('id');
  if (!id) return showError('Nenhuma captura informada. Clique no ícone da extensão em uma página para capturar.');

  let record;
  try {
    record = await getCapture(id);
  } catch (err) {
    return showError(`Erro ao ler a captura local: ${err?.message || err}`);
  }
  if (!record) return showError('Esta captura não existe mais (capturas locais são apagadas após 30 minutos). Faça uma nova captura.');
  if (record.status === 'error' || !record.frames?.length) {
    return showError(record.error || 'A captura não gerou imagens.');
  }

  state.meta = record.meta;
  const pageTitle = record.meta.title || record.meta.hostname || 'Captura';
  ui.title.textContent = pageTitle;
  ui.title.title = pageTitle;
  document.title = `Captura — ${pageTitle}`;

  try {
    const dims = await stitch(record);
    const warnings = [...(record.warnings || [])];
    if (!record.markdown) warnings.push(markdownUnavailableReason(record));
    if (dims.downscaled) warnings.push('A página é maior que o limite de um canvas do Chrome; a imagem foi reduzida proporcionalmente.');
    showWarnings(warnings);
    ui.meta.textContent = formatMeta(record.meta, dims, record);
    ui.loading.hidden = true;
    ui.preview.hidden = false;
    ui.btnPng.disabled = false;
    ui.btnPdf.disabled = false;
    if (record.markdown) {
      state.markdown = record.markdown;
      ui.btnMd.disabled = false;
      const lines = record.markdown.split('\n').length;
      ui.mdInfo.textContent = `${lines.toLocaleString('pt-BR')} linhas · ≈ ${formatTokens(estimateTokens(record.markdown))} tokens`;
    } else {
      ui.btnMd.title = markdownUnavailableReason(record);
    }
  } catch (err) {
    showError(`Falha ao montar a imagem: ${err?.message || err}`);
  }
}

main();
