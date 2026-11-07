import {bindSaveName} from '../save-name.mjs';
import {cleanStaleStages} from '../save-stage.mjs';
import {cleanSpools} from '../spool.mjs';
import {hasNetworkConsent} from '../settings.mjs';
import {acknowledgePrivacy} from './file-privacy.mjs';
import {$} from '../ui/dom.mjs';

export async function loadFileJob(page) {
  const jobId = page.jobId;
  if (!/^[a-f0-9-]{36}$/.test(jobId)) throw new Error('올바른 작업 주소가 아닙니다.');
  const job = (await chrome.storage.session.get(`job:${jobId}`))[`job:${jobId}`];
  if (!job || job.kind !== 'file') {
    throw new Error('작업이 만료되었습니다. 원본 페이지에서 확장을 다시 열어 주세요.');
  }

  page.job = job;
  $('title').textContent = job.title || '동영상 파일';
  page.saveName = bindSaveName(job);
  page.ui.setTitle(job.title);
  page.ui.setSourceTab(Number.isInteger(job.sourceTabId));
  $('host').textContent = new URL(job.url).hostname;
  $('context').textContent = job.sourceDocument || Number.isInteger(job.sourceTabId)
    ? '직접 요청이 실패했을 때 원본 페이지 경로를 따로 선택할 수 있습니다. 이 경로는 같은 출처의 로그인 쿠키를 사용할 수 있습니다.'
    : '원본 영상 탭 정보를 찾지 못했습니다. 원본 페이지를 새로고침하고 재생한 뒤 다시 선택해 주세요.';
  $('http-option').hidden = !job.url.startsWith('http://');
  page.updatePrivacyButton();
  page.ui.mode(page.saveModes);
  page.ui.result(page.saveName.get().split('.').pop());
  page.ui.startLabel(page.saveModes.primary === 'buffer' ? '대체 저장' : '저장 시작');
  void cleanStaleStages();
  void cleanSpools().then(() => page.refreshSpool());
  page.ready = false;
  page.privacyAccepted = false;
  page.buttons();
  page.status('네트워크 안내를 확인하기 전에는 영상 서버에 요청하지 않습니다.', false, 'preparing');
  // Consent given once before: continue without the notice. HTTP addresses
  // still need the per-job HTTP approval, so the notice stays for them.
  if (!job.queued && $('http-option').hidden && await hasNetworkConsent()) {
    $('privacy-ack').checked = true;
    $('privacy-gate').hidden = true;
    page.updatePrivacyButton();
    await page.settingsReady;
    await acknowledgePrivacy(page);
    return;
  }
  if (!job.queued && await hasNetworkConsent()) {
    $('privacy-ack').checked = true;
    $('privacy-gate').querySelector('.privacy-summary').textContent = 'HTTP 주소는 암호화되지 않습니다. 이 저장 작업에서만 HTTP 연결을 허용할지 선택해 주세요.';
    page.updatePrivacyButton();
  }
  if (job.queued) {
    // Queued jobs were acknowledged once in the popup's queue consent.
    $('privacy-ack').checked = true;
    page.updatePrivacyButton();
    await page.settingsReady;
    await acknowledgePrivacy(page);
    if (page.ready) {
      void chrome.runtime.sendMessage({type: 'QUEUE_RESULT', jobId: page.jobId, status: 'running'}).catch(() => {});
      await page.start();
    } else {
      void chrome.runtime.sendMessage({type: 'QUEUE_RESULT', jobId: page.jobId, status: 'failed', code: 'SOURCE_JOB_EXPIRED'}).catch(() => {});
    }
  }
}
