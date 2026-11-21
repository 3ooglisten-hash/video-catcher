// Worker side of MediaSource (blob:) capture. mse-capture.js records what a
// page appends; these helpers list recordings and save one. The MAIN world is
// page-controlled, so everything read from it is validated before use.
const MAIN_KEY = '__videoCatcherMSE';

function listInPage(key) {
  try { return globalThis[key]?.list?.() ?? null; } catch { return null; }
}
function exportInPage(key, id) {
  try { return globalThis[key]?.export?.(id) ?? {code: 'MSE_UNAVAILABLE'}; } catch { return {code: 'MSE_UNAVAILABLE'}; }
}
function releaseInPage(key, urls) {
  try { globalThis[key]?.release?.(urls); } catch {}
}
function clearInPage(key, id) {
  try { return !!globalThis[key]?.clear?.(id); } catch { return false; }
}
// Isolated world of the same document: same origin, so it can read the
// page's blob URLs; the module does the remux and starts the download.
async function saveInPage(tracks, title, rawOnly) {
  try {
    const module = await import(chrome.runtime.getURL('mse-save.mjs'));
    return await module.saveCapture(tracks, title, {rawOnly});
  } catch (error) {
    return {code: /^MSE_[A-Z_]+$/.test(error?.message || '') ? error.message : 'MSE_SAVE_FAILED'};
  }
}

const count = (value, max = Number.MAX_SAFE_INTEGER) => Number.isFinite(value) && value >= 0 ? Math.min(max, value) : 0;
const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';

function cleanCapture(raw) {
  if (!raw || !Number.isSafeInteger(raw.id) || raw.id < 1) return null;
  const tracks = (Array.isArray(raw.tracks) ? raw.tracks : []).slice(0, 8).map(track => ({
    mime: text(track?.mime, 200), bytes: count(track?.bytes), saved: count(track?.saved), generations: count(track?.generations, 1000)
  }));
  return {id: raw.id, bytes: count(raw.bytes), duration: count(raw.duration, 1e7), updated: count(raw.updated),
    active: raw.active === true, encrypted: raw.encrypted === true, truncated: raw.truncated === true, tracks};
}

export async function listCaptures(tabId, frames = {}) {
  let results;
  try { results = await chrome.scripting.executeScript({target: {tabId, allFrames: true}, world: 'MAIN', func: listInPage, args: [MAIN_KEY]}); }
  catch { return []; }
  const captures = [];
  for (const result of results) {
    if (!Array.isArray(result.result)) continue;
    const frameEncrypted = frames[String(result.frameId)]?.encrypted === true;
    for (const raw of result.result.slice(0, 20)) {
      const capture = cleanCapture(raw);
      if (!capture || !capture.bytes) continue;
      captures.push({...capture, encrypted: capture.encrypted || frameEncrypted, frameId: result.frameId, documentId: result.documentId || ''});
    }
  }
  return captures.sort((a, b) => b.bytes - a.bytes);
}

const SAVE_MESSAGES = {
  MSE_TOO_MANY_PARTS: '화질 변경으로 파일이 너무 많이 나뉘었습니다. 기록을 지우고 화질을 고정한 뒤 다시 재생해 주세요.',
  MSE_PROTECTED: 'DRM으로 보호된 영상은 저장할 수 없습니다.',
  MSE_CAPTURE_GONE: '재생 기록이 사라졌습니다. 페이지를 새로고침했거나 이동했다면 다시 재생해 주세요.',
  MSE_CAPTURE_EMPTY: '아직 저장할 재생 기록이 없습니다. 영상을 재생한 뒤 다시 시도해 주세요.',
  MSE_UNAVAILABLE: '이 페이지에서는 재생 기록을 사용할 수 없습니다. 확장을 설치·업데이트한 뒤 페이지를 새로고침해 주세요.',
  MSE_SAVE_FAILED: '재생 기록을 파일로 만들지 못했습니다.'
};

export async function saveCapture(tabId, {frameId, documentId, captureId}, title, frames = {}) {
  if (!Number.isInteger(frameId) || frameId < 0 || !Number.isSafeInteger(captureId)) return {ok: false, error: '재생 기록을 다시 찾아 주세요.'};
  if (frames[String(frameId)]?.encrypted === true) return {ok: false, code: 'MSE_PROTECTED', error: SAVE_MESSAGES.MSE_PROTECTED};
  // documentIds pins both steps to the document that was listed.
  const target = typeof documentId === 'string' && documentId ? {tabId, documentIds: [documentId]} : {tabId, frameIds: [frameId]};
  let exported;
  try { [exported] = await chrome.scripting.executeScript({target, world: 'MAIN', func: exportInPage, args: [MAIN_KEY, captureId]}); }
  catch { return {ok: false, code: 'MSE_CAPTURE_GONE', error: SAVE_MESSAGES.MSE_CAPTURE_GONE}; }
  const reply = exported?.result;
  if (reply?.code !== 'MSE_EXPORTED') {
    const code = Object.hasOwn(SAVE_MESSAGES, reply?.code) ? reply.code : 'MSE_UNAVAILABLE';
    return {ok: false, code, error: SAVE_MESSAGES[code]};
  }
  const tracks = (Array.isArray(reply.tracks) ? reply.tracks : []).slice(0, 8)
    .filter(track => typeof track?.url === 'string' && track.url.startsWith('blob:'))
    .map(track => ({url: track.url.slice(0, 500), mime: text(track.mime, 200)}));
  if (!tracks.length) return {ok: false, code: 'MSE_CAPTURE_EMPTY', error: SAVE_MESSAGES.MSE_CAPTURE_EMPTY};
  try {
    const [saved] = await chrome.scripting.executeScript({target, func: saveInPage, args: [tracks, text(title, 300) || 'video', reply.rawOnly === true]});
    const result = saved?.result || {code: 'MSE_SAVE_FAILED'};
    if (!['MSE_DOWNLOAD_REQUESTED', 'MSE_ARCHIVE_REQUESTED'].includes(result.code)) {
      const code = Object.hasOwn(SAVE_MESSAGES, result.code) ? result.code : 'MSE_SAVE_FAILED';
      return {ok: false, code, error: SAVE_MESSAGES[code]};
    }
    return {ok: true, code: result.code, mode: text(result.mode, 8), bytes: count(result.bytes), tracks: count(result.tracks, 8),
      tooLarge: result.reason === 'MSE_TOO_LARGE'};
  } catch {
    return {ok: false, code: 'MSE_SAVE_FAILED', error: SAVE_MESSAGES.MSE_SAVE_FAILED};
  } finally {
    await chrome.scripting.executeScript({target, world: 'MAIN', func: releaseInPage, args: [MAIN_KEY, tracks.map(track => track.url)]}).catch(() => {});
  }
}

export async function clearCapture(tabId, {frameId, documentId, captureId}) {
  if (!Number.isInteger(frameId) || !Number.isSafeInteger(captureId)) return {ok: false};
  const target = typeof documentId === 'string' && documentId ? {tabId, documentIds: [documentId]} : {tabId, frameIds: [frameId]};
  try {
    const [result] = await chrome.scripting.executeScript({target, world: 'MAIN', func: clearInPage, args: [MAIN_KEY, captureId]});
    return {ok: result?.result === true};
  } catch { return {ok: false}; }
}
