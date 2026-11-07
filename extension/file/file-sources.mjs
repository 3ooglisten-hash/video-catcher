import {pageError} from '../hls-page-fetch.mjs';
import {$, make} from '../ui/dom.mjs';

function candidateLabel(candidate) {
  return [
    candidate.host,
    candidate.width && candidate.height ? `${candidate.width}×${candidate.height}` : '',
    candidate.duration
      ? `${Math.floor(candidate.duration / 60)}:${String(Math.floor(candidate.duration % 60)).padStart(2, '0')}`
      : ''
  ].filter(Boolean).join(' · ');
}

export function renderCandidates(container, candidates, onSelect) {
  container.replaceChildren(...candidates.map((candidate, index) => {
    const row = make('div', 'source-candidate');
    const label = make('p');
    const chip = make('span', `chip ${candidate.playing ? 'ok' : 'muted'}`, candidate.playing ? '재생 중' : '정지');
    label.append(chip, document.createTextNode(' ' + candidateLabel(candidate)));

    const button = make('button', 'secondary', '이 영상으로 연결');
    button.type = 'button';
    button.setAttribute('aria-label', `영상 ${index + 1}에 연결`);
    button.addEventListener('click', () => onSelect(candidate.id));
    row.append(label, button);
    return row;
  }));
}

export function sourceStatus(found) {
  if (found.candidates.length) {
    return '현재 플레이어에서 찾은 영상입니다. 원하는 영상을 연결한 뒤 저장 시작을 눌러 주세요.';
  }
  if (found.diagnostics?.sourceBlobPlayers) {
    return '현재 플레이어는 스트리밍 주소(blob)를 사용합니다. 확장 목록에서 HLS 영상을 선택해 주세요. 이 화면에서는 일반 파일 주소를 연결합니다.';
  }
  return '현재 접근 가능한 플레이어에서 일반 영상 주소를 찾지 못했습니다. 원본 탭에서 원하는 영상이 표시되는지 확인한 뒤 다시 찾아 주세요.';
}

export async function refreshSources(page) {
  if (page.busy || page.sourceBusy || !page.ready) return;
  page.sourceBusy = true;
  page.buttons();
  $('source-panel').hidden = false;
  if (!page.errorCode) page.status('현재 플레이어를 확인하고 있습니다.', false, 'reconnect');
  $('source-candidates').replaceChildren();
  $('source-status').textContent = '원본 페이지의 현재 플레이어를 확인하고 있습니다.';

  try {
    const found = await chrome.runtime.sendMessage({type: 'FIND_FILE_SOURCES', jobId: page.jobId});
    if (!found?.ok) throw pageError(found?.code || 'SOURCE_BRIDGE_FAILED');
    page.sourceDiagnostics = {
      ...page.sourceDiagnostics,
      ...found.diagnostics,
      currentSourceCandidates: found.candidates.length
    };
    $('source-status').textContent = sourceStatus(found);
    renderCandidates($('source-candidates'), found.candidates, id => selectSource(page, id));
  } catch (error) {
    $('source-status').textContent = error.safeMessage || pageError('SOURCE_BRIDGE_FAILED').safeMessage;
  } finally {
    page.sourceBusy = false;
    page.buttons();
  }
}

export async function selectSource(page, candidateId) {
  if (page.busy || page.sourceBusy) return;
  page.sourceBusy = true;
  page.buttons();

  try {
    const selected = await chrome.runtime.sendMessage({type: 'SELECT_FILE_SOURCE', jobId: page.jobId, candidateId});
    if (!selected?.ok) throw pageError(selected?.code || 'SOURCE_BRIDGE_FAILED');

    Object.assign(page.job, selected.job);
    page.saveName.refresh();
    page.ui.result(page.saveName.get().split('.').pop());
    $('host').textContent = new URL(page.job.url).hostname;
    $('source-candidates').replaceChildren();
    $('source-panel').hidden = true;
    page.privacyAccepted = false;
    page.ready = false;
    page.pageRetryAvailable = false;
    $('privacy-gate').hidden = false;
    $('privacy-ack').checked = false;
    $('allow-http').checked = false;
    $('http-option').hidden = !page.job.url.startsWith('http://');
    $('page-retry').hidden = true;
    $('page-retry-note').hidden = true;
    page.updatePrivacyButton();
    page.errorCode = '';
    page.firstAttempt = null;
    page.failure = {};
    page.sourceDiagnostics = {sourceSelection: 'current-player'};
    page.status('새 영상 주소에 대한 요청 안내를 확인해 주세요.', false, 'preparing');
  } catch (error) {
    $('source-status').textContent = error.safeMessage || pageError('SOURCE_BRIDGE_FAILED').safeMessage;
  } finally {
    page.sourceBusy = false;
    page.buttons();
  }
}
