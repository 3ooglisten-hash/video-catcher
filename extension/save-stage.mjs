// Browser-tracked saving. The video streams into a scratch file in the
// extension's private OPFS and is handed to chrome.downloads when it finishes,
// so the completion card can open the exact folder the user picked in the
// save dialog. This is what keeps [파일 폴더 열기] pointing at the real file.
// Every helper fails soft: a missing OPFS or download API drops that option
// from resolveSaveModes and callers fall back to direct/buffer saving.
import {startDownload, waitForDownload, downloadItem, downloadBaseName} from './download-utils.mjs';

const STAGE_PREFIX = 'vc-stage-';
let stageCounter = 0;

export function saveCapabilities() {
  const direct = typeof window.showSaveFilePicker === 'function';
  const opfs = !!navigator.storage?.getDirectory && typeof FileSystemFileHandle === 'function';
  const downloads = !!chrome.downloads?.download;
  return {direct, opfs, downloads};
}

// Primary mode always resolves back to a locatable file: browser download
// (exact [폴더 열기]) > direct File System Access save (no download record,
// folder remembered by the extension) > in-memory fallback (512 MiB limit).
export function resolveSaveModes(caps = saveCapabilities()) {
  const primary = caps.opfs && caps.downloads
    ? 'tracked'
    : caps.direct ? 'direct' : 'buffer';
  const secondary = primary === 'tracked'
    ? (caps.direct ? 'direct' : 'buffer')
    : primary === 'direct' ? 'buffer' : null;
  return {...caps, primary, secondary};
}

function stageName(suggested) {
  const base = String(suggested || '')
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9가-힣._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .slice(0, 48) || 'video';
  const stamp = Date.now().toString(36);
  return `${STAGE_PREFIX}${stamp}-${++stageCounter}-${base}.part`;
}

export async function createStagedSave(suggestedName = '') {
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(stageName(suggestedName), {create: true});
  const writable = await handle.createWritable();
  const remove = async () => {
    try { await root.removeEntry(handle.name); } catch {}
  };
  return {
    handle,
    writable,
    // Re-read the committed scratch file, e.g. for the MP4 structure check.
    file: () => handle.getFile(),
    remove,
    // Hand the finished file to the download manager and wait for completion.
    // The blob URL references the on-disk file, so the browser streams from
    // storage instead of holding the whole video in memory.
    async save({filename, saveAs = true, signal, conflictAction = 'uniquify'} = {}) {
      const saved = await trackedSave(await handle.getFile(), {filename, saveAs, signal, conflictAction, cleanup: remove});
      return saved;
    }
  };
}

// Open the File System Access save dialog, falling back to a plain location
// (e.g. the OS download folder) when a remembered startIn handle is stale.
// Canceling always propagates: AbortError is never retried.
export async function openSavePicker({suggestedName, startIn, ...rest} = {}) {
  try {
    return await window.showSaveFilePicker({...rest, suggestedName, startIn});
  } catch (error) {
    if (!startIn || startIn === 'downloads' || error?.name === 'AbortError') throw error;
    return window.showSaveFilePicker({...rest, suggestedName, startIn: 'downloads'});
  }
}

// ---- Download naming --------------------------------------------------
// Another extension that listens to downloads.onDeterminingFilename (download
// managers, some security tools) makes Chrome ignore the name we pass, so a
// blob download is saved under its UUID. Our worker re-suggests the name,
// but Chrome lets the most recently installed extension win. When the name
// still comes back as the UUID, the same file is saved again through an
// <a download> link (its name is not overridden) and later saves use that
// route directly for a while.
const CONFLICT_KEY = 'download-name-conflict';
const CONFLICT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

async function namingConflict() {
  try {
    const at = (await chrome.storage.local.get(CONFLICT_KEY))[CONFLICT_KEY];
    return Number.isFinite(at) && Date.now() - at < CONFLICT_TTL_MS;
  } catch { return false; }
}
function rememberNamingConflict() {
  return chrome.storage.local.set({[CONFLICT_KEY]: Date.now()}).catch(() => {});
}

const baseOf = value => String(value || '').split(/[\\/]/).pop();

// Resolve with the final file name once Chrome has decided it (after the
// location dialog when one is shown), or '' when the download ends first.
function determinedName(id, signal) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = value => { if (done) return; done = true; chrome.downloads.onChanged.removeListener(changed); signal?.removeEventListener('abort', abort); resolve(value); };
    const abort = () => { if (done) return; done = true; chrome.downloads.onChanged.removeListener(changed); reject(new DOMException('취소', 'AbortError')); };
    const changed = delta => {
      if (delta.id !== id) return;
      if (delta.filename?.current) finish(delta.filename.current);
      else if (delta.state?.current === 'interrupted') finish('');
    };
    chrome.downloads.onChanged.addListener(changed);
    signal?.addEventListener('abort', abort, {once: true});
    chrome.downloads.search({id}).then(([item]) => {
      if (!item) finish('');
      else if (item.filename) finish(item.filename);
      else if (item.state === 'interrupted') finish('');
    }, () => finish(''));
  });
}

// Page-initiated download: Chrome keeps the `download` attribute as the name.
// The browser's own "ask where to save" setting decides about a dialog.
async function anchorDownload(url, filename) {
  const created = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.downloads.onCreated.removeListener(listener); reject(Object.assign(new Error('브라우저 다운로드를 시작하지 못했습니다.'), {code: 'DOWNLOAD_START_FAILED'})); }, 15000);
    const listener = item => {
      if (item.url !== url) return;
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(listener);
      resolve(item.id);
    };
    chrome.downloads.onCreated.addListener(listener);
  });
  const link = document.createElement('a');
  link.href = url;
  link.download = baseOf(filename);
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  return created;
}

export async function trackedSave(file, {filename, saveAs = true, signal, conflictAction = 'uniquify', cleanup} = {}) {
  const objectURL = URL.createObjectURL(file);
  const blobName = objectURL.split('/').pop();
  try {
    let id, fallback = '';
    if (await namingConflict()) {
      id = await anchorDownload(objectURL, filename);
      fallback = 'anchor';
    } else {
      id = await startDownload({url: objectURL, filename, saveAs: !!saveAs, conflictAction});
      const actual = baseOf(await determinedName(id, signal));
      if (actual && actual.startsWith(blobName) && !baseOf(filename).startsWith(blobName)) {
        // Our name was overridden: drop the UUID-named copy and save again.
        await chrome.downloads.cancel(id).catch(() => {});
        await chrome.downloads.removeFile(id).catch(() => {});
        await chrome.downloads.erase({id}).catch(() => {});
        await rememberNamingConflict();
        id = await anchorDownload(objectURL, filename);
        fallback = 'anchor';
      }
    }
    await waitForDownload(id, signal);
    const item = await downloadItem(id);
    if (cleanup) await cleanup();
    return {id, name: downloadBaseName(item), item, fallback};
  } finally {
    URL.revokeObjectURL(objectURL);
  }
}

// Remove scratch files orphaned by a closed tab, crash or failed save.
export async function cleanStaleStages(maxAgeMs = 24 * 60 * 60 * 1000) {
  try {
    const root = await navigator.storage.getDirectory();
    for await (const [name, handle] of root.entries()) {
      if (handle.kind !== 'file' || !name.startsWith(STAGE_PREFIX)) continue;
      const stale = Number.parseInt(name.slice(STAGE_PREFIX.length), 36) || 0;
      if (!stale || Date.now() - stale > maxAgeMs) await root.removeEntry(name).catch(() => {});
    }
  } catch {}
}
