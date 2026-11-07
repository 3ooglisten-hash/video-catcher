import {pageError} from '../hls-page-fetch.mjs';
import {$} from '../ui/dom.mjs';
import {setNetworkConsent} from '../settings.mjs';

export function updatePrivacyButton(page) {
  const http = !$('http-option').hidden;
  $('privacy-continue').disabled = !$('privacy-ack').checked ||
    (http && !$('allow-http').checked) ||
    page.busy ||
    page.sourceBusy;
}

export function bindPrivacy(page) {
  $('privacy-ack').addEventListener('change', () => updatePrivacyButton(page));
  $('allow-http').addEventListener('change', () => updatePrivacyButton(page));
  $('privacy-continue').addEventListener('click', () => acknowledgePrivacy(page));
  // Sync once in case the browser restored a checked box before this module ran.
  updatePrivacyButton(page);
}

export async function acknowledgePrivacy(page) {
  if ($('privacy-continue').disabled || !page.job) return;
  $('privacy-continue').disabled = true;

  try {
    const allowHttp = !$('http-option').hidden && $('allow-http').checked;
    const ack = await chrome.runtime.sendMessage({type: 'ACKNOWLEDGE_NETWORK', jobId: page.jobId, allowHttp});
    if (!ack?.ok) throw pageError(ack?.code || 'SOURCE_JOB_EXPIRED');

    const setup = await chrome.runtime.sendMessage({type: 'SETUP_JOB', jobId: page.jobId});
    if (!setup?.ok) throw pageError(setup?.code || 'SOURCE_JOB_EXPIRED');

    page.job = setup.job || page.job;
    page.privacyAccepted = true;
    void setNetworkConsent(true);
    page.ready = true;
    $('privacy-gate').hidden = true;
    page.status(
      page.saveModes?.primary === 'buffer'
        ? '최대 512 MiB까지 받은 뒤 브라우저에서 저장합니다.'
        : '제목과 파일 형식을 확인한 뒤 저장을 시작하세요.' +
          (page.saveModes?.primary === 'tracked' ? ' 완료 때 브라우저가 저장 위치를 묻습니다.' : ''),
      false,
      'ready'
    );
    page.buttons();
  } catch (error) {
    page.status(error.safeMessage || error.message || '네트워크 안내를 확인하지 못했습니다.', true, 'error');
    updatePrivacyButton(page);
  }
}
