import {hlsError} from '../hls-errors.mjs';
import {$} from '../ui/dom.mjs';
import {setNetworkConsent} from '../settings.mjs';

export function updatePrivacyButton(page) {
  const http = !$('http-option').hidden;
  $('privacy-continue').disabled = !$('privacy-ack').checked ||
    (http && !$('allow-http').checked) ||
    page.busy;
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
    const result = await chrome.runtime.sendMessage({type: 'ACKNOWLEDGE_NETWORK', jobId: page.jobId, allowHttp});
    if (!result?.ok) throw hlsError(result?.code || 'SOURCE_JOB_EXPIRED', '네트워크 안내를 확인하지 못했습니다.');
    page.privacyAccepted = true;
    void setNetworkConsent(true);
    page.job.networkAcknowledged = true;
    page.job.httpAllowed = allowHttp;
    $('privacy-gate').hidden = true;
    await page.inspect();
  } catch (error) {
    page.showFailure(error);
    $('retry').hidden = true;
    updatePrivacyButton(page);
  }
}
