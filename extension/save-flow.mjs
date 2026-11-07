// Shared pieces of the save pages' flow: disk-space estimates, the final
// browser download, the [저장 위치 다시 선택] hand-off and tab-title progress.
import {trackedSave} from './save-stage.mjs';
import {downloadTarget} from './settings.mjs';
import {formatBytes} from './media.mjs';

// Free space the browser grants this extension's private storage (OPFS).
// Browsers derive the quota from free disk space, so this is also the best
// available signal for the destination disk.
export async function storageRoom() {
  try {
    const {quota, usage} = await navigator.storage.estimate();
    if (!Number.isFinite(quota) || !Number.isFinite(usage)) return null;
    return Math.max(0, quota - usage);
  } catch { return null; }
}

export function diskWarning(needed, room) {
  if (!Number.isFinite(needed) || needed <= 0 || !Number.isFinite(room)) return '';
  if (needed <= room * 0.95) return '';
  return `저장 공간이 부족할 수 있습니다. 필요한 임시 공간 약 ${formatBytes(needed)}, 브라우저가 쓸 수 있는 공간 약 ${formatBytes(room)}입니다. 공간을 확보하거나 [그래도 저장]을 누르세요.`;
}

// Hand a finished Blob/File (an OPFS file or a Blob of spool files) to the
// browser download manager. `ask` shows the location dialog; otherwise the
// file goes to 다운로드/영상 담기/.
export async function deliverDownload(source, filename, {ask = true, signal, cleanup} = {}) {
  const target = downloadTarget(filename, ask);
  try {
    return await trackedSave(source, {...target, signal, conflictAction: 'uniquify', cleanup});
  } catch (error) {
    // Some systems (e.g. a non-UTF-8 locale) reject non-ASCII download names
    // before any dialog opens. Retry once with an ASCII name; the location
    // dialog, when shown, still lets the person rename the file.
    if (error?.code !== 'DOWNLOAD_START_FAILED' || signal?.aborted) throw error;
    const extension = /\.([A-Za-z0-9]{1,5})$/.exec(filename)?.[1] || 'mp4';
    const ascii = `video-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}.${extension}`;
    const fallback = downloadTarget(ascii, ask);
    if (!ask) fallback.filename = `VideoCatcher/${ascii}`;
    return trackedSave(source, {...fallback, signal, conflictAction: 'uniquify', cleanup});
  }
}

export function canceledDownload(error) {
  return error?.code === 'USER_CANCELED' || /USER_CANCELED/.test(error?.message || '');
}

// Mirror progress in the tab title so a background save tab shows its state.
export function tabTitle(base) {
  const original = base || document.title;
  let current = original;
  return {
    setBase(value) { current = value ? `${value} · 영상 담기` : original; document.title = current; },
    progress(percent) { document.title = `${Math.floor(percent)}% · ${current}`; },
    state(kind) {
      const prefix = {complete: '✓ 저장 완료', warning: '✓ 저장됨 · 확인 필요', error: '⚠ 저장 실패', canceled: '저장 취소', reconnect: '⚠ 확인 필요', committing: '저장 위치 선택'}[kind];
      document.title = prefix ? `${prefix} · ${current}` : current;
    }
  };
}

// Tell the queue coordinator how a queued job ended.
export async function reportQueue(page, status, extra = {}) {
  if (!page.job?.queued) return;
  try { await chrome.runtime.sendMessage({type: 'QUEUE_RESULT', jobId: page.jobId, status, ...extra}); } catch {}
}
