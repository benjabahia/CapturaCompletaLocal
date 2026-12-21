// Captura Completa Local — conversor DOM -> Markdown.
// Injetado sob demanda (chrome.scripting, só após o clique), como script comum
// no "isolated world". Lê o texto visível do conteúdo principal da página e o
// devolve como Markdown, para colar em uma IA gastando poucos tokens.
// Nada é enviado para fora: o resultado vai só para o IndexedDB da extensão.
(() => {
  if (globalThis.__CCL_MD__) return; // já injetado nesta página

  // Elementos que nunca viram texto.
  const SKIP = new Set([
    'script', 'style', 'noscript', 'template', 'svg', 'math', 'canvas', 'iframe',
    'object', 'embed', 'video', 'audio', 'source', 'track', 'map',
    'select', 'textarea', 'button', 'dialog', 'head', 'meta', 'link', 'title',
  ]);
  // Partes de "moldura" do site (menus, rodapés, barras laterais).
  const CHROME_TAGS = new Set(['nav', 'footer', 'aside']);
  const CHROME_ROLES = new Set([
    'navigation', 'banner', 'contentinfo', 'complementary', 'search',
    'menu', 'menubar', 'toolbar', 'dialog', 'alertdialog', 'tablist',
  ]);
  const BLOCKS = new Set([
    'p', 'div', 'section', 'article', 'main', 'header', 'figure', 'form',
    'fieldset', 'address', 'details', 'center', 'hgroup', 'search', 'caption', 'figcaption',
  ]);

  let rootMode = 'body';

  const collapse = (s) => s.replace(/[ \t\r\n\f\u00a0]+/g, ' ');
  const oneLine = (s) => s.replace(/\s*\n+\s*/g, ' ').trim();
  const textLen = (el) => (el ? (el.innerText || '').trim().length : 0);

  function isHidden(el) {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return true;
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    if (cs.position === 'fixed') return true; // cabeçalhos fixos, banners, chats, modais
    return false;
  }

  function isSiteChrome(el, tag) {
    if (CHROME_TAGS.has(tag)) return true;
    const role = el.getAttribute('role');
    if (role && CHROME_ROLES.has(role)) return true;
    // <header> da página (não o de um artigo) só é moldura quando a raiz é o <body>.
    if (tag === 'header' && rootMode === 'body' && !el.closest('article, main, [role="main"]')) return true;
    return false;
  }

  function childNodesOf(el) {
    if (el.shadowRoot) return el.shadowRoot.childNodes; // web components (shadow DOM aberto)
    if (el.localName === 'slot') {
      const assigned = el.assignedNodes({ flatten: true });
      return assigned.length ? assigned : el.childNodes;
    }
    return el.childNodes;
  }

  function children(el, ctx) {
    let out = '';
    for (const n of childNodesOf(el)) out += convert(n, ctx);
    return out;
  }

  const inline = (el, ctx) => oneLine(children(el, ctx));
  const block = (s) => {
    const t = s.trim();
    return t ? `\n\n${t}\n\n` : '\n\n';
  };

  function wrap(el, ctx, mark) {
    const inner = children(el, ctx);
    const core = inner.trim();
    if (!core) return inner;
    if (ctx.pre) return inner;
    const lead = /^\s/.test(inner) ? ' ' : '';
    const trail = /\s$/.test(inner) ? ' ' : '';
    return `${lead}${mark}${oneLine(core)}${mark}${trail}`;
  }

  function codeLanguage(el) {
    const nodes = [el, el.querySelector('code'), el.parentElement];
    for (const n of nodes) {
      const cls = n?.className;
      if (typeof cls !== 'string') continue;
      const m = /(?:^|\s)(?:language|lang|highlight-source)-([\w+#.-]+)/.exec(cls);
      if (m) return m[1].toLowerCase();
    }
    return '';
  }

  function fence(text) {
    let ticks = '```';
    while (text.includes(ticks)) ticks += '`';
    return ticks;
  }

  function isSamePageAnchor(a) {
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#')) return true;
    try {
      const u = new URL(a.href);
      return u.hash && u.origin === location.origin && u.pathname === location.pathname && u.search === location.search;
    } catch { return false; }
  }

  function list(el, ctx) {
    const ordered = el.localName === 'ol';
    let n = ordered ? (parseInt(el.getAttribute('start'), 10) || 1) : 1;
    const lines = [];
    for (const li of el.children) {
      if (li.localName !== 'li') {
        const extra = convert(li, ctx).trim();
        if (extra) lines.push(extra);
        continue;
      }
      if (isHidden(li)) continue;
      const marker = ordered ? `${n++}.` : '-';
      lines.push(listItem(li, ctx, marker));
    }
    return lines.length ? block(lines.join('\n')) : '';
  }

  function listItem(li, ctx, marker) {
    const body = children(li, { ...ctx, depth: ctx.depth + 1 })
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n\s*\n/g, '\n') // item "apertado": uma linha por parágrafo
      .trim();
    const pad = ' '.repeat(marker.length + 1);
    return `${marker} ${body.split('\n').join(`\n${pad}`)}`;
  }

  function isLayoutTable(table) {
    if (table.getAttribute('role') === 'presentation' || table.getAttribute('role') === 'none') return true;
    return !!table.querySelector('table'); // tabela dentro de tabela: diagramação antiga
  }

  function table(el, ctx) {
    if (isLayoutTable(el)) return block(children(el, ctx));
    const rows = [...el.rows].filter((r) => !isHidden(r));
    if (!rows.length) return '';
    const cell = (c) => oneLine(children(c, { ...ctx, table: true })).replace(/\|/g, '\\|');
    const matrix = rows.map((r) => {
      const out = [];
      for (const c of r.cells) {
        out.push(cell(c));
        for (let i = 1; i < (c.colSpan || 1); i++) out.push('');
      }
      return out;
    });
    const width = Math.max(...matrix.map((r) => r.length));
    // Descarta colunas vazias e colunas repetidas (sites que duplicam células para o celular).
    const keep = [];
    for (let i = 0; i < width; i++) {
      const col = matrix.map((r) => r[i] ?? '');
      if (col.slice(1).every((v) => !v) && !col[0]) continue;
      if (keep.some((k) => matrix.every((r) => (r[k] ?? '') === (r[i] ?? '')))) continue;
      keep.push(i);
    }
    if (!keep.length) return '';
    for (let r = 0; r < matrix.length; r++) matrix[r] = keep.map((i) => matrix[r][i] ?? '');
    const cols = keep.length;
    const line = (r) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? '').join(' | ')} |`;
    const caption = el.caption ? `${inline(el.caption, ctx)}\n\n` : '';
    const [head, ...body] = matrix;
    return block(caption + [line(head), `|${' --- |'.repeat(cols)}`, ...body.map(line)].join('\n'));
  }

  function convert(node, ctx) {
    if (node.nodeType === Node.TEXT_NODE) {
      return ctx.pre ? node.nodeValue : collapse(node.nodeValue);
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const el = node;
    const tag = el.localName;
    if (SKIP.has(tag)) return '';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (type === 'checkbox') return el.checked ? '[x] ' : '[ ] ';
      return '';
    }
    if (isHidden(el) || isSiteChrome(el, tag)) return '';

    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const t = inline(el, ctx);
        return t ? `\n\n${'#'.repeat(Number(tag[1]))} ${t}\n\n` : '';
      }
      case 'br':
        return ctx.table ? ' ' : '\n';
      case 'hr':
        return '\n\n---\n\n';
      case 'strong': case 'b':
        return wrap(el, ctx, '**');
      case 'em': case 'i':
        return wrap(el, ctx, '_');
      case 'del': case 's': case 'strike':
        return wrap(el, ctx, '~~');
      case 'code': case 'kbd': case 'samp': {
        if (ctx.pre) return el.textContent;
        const t = collapse(el.textContent).trim();
        if (!t) return '';
        return t.includes('`') ? `\`\` ${t} \`\`` : `\`${t}\``;
      }
      case 'pre': {
        const text = el.textContent.replace(/\n+$/, '');
        if (!text.trim()) return '';
        if (ctx.table) return `\`${oneLine(text)}\``;
        const f = fence(text);
        return `\n\n${f}${codeLanguage(el)}\n${text}\n${f}\n\n`;
      }
      case 'a': {
        const t = inline(el, ctx).replace(/^#{1,6} /, ''); // título dentro de link (cartões)
        if (!t) return '';
        const href = el.href || '';
        if (!/^(https?|mailto|ftp):/i.test(href) || isSamePageAnchor(el)) return t;
        return t === href ? `<${href}>` : `[${t}](${href})`;
      }
      case 'img': {
        const alt = oneLine(el.getAttribute('alt') || '');
        if (!alt) return ''; // imagem decorativa: não gasta tokens
        const src = el.currentSrc || el.src || '';
        return /^https?:/i.test(src) ? `![${alt}](${src})` : `![${alt}]`;
      }
      case 'ul': case 'ol': case 'menu':
        return list(el, ctx);
      case 'li':
        return `\n${listItem(el, ctx, '-')}\n`;
      case 'blockquote': {
        const t = children(el, ctx).replace(/\n{3,}/g, '\n\n').trim();
        return t ? block(t.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n')) : '';
      }
      case 'table':
        return table(el, ctx);
      case 'dt':
        return `\n\n**${inline(el, ctx)}**\n`;
      case 'dd':
        return `\n${children(el, ctx).trim()}\n`;
      case 'summary':
        return block(`**${inline(el, ctx)}**`);
      default:
        if (ctx.table) return children(el, ctx);
        return BLOCKS.has(tag) || tag === 'dl' ? block(children(el, ctx)) : children(el, ctx);
    }
  }

  /** Raiz do conteúdo principal: <main>, um <article> dominante, ou o <body>. */
  function pickRoot() {
    const body = document.body;
    if (!body) return { root: document.documentElement, mode: 'body' };
    const total = textLen(body) || 1;

    let best = null;
    let bestLen = 0;
    for (const el of document.querySelectorAll('main, [role="main"]')) {
      const len = textLen(el);
      if (len > bestLen) { best = el; bestLen = len; }
    }
    if (best && bestLen >= total * 0.2) return { root: best, mode: 'main' };

    best = null;
    bestLen = 0;
    for (const el of document.querySelectorAll('article')) {
      const len = textLen(el);
      if (len > bestLen) { best = el; bestLen = len; }
    }
    if (best && bestLen >= total * 0.4) return { root: best, mode: 'article' };

    return { root: body, mode: 'body' };
  }

  /** Limpa o resultado fora dos blocos de código: espaços sobrando e linhas vazias em excesso. */
  function tidy(md) {
    const out = [];
    let inFence = null;
    let blank = 0;
    for (const raw of md.split('\n')) {
      const fenceMatch = /^\s*(`{3,})/.exec(raw);
      if (inFence) {
        out.push(raw);
        if (fenceMatch && fenceMatch[1].length >= inFence.length && raw.trim() === fenceMatch[1]) inFence = null;
        continue;
      }
      if (fenceMatch) inFence = fenceMatch[1];
      const line = raw.replace(/[ \t]+$/, '').replace(/^ (?=\S)/, '').replace(/(?<=\S) {2,}/g, ' ');
      if (!line.trim()) {
        if (++blank > 1 || !out.length) continue;
        out.push('');
        continue;
      }
      blank = 0;
      out.push(line);
    }
    while (out.length && !out[out.length - 1].trim()) out.pop();
    return out.join('\n');
  }

  function toMarkdown() {
    const { root, mode } = pickRoot();
    rootMode = mode;
    let content = tidy(convert(root, { pre: false, table: false, depth: 0 }));

    const title = oneLine(document.title || '') || location.hostname;
    const first = content.split('\n', 1)[0];
    if (first === `# ${title}`) content = content.slice(first.length).replace(/^\n+/, '');

    const markdown = `# ${title}\n\nFonte: ${location.href}\n\n${content}\n`;
    return { markdown, mode, chars: markdown.length };
  }

  Object.defineProperty(globalThis, '__CCL_MD__', { value: { toMarkdown }, configurable: true });
})();
