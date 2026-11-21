// Resumable download storage ("구간 보관").
//
// Each finished network piece (an HLS segment/init after decryption and
// validation, or a fixed-size chunk of an ordinary file) is written to its own
// OPFS file and closed immediately. File chunks are recorded in the manifest
// as soon as they are committed; small HLS pieces are recorded at most every
// 2 s, so a crash may re-fetch those last few seconds of pieces. A small
// manifest records which pieces are complete; a piece counts only when the
// manifest lists it AND its file has exactly the recorded size.
//
// Spools live in the extension's private storage (not the user's folders),
// are keyed by a hash of the media identity (never a raw URL or token), are
// locked to one save tab at a time, and are removed on success, on request,
// or after STALE_MS of inactivity.

const ROOT = 'vc-spool';
const MANIFEST = 'manifest.json';
const VERSION = 1;
export const STALE_MS = 3 * 24 * 60 * 60 * 1000;

export function spoolSupported() {
  return !!globalThis.navigator?.storage?.getDirectory && typeof globalThis.FileSystemFileHandle === 'function';
}

export function spoolError(code, message) {
  return Object.assign(new Error(message), {code, safeMessage: message});
}

const fileName = name => String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);

export async function hashIdentity(value) {
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
}

// URL without query/fragment. Signed tokens usually live in the query; the
// identity must survive token renewal but must never contain the token.
export function pathKey(value) {
  try { const url = new URL(value); return url.origin + url.pathname; } catch { return ''; }
}

async function rootDirectory(create = true) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(ROOT, {create});
}

async function readJSON(directory, name) {
  try {
    const handle = await directory.getFileHandle(name);
    return JSON.parse(await (await handle.getFile()).text());
  } catch { return null; }
}

