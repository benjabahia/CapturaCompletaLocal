// IndexedDB local da extensão. Guarda os quadros (Blobs PNG) de cada captura,
// evitando o limite de tamanho de mensagens entre service worker e páginas.
// Usado pelo background.js (service worker) e pelo viewer.js.

const DB_NAME = 'captura-completa-local';
const DB_VERSION = 1;
const STORE = 'captures';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      Promise.resolve(fn(store)).then((r) => { result = r; }, reject);
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('Transação abortada'));
    });
  } finally {
    db.close();
  }
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function putCapture(record) {
  return tx('readwrite', (store) => { store.put(record); });
}

export function getCapture(id) {
  return tx('readonly', (store) => reqToPromise(store.get(id)));
}

export function deleteCapture(id) {
  return tx('readwrite', (store) => { store.delete(id); });
}

/** Remove capturas antigas: mais velhas que maxAgeMs ou além das keep mais recentes. */
export async function pruneCaptures({ maxAgeMs = 30 * 60 * 1000, keep = 5 } = {}) {
  const now = Date.now();
  return tx('readwrite', (store) => {
    let i = 0;
    // Cursor do mais recente para o mais antigo; só lê a chave do índice.
    const req = store.index('createdAt').openKeyCursor(null, 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (i >= keep || now - cursor.key > maxAgeMs) store.delete(cursor.primaryKey);
      i += 1;
      cursor.continue();
    };
  });
}
