import {bindSaveName} from '../save-name.mjs';
import {hlsError} from '../hls-errors.mjs';
import {cleanStaleStages} from '../save-stage.mjs';
import {cleanSpools} from '../spool.mjs';
import {acknowledgePrivacy} from './hls-privacy.mjs';
import {$} from '../ui/dom.mjs';

export async function loadHlsJob(page) {
  const jobId = page.jobId;
  if (!/^[a-f0-9-]{36}$/.test(jobId)) throw hlsError('JOB_INVALID', '올바르지 않은 작업 주소입니다.');
  const job = (await chrome.storage.session.get(`job:${jobId}`))[`job:${jobId}`];
  if (!job || job.kind !== 'hls') {
    throw hlsError('JOB_EXPIRED', '작업이 만료되었습니다. 원본 페이지에서 확장프로그램을 다시 열어 주세요.');
  }

  page.job = job;
  $('title').textContent = job.title || 'HLS 영상';
  $('host').textContent = new URL(job.url).hostname;
  $('http-option').hidden = !job.url.startsWith('http://');
  page.updatePrivacyButton();
  page.saveName = bindSaveName(job, () => page.selected ? 'mp4' : undefined, () => page.selected ? page.rangeSuffix() : '');
  page.ui.setTitle(job.title);
  page.ui.mode(page.saveModes);
  void cleanStaleStages();
  void cleanSpools();
  page.status('네트워크 안내를 확인하기 전에는 재생목록이나 영상 서버에 요청하지 않습니다.', false, 'preparing');
  if (job.queued) {
    // Queued jobs were acknowledged once in the popup's queue consent.
    $('privacy-ack').checked = true;
    page.updatePrivacyButton();
    await page.settingsReady;
    await acknowledgePrivacy(page);
    if (!page.privacyAccepted) {
      void chrome.runtime.sendMessage({type: 'QUEUE_RESULT', jobId: page.jobId, status: 'failed', code: page.failure?.errorCode || 'SOURCE_JOB_EXPIRED'}).catch(() => {});
    }
  }
}
