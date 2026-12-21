// Gerador de PDF mínimo, local e sem dependências (~150 linhas).
// Cada página recebe uma imagem JPEG embutida diretamente (filtro DCTDecode),
// então não há recompressão nem bibliotecas de terceiros.
// Especificação usada: PDF 1.4 (ISO 32000-1), objetos indiretos + tabela xref.

const enc = new TextEncoder();

function pdfString(text) {
  // Strings Unicode: UTF-16BE com BOM, em hexadecimal.
  let hex = 'FEFF';
  for (const ch of String(text)) {
    const code = ch.codePointAt(0);
    if (code > 0xffff) {
      const c = code - 0x10000;
      hex += (0xd800 + (c >> 10)).toString(16).padStart(4, '0');
      hex += (0xdc00 + (c & 0x3ff)).toString(16).padStart(4, '0');
    } else {
      hex += code.toString(16).padStart(4, '0');
    }
  }
  return `<${hex.toUpperCase()}>`;
}

function pdfDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const num = (n) => (Math.round(n * 1000) / 1000).toString();

class PdfWriter {
  constructor() {
    this.chunks = [];
    this.length = 0;
    this.offsets = []; // offsets[objNum] = byte offset
  }
  write(data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : data;
    this.chunks.push(bytes);
    this.length += bytes.length;
  }
  beginObj(n) {
    this.offsets[n] = this.length;
    this.write(`${n} 0 obj\n`);
  }
  endObj() {
    this.write('\nendobj\n');
  }
}

/**
 * @param {Array<{jpeg: Uint8Array, width: number, height: number}>} pages
 *        Imagem de cada página (pixels) já fatiada.
 * @param {object} opts
 * @param {number} opts.pageWidthPt   largura da página em pontos (A4 = 595.28)
 * @param {number} opts.pageHeightPt  altura da página em pontos (A4 = 841.89)
 * @param {number} opts.marginPt      margem em pontos
 * @param {number} opts.scale         pontos por pixel
 * @param {string} opts.title
 * @returns {Blob} application/pdf
 */
export function buildPdf(pages, { pageWidthPt, pageHeightPt, marginPt, scale, title = '' }) {
  const w = new PdfWriter();
  w.write('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

  // Numeração: 1 catálogo, 2 árvore de páginas, 3 info, depois 3 objetos por página.
  const firstPageObj = 4;
  const pageObjNums = pages.map((_, i) => firstPageObj + i * 3);
  const totalObjs = firstPageObj + pages.length * 3;

  w.beginObj(1);
  w.write('<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /DisplayDocTitle true >> >>');
  w.endObj();

  w.beginObj(2);
  w.write(`<< /Type /Pages /Count ${pages.length} /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] >>`);
  w.endObj();

  w.beginObj(3);
  w.write(`<< /Title ${pdfString(title)} /Producer ${pdfString('Captura Completa Local')} /CreationDate (${pdfDate()}) >>`);
  w.endObj();

  pages.forEach((pg, i) => {
    const pageNum = pageObjNums[i];
    const contentNum = pageNum + 1;
    const imgNum = pageNum + 2;

    const drawW = pg.width * scale;
    const drawH = pg.height * scale;
    const x = (pageWidthPt - drawW) / 2; // centraliza (a escala pode ficar levemente menor)
    const y = pageHeightPt - marginPt - drawH; // origem do PDF é embaixo à esquerda

    w.beginObj(pageNum);
    w.write(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(pageWidthPt)} ${num(pageHeightPt)}] ` +
      `/Resources << /XObject << /Im0 ${imgNum} 0 R >> /ProcSet [/PDF /ImageC] >> ` +
      `/Contents ${contentNum} 0 R >>`
    );
    w.endObj();

    const content = `q\n${num(drawW)} 0 0 ${num(drawH)} ${num(x)} ${num(y)} cm\n/Im0 Do\nQ\n`;
    w.beginObj(contentNum);
    w.write(`<< /Length ${enc.encode(content).length} >>\nstream\n${content}endstream`);
    w.endObj();

    w.beginObj(imgNum);
    w.write(
      `<< /Type /XObject /Subtype /Image /Width ${pg.width} /Height ${pg.height} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.jpeg.length} >>\nstream\n`
    );
    w.write(pg.jpeg);
    w.write('\nendstream');
    w.endObj();
  });

  const xrefAt = w.length;
  let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
  for (let n = 1; n < totalObjs; n++) {
    xref += `${String(w.offsets[n]).padStart(10, '0')} 00000 n \n`;
  }
  w.write(xref);
  w.write(`trailer\n<< /Size ${totalObjs} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`);

  return new Blob(w.chunks, { type: 'application/pdf' });
}