async function writeBytes(directory, name, bytes) {
  const handle = await directory.getFileHandle(name, {create: true});
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

function acquireLock(key) {
  if (!globalThis.navigator?.locks?.request) return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    navigator.locks.request(`vc-spool:${key}`, {ifAvailable: true}, lock => {
      if (!lock) {
        reject(spoolError('SPOOL_BUSY', '같은 영상을 다른 저장 탭에서 받고 있습니다. 그 탭의 작업을 끝내거나 닫은 뒤 다시 시작해 주세요.'));
        return undefined;
      }
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

export class Spool {
  constructor(key, directory, manifest, release) {
    this.key = key;
    this.directory = directory;
    this.manifest = manifest;
    this.release = release;
    this.dirty = false;
    this.flushing = null;
    this.lastFlush = Date.now();
    this.closed = false;
  }

  get meta() { return this.manifest.meta; }
  set meta(value) { this.manifest.meta = value; this.dirty = true; }

  has(name) { return Number.isSafeInteger(this.manifest.pieces[fileName(name)]); }
  size(name) { return this.manifest.pieces[fileName(name)] ?? null; }
  get count() { return Object.keys(this.manifest.pieces).length; }
  get bytes() { return Object.values(this.manifest.pieces).reduce((sum, value) => sum + value, 0); }

  async write(name, bytes) {
    if (this.closed) throw spoolError('SPOOL_CLOSED', '보관 공간이 닫혔습니다.');
    const safe = fileName(name);
    delete this.manifest.pieces[safe];
    await writeBytes(this.directory, safe, bytes);
    this.manifest.pieces[safe] = bytes.byteLength;
    this.dirty = true;
    if (Date.now() - this.lastFlush > 2000) await this.flush();
  }

  // Open a writable for a piece that is filled incrementally (file chunks).
  async writer(name) {
    const safe = fileName(name);
    delete this.manifest.pieces[safe];
    const handle = await this.directory.getFileHandle(safe, {create: true});
    const writable = await handle.createWritable();
    let size = 0;
    return {
      write: async bytes => { await writable.write(bytes); size += bytes.byteLength; },
      get size() { return size; },
      commit: async () => {
        await writable.close();
        this.manifest.pieces[safe] = size;
        this.dirty = true;
        // Chunks are large (16 MiB) and few: record each one immediately so a
        // crash never discards a committed chunk as "not vouched for".
        await this.flush();
      },
      abort: () => writable.abort().catch(() => {})
    };
  }

  async file(name) {
    const safe = fileName(name);
    const expected = this.manifest.pieces[safe];
    if (!Number.isSafeInteger(expected)) throw spoolError('SPOOL_PIECE_MISSING', '보관한 구간을 찾지 못했습니다. 다시 시작하면 빠진 구간만 다시 받습니다.');
    let file;
    try { file = await (await this.directory.getFileHandle(safe)).getFile(); }
    catch { file = null; }
    if (!file || file.size !== expected) {
      delete this.manifest.pieces[safe];
      this.dirty = true;
      throw spoolError('SPOOL_PIECE_MISSING', '보관한 구간이 손상되었습니다. 다시 시작하면 빠진 구간만 다시 받습니다.');
    }
    return file;
  }

  async read(name) {
    return new Uint8Array(await (await this.file(name)).arrayBuffer());
  }

  forget(name) {
    delete this.manifest.pieces[fileName(name)];
    this.dirty = true;
  }

  async flush() {
    // Wait out an in-flight write, then write again if something changed
    // after its snapshot was taken; otherwise the last commit could be lost.
    // (No await between this loop and setting `flushing` below.)
    while (this.flushing) await this.flushing;
    if (this.closed || !this.dirty) return;
    this.dirty = false;
    this.lastFlush = Date.now();
    this.manifest.updated = Date.now();
    const body = new TextEncoder().encode(JSON.stringify(this.manifest));
    this.flushing = writeBytes(this.directory, MANIFEST, body)
      .catch(error => { this.dirty = true; throw Object.assign(spoolError('SPOOL_WRITE_FAILED', '이어받기 기록을 보관하지 못했습니다. 저장 공간을 확인한 뒤 다시 시도해 주세요.'), {cause: error}); })
      .finally(() => { this.flushing = null; });
    return this.flushing;
  }

  // Drop every piece but keep the (locked) spool open, e.g. after the server
  // changed the file or a verification mismatch.
  async reset(meta = {}) {
    for (const name of Object.keys(this.manifest.pieces)) {
      await this.directory.removeEntry(name).catch(() => {});
    }
    this.manifest.pieces = {};
    this.manifest.meta = meta;
    this.dirty = true;
    await this.flush();
  }

  async close() {
    if (this.closed) return;
    await this.flush().catch(() => {});
    this.closed = true;
    this.release?.();
  }

  async destroy() {
    this.closed = true;
    try { await (await rootDirectory(false)).removeEntry(this.key, {recursive: true}); } catch {}
    this.release?.();
  }
}

// Open (or create) the spool for an identity. Pieces listed in the manifest
// are verified against their actual file sizes before they are trusted.
export async function openSpool(identity, {title = '', kind = ''} = {}) {
  if (!spoolSupported()) throw spoolError('SPOOL_UNAVAILABLE', '이 브라우저에서는 이어받기 보관 공간을 사용할 수 없습니다.');
  const key = await hashIdentity(identity);
  const release = await acquireLock(key);
  try {
    const root = await rootDirectory(true);
    const directory = await root.getDirectoryHandle(key, {create: true});
    let manifest = await readJSON(directory, MANIFEST);
    if (!manifest || manifest.version !== VERSION || manifest.key !== key || typeof manifest.pieces !== 'object') {
      manifest = {version: VERSION, key, kind, created: Date.now(), updated: Date.now(), title: '', pieces: {}, meta: {}};
    }
    manifest.title = String(title || manifest.title || '').slice(0, 120);
    const sizes = new Map();
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'file' && name !== MANIFEST) {
        try { sizes.set(name, (await handle.getFile()).size); } catch {}
      }
    }
    const verified = {};
    for (const [name, size] of Object.entries(manifest.pieces)) {
      if (Number.isSafeInteger(size) && sizes.get(name) === size) verified[name] = size;
    }
    // Files that the manifest does not vouch for are partial or stale.
    for (const name of sizes.keys()) {
      if (!(name in verified)) await directory.removeEntry(name).catch(() => {});
    }
    manifest.pieces = verified;
    manifest.meta ||= {};
    const spool = new Spool(key, directory, manifest, release);
    spool.dirty = true;
    await spool.flush();
    return spool;
  } catch (error) {
    release();
    throw error;
  }
}

// Summary for UI without taking the lock (another tab may own it).
export async function peekSpool(identity) {
  if (!spoolSupported()) return null;
  try {
    const key = await hashIdentity(identity);
    const directory = await (await rootDirectory(false)).getDirectoryHandle(key);
    const manifest = await readJSON(directory, MANIFEST);
    if (!manifest?.pieces) return null;
    const sizes = Object.values(manifest.pieces).filter(Number.isSafeInteger);
    if (!sizes.length) return null;
    return {key, count: sizes.length, bytes: sizes.reduce((a, b) => a + b, 0), updated: manifest.updated || 0, meta: manifest.meta || {}};
  } catch { return null; }
}

export async function discardSpool(identity) {
  if (!spoolSupported()) return false;
  try {
    const key = await hashIdentity(identity);
    const release = await acquireLock(key);
    try { await (await rootDirectory(false)).removeEntry(key, {recursive: true}); }
    finally { release(); }
    return true;
  } catch { return false; }
}

export async function spoolUsage() {
  if (!spoolSupported()) return {count: 0, bytes: 0};
  let count = 0, bytes = 0;
  try {
    for await (const [, directory] of (await rootDirectory(false)).entries()) {
      if (directory.kind !== 'directory') continue;
      const manifest = await readJSON(directory, MANIFEST);
      const sizes = Object.values(manifest?.pieces || {}).filter(Number.isSafeInteger);
      if (!sizes.length) continue;
      count++;
      bytes += sizes.reduce((a, b) => a + b, 0);
    }
  } catch {}
  return {count, bytes};
}

// Remove spools nobody has touched for maxAgeMs, and every spool when
// maxAgeMs is 0 (the user's [임시 보관 지우기]). Locked spools are skipped.
export async function cleanSpools(maxAgeMs = STALE_MS) {
  if (!spoolSupported()) return 0;
  let removed = 0;
  try {
    const root = await rootDirectory(false);
    const names = [];
    for await (const [name, handle] of root.entries()) if (handle.kind === 'directory') names.push([name, handle]);
    for (const [name, directory] of names) {
      const manifest = await readJSON(directory, MANIFEST);
      const updated = Number(manifest?.updated) || 0;
      if (maxAgeMs && Date.now() - updated <= maxAgeMs) continue;
      let release;
      try { release = await acquireLock(name); } catch { continue; }
      try { await root.removeEntry(name, {recursive: true}); removed++; } catch {}
      finally { release(); }
    }
  } catch {}
  return removed;
}
