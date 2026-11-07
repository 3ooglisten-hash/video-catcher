import './ui/page-chrome.mjs';
import {setupRecentSaves} from './popup/recent-saves.mjs';
import {spoolUsage, cleanSpools} from './spool.mjs';
import {formatBytes} from './media.mjs';

const summary = document.getElementById('spool-summary');
async function renderSpool() {
  const usage = await spoolUsage();
  summary.textContent = usage.count ? `${usage.count}개 영상 · ${formatBytes(usage.bytes)} 보관 중` : '보관 중인 이어받기 데이터가 없습니다.';
  document.getElementById('spool-clear').disabled = !usage.count;
}
document.getElementById('spool-clear').addEventListener('click', async () => {
  const removed = await cleanSpools(0);
  await renderSpool();
  if (!removed) summary.textContent += ' · 저장 중인 탭이 있는 항목은 지우지 않았습니다.';
});
await setupRecentSaves({inPage: true, limit: 24});
const observer = () => { document.getElementById('recent-empty').hidden = !!document.querySelector('#recent-list li'); };
observer();
new MutationObserver(observer).observe(document.getElementById('recent-list'), {childList: true});
await renderSpool();
