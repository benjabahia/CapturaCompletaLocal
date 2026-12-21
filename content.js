// Captura Completa Local — script injetado sob demanda (chrome.scripting, só após clique).
// Roda no "isolated world" da extensão: compartilha o DOM, não as variáveis da página.
// Só lê medidas de layout, título e hostname. O texto para o Markdown é lido
// à parte, por lib/markdown.js.
(() => {
  if (globalThis.__CCL__) return; // já injetado nesta página

  const STYLE_ID = '__ccl-capture-style__';
  const saved = {
    scrollX: 0,
    scrollY: 0,
    fixed: [],   // [{el, style}] atributo style original de elementos fixed
    sticky: [],  // [{el, style}] atributo style original de elementos sticky
    fixedHidden: false,
  };

  function fullHeight() {
    const d = document.documentElement;
    const b = document.body;
    return Math.max(
      d.scrollHeight, d.offsetHeight, d.clientHeight,
      b ? b.scrollHeight : 0, b ? b.offsetHeight : 0
    );
  }

  function collectPositioned() {
    const fixed = [];
    const sticky = [];
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node = walker.currentNode;
    while (node) {
      const pos = getComputedStyle(node).position;
      if (pos === 'fixed') fixed.push(node);
      else if (pos === 'sticky' || pos === '-webkit-sticky') sticky.push(node);
      node = walker.nextNode();
    }
    return { fixed, sticky };
  }

  function nextFrame() {
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  const api = {
    /** Prepara a página: esconde barra de rolagem, desliga smooth-scroll e "solta" os sticky. */
    async prepare() {
      saved.scrollX = window.scrollX;
      saved.scrollY = window.scrollY;

      if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
          html, body { scroll-behavior: auto !important; }
          html { scrollbar-width: none !important; }
          html::-webkit-scrollbar, body::-webkit-scrollbar { display: none !important; }
        `;
        (document.head || document.documentElement).appendChild(style);
      }

      const { fixed, sticky } = collectPositioned();

      // Sticky -> relative: ocupa o mesmo espaço no fluxo, mas aparece só na posição
      // natural, evitando cabeçalhos repetidos em cada quadro.
      // top/right/bottom/left voltam a "auto" para que o deslocamento do sticky
      // (ex.: top: 60px) não empurre o elemento como faria um relative comum.
      saved.sticky = sticky.map((el) => {
        const rec = { el, style: el.getAttribute('style') };
        el.style.setProperty('position', 'relative', 'important');
        for (const side of ['top', 'right', 'bottom', 'left']) el.style.setProperty(side, 'auto', 'important');
        return rec;
      });

      saved.fixed = fixed.map((el) => ({ el, style: el.getAttribute('style') }));
      saved.fixedHidden = false;

      window.scrollTo(0, 0);
      await nextFrame();
      await sleep(120);

      const d = document.documentElement;
      return {
        title: document.title || '',
        hostname: location.hostname || '',
        url: location.href,
        viewportWidth: d.clientWidth || window.innerWidth,
        viewportHeight: window.innerHeight,
        fullHeight: fullHeight(),
        devicePixelRatio: window.devicePixelRatio || 1,
        fixedCount: fixed.length,
        stickyCount: sticky.length,
      };
    },

    /**
     * Rola até y. A partir do 2º quadro (index >= 1) oculta elementos fixed
     * (headers, banners, chats), que assim aparecem uma única vez, no topo.
     */
    async scrollTo(y, index) {
      if (index >= 1 && !saved.fixedHidden) {
        for (const rec of saved.fixed) rec.el.style.setProperty('visibility', 'hidden', 'important');
        saved.fixedHidden = true;
      }
      window.scrollTo(0, y);
      await nextFrame();
      await sleep(150); // tempo para lazy-load e repaint
      await nextFrame();
      return {
        scrollY: Math.round(window.scrollY),
        fullHeight: fullHeight(),
        viewportHeight: window.innerHeight,
      };
    },

    /** Desfaz tudo e volta à posição original de rolagem. */
    restore() {
      // Restaura o atributo style original, exatamente como estava.
      for (const rec of [...saved.fixed, ...saved.sticky]) {
        if (rec.style === null) rec.el.removeAttribute('style');
        else rec.el.setAttribute('style', rec.style);
      }
      saved.fixed = [];
      saved.sticky = [];
      saved.fixedHidden = false;
      document.getElementById(STYLE_ID)?.remove();
      window.scrollTo(saved.scrollX, saved.scrollY);
      return true;
    },
  };

  Object.defineProperty(globalThis, '__CCL__', { value: api, configurable: true });
})();
