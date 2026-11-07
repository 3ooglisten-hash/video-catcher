// Local-only memory of recent saves. It powers two things:
// - the next 직접 저장 picker opens in the folder where the last video went;
// - the popup [최근 저장] list with per-item folder shortcuts.
// Only opaque FileSystemHandles, download ids and file names are kept. The
// platform never exposes absolute paths and this module never stores one, so
// clearing the list ([저장 기록 지우기]) removes every trace again.
const DB_NAME = 'vc-save-memory';
const STORE = 'saves';
const MAX_RECORDS = 24;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const KINDS = new Set(['download', 'file', 'folder']);

let opening = null;

function openDatabase() {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, {autoIncrement: true});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('SAVE_MEMORY_OPEN_FAILED'));
    } catch (error) {
      reject(error);
    }
  });
  opening.catch(() => { opening = null; });
  return opening;
}

function loadRecords() {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const request = tx.objectStore(STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('SAVE_MEMORY_READ_FAILED'));
  })).catch(() => []);
}

// Insert and trim chronologically: autoincrement keys rise with time, so the
// oldest records sit at the front of getAllKeys().
function putRecord(record) {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    store.put(record);
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      const trimmed = keys.result || [];
      for (let index = 0; index + MAX_RECORDS < trimmed.length; index += 1) store.delete(trimmed[index]);
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('SAVE_MEMORY_WRITE_FAILED'));
  })).catch(() => false);
}

export async function rememberSave(entry = {}) {
  const hasHandle = entry.handle && (entry.handle.kind === 'file' || entry.handle.kind === 'directory');
  if (!hasHandle && !Number.isSafeInteger(entry.id)) return false;
  const record = {
    at: Date.now(),
    kind: KINDS.has(entry.kind) ? entry.kind : hasHandle ? 'file' : 'download'
  };
  if (typeof entry.name === 'string' && entry.name) record.name = entry.name.slice(0, 300);
  if (Number.isSafeInteger(entry.id) && entry.id >= 0) record.id = entry.id;
  if (Number.isSafeInteger(entry.bytes) && entry.bytes >= 0) record.bytes = entry.bytes;
  if (hasHandle) record.handle = entry.handle;
  return putRecord(record);
}

export async function recentSaves(limit = 5) {
  const now = Date.now();
  return (await loadRecords())
    .filter(record => {
      const fresh = Number.isFinite(record?.at) && now - record.at >= 0 && now - record.at <= MAX_AGE_MS;
      const usable = record.kind === 'download' ? Number.isSafeInteger(record.id) : !!record.handle;
      return fresh && usable;
    })
    .sort((left, right) => right.at - left.at)
    .slice(0, Math.max(1, limit));
}

export async function recentSaveHandle() {
  const list = await recentSaves(8);
  return list.find(record => record.handle)?.handle || null;
}

export async function forgetSaves() {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('SAVE_MEMORY_CLEAR_FAILED'));
  })).catch(() => false);
}
