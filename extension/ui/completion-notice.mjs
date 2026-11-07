// One-time "이제부터 정확한 폴더가 열립니다" line on the completion card, shown
// only to people who updated from a version before browser-tracked saving.
import {pendingNotice, dismissNotice} from '../settings.mjs';

export async function showCompletionNotice(method) {
  const node = document.getElementById('folder-notice');
  if (!node) return;
  node.hidden = !(method.includes('tracked') && await pendingNotice());
}

export function bindCompletionNotice() {
  document.getElementById('folder-notice-close')?.addEventListener('click', async () => {
    document.getElementById('folder-notice').hidden = true;
    await dismissNotice();
  });
}
