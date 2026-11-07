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

export async function trackedSave(file, {filename, saveAs = true, signal, conflictAction = 'uniquify', cleanup} = {}) {
  const objectURL = URL.createObjectURL(file);
  try {
    const id = await startDownload({url: objectURL, filename, saveAs: !!saveAs, conflictAction});
    await waitForDownload(id, signal);
    const item = await downloadItem(id);
    if (cleanup) await cleanup();
    return {id, name: downloadBaseName(item), item};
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
