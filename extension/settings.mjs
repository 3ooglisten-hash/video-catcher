// User preferences kept in chrome.storage.local (this browser profile only).
export const SAVE_FOLDER = '영상 담기';
const KEY = 'vc-settings';
const DEFAULTS = {askLocation: true};
export const NOTICE_TRACKED = 'notice:tracked-folder';

export async function loadSettings() {
  try {
    const stored = (await chrome.storage.local.get(KEY))[KEY];
    return {...DEFAULTS, ...(stored && typeof stored === 'object' ? stored : {})};
  } catch { return {...DEFAULTS}; }
}

export async function saveSettings(patch) {
  const next = {...await loadSettings(), ...patch};
  next.askLocation = next.askLocation !== false;
  await chrome.storage.local.set({[KEY]: {askLocation: next.askLocation}});
  return next;
}

// Download target for a browser-tracked save. Without the location dialog the
// file goes to <기본 다운로드 폴더>/영상 담기/<name>.
export function downloadTarget(filename, ask) {
  return ask ? {filename, saveAs: true} : {filename: `${SAVE_FOLDER}/${filename}`, saveAs: false};
}

export async function pendingNotice() {
  try { return !!(await chrome.storage.local.get(NOTICE_TRACKED))[NOTICE_TRACKED]; } catch { return false; }
}

export async function dismissNotice() {
  try { await chrome.storage.local.remove(NOTICE_TRACKED); } catch {}
}

// Semantic version compare for "a < b".
export function versionLess(a, b) {
  const left = String(a || '0').split('.').map(Number), right = String(b || '0').split('.').map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const x = left[index] || 0, y = right[index] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

// One-time network notice ("저장 전에 한 번 확인"). HTTP is still approved per job.
export const NETWORK_CONSENT = 'network-consent';
export async function hasNetworkConsent() {
  try { return (await chrome.storage.local.get(NETWORK_CONSENT))[NETWORK_CONSENT] === true; } catch { return false; }
}
export async function setNetworkConsent(value) {
  try { if (value) await chrome.storage.local.set({[NETWORK_CONSENT]: true}); else await chrome.storage.local.remove(NETWORK_CONSENT); } catch {}
}
