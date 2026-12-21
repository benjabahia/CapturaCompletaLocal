// Nomeação automática local: slug(document.title || hostname) + "-YYYY-MM-DD".

const MAX_SLUG = 80;

export function slugify(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')       // remove acentos
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')           // tudo que não é [a-z0-9] vira hífen
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-+$/g, '');
}

export function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** buildFilename({title, hostname}, 'png') -> "minha-pagina-2026-12-21.png" */
export function buildFilename({ title, hostname } = {}, ext, date = new Date()) {
  const base = slugify(title) || slugify(String(hostname || '').replace(/^www\./, '')) || 'captura';
  return `${base}-${localDate(date)}.${ext}`;
}
