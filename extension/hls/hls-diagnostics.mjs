import {diagnostic} from '../download-utils.mjs';
import {hlsError, failureDetails} from '../hls-errors.mjs';
import {downloadError} from '../request-context.mjs';
import {playerKeyRecoveryHint} from '../save-ui.mjs';
import {$} from '../ui/dom.mjs';

export function buildReport(page) {
  const {
    job, failure, saveMode, requestMode, firstAttempt,
    sourceDiagnostics, keyDiagnostics, trackInfo, retryTotal, inspection, selected
  } = page;
  return diagnostic(job, failure.errorCode || '', saveMode, {
    ...failure,
    requestMode,
    firstAttempt,
    ...sourceDiagnostics,
    ...keyDiagnostics,
    ...trackInfo,
    retryTotal,
    inspectionStatus: inspection.status,
    checkedPackets: inspection.checkedPackets,
    checkedDurationMs: inspection.durationMs,
    maxTimelineGapMs: inspection.maxGapMs,
    ...(saveMode.startsWith('hls-mp4') ? {remuxMode: 'copy'} : {}),
    ...(selected ? {
      discontinuityCount: selected.discontinuityCount,
      archiveRequired: !!selected.archive,
      encrypted: !!selected.encrypted,
      ...(selected.encrypted ? {encryptionMethod: 'AES-128', keyFormat: 'identity'} : {})
    } : {})
  });
}

export function showInspection(page, scope) {
  const {inspection} = page;
  const titles = {
    passed: '파일 검사 완료',
    warning: '파일 검사 · 재생 확인 필요',
    failed: '파일 검사 실패',
    canceled: '파일 검사 취소'
  };
  const warnings = {
    TIMELINE_GAP: '250ms보다 큰 시간 공백이 있습니다.',
    TIMELINE_REORDER: '시간 순서가 크게 바뀌는 구간이 있습니다.',
    LATE_TRACK_START: '늦게 시작하는 트랙이 있습니다.',
    DURATION_DIFFERENCE: '재생목록과 파일의 재생 시간 차이가 있습니다.',
    TRACK_END_DIFFERENCE: '영상과 음성의 끝나는 시간이 다릅니다.'
  };

  $('inspection-result').hidden = false;
  $('inspection-result').dataset.result = inspection.status;
  $('inspection-title').textContent = titles[inspection.status] || '파일 검사';
  $('inspection-summary').textContent = inspection.checkedPackets
    ? `${scope} · 영상 ${inspection.videoTracks}개 · 음성 ${inspection.audioTracks}개 · ${(inspection.durationMs / 1000).toFixed(1)}초 · ${inspection.checkedPackets.toLocaleString()}개 패킷 확인`
    : scope;
  $('inspection-note').textContent = inspection.status === 'passed'
    ? 'MP4 구조·트랙·패킷 수·영상/음성 데이터 일치와 시간축을 확인했습니다. 실제 재생·청취 검사는 아닙니다.'
    : inspection.status === 'canceled'
      ? '파일은 저장되어 있습니다. 검사만 취소했습니다. 저장된 MP4의 재생 상태를 확인해 주세요.'
      : inspection.status === 'failed'
        ? '파일은 저장되어 있습니다. 검사를 통과하지 못했으므로 재생 상태와 아래 진단 정보를 확인해 주세요.'
        : inspection.warningCodes.map(code => warnings[code]).filter(Boolean).join(' ') + ' 파일을 재생해 해당 지점을 확인해 주세요.';
}

export function resetFailure(page) {
  page.failure = {};
  if (!$('diagnostic-detail').open) $('diagnostic-detail').hidden = true;
  else $('diagnostic-text').textContent = buildReport(page);
}

export function showFailure(page, error) {
  if (page.stage === 'file-save' && /^[A-Z_]+$/.test(error.code || '')) {
    error = hlsError(error.code, downloadError(error.code));
  }
  page.failure = failureDetails(error, page.stage);
  page.failure.requestMode = page.requestMode;
  const code = page.failure.errorCode;
  const reason = page.failure.reason || '';
  const canceled = code === 'CANCELED' || code === 'USER_CANCELED';
  const recovery = playerKeyRecoveryHint(page.failure, page.sourceDiagnostics, page.keyDiagnostics);
  page.status(
    code && !reason.includes(`(${code})`) ? `${reason} (${code})` : reason,
    !canceled,
    canceled ? 'canceled' : /^SOURCE_/.test(code) ? 'reconnect' : 'error',
    recovery
  );
  $('diagnostic-detail').hidden = false;
  $('diagnostic-text').textContent = buildReport(page);
}
