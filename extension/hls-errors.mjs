export function hlsError(code, message, details = {}) {
  return Object.assign(new Error(message), {code, safeMessage:message}, details);
}

const originalPageRetryCodes=new Set(['HTTP_401','HTTP_403','HTTP_404','HTTP_408','HTTP_429','HTTP_500','HTTP_502','HTTP_503','HTTP_504','NETWORK_FAILED','HLS_HTML_RESPONSE','HLS_NOT_PLAYLIST','HLS_KEY_JSON_RESPONSE','HLS_KEY_HTML_RESPONSE']);
export function canRetryInOriginalPage(error){
  if(error?.code==='HLS_PLAYER_KEY_NOT_READY')return error.stage==='key-fetch' && error.keyResponseFormat==='encrypted-envelope';
  return originalPageRetryCodes.has(error?.code) || error instanceof TypeError;
}

export function normalizeHlsError(error, details = {}) {
  if (error?.safeMessage) return Object.assign(error, details);
  const name = error?.name;
  const fileErrors={NotAllowedError:['FILE_PERMISSION','선택한 파일에 쓸 권한이 없습니다. 저장 위치를 다시 선택해 주세요.'],SecurityError:['FILE_PICKER_SECURITY','브라우저에서 직접 저장을 허용하지 않았습니다. 대체 저장 버튼을 이용해 주세요.'],QuotaExceededError:['HLS_FILE_WRITE','저장 공간이 부족합니다. 다른 저장 위치를 선택해 주세요.']};
  if (fileErrors[name]) return hlsError(...fileErrors[name],details);
  const code = name === 'AbortError' ? 'CANCELED' : name === 'TimeoutError' ? 'NETWORK_TIMEOUT' : name === 'TypeError' ? 'NETWORK_FAILED' : 'HLS_UNEXPECTED';
  const message = code === 'CANCELED' ? '작업을 취소했습니다.' : code === 'NETWORK_TIMEOUT' ? '서버 응답 시간이 초과되었습니다. 다시 시도해 주세요.' : code === 'NETWORK_FAILED' ? '영상 서버에 연결하지 못했습니다. 원본 페이지에서 재생 상태를 확인해 주세요.' : '예상하지 못한 오류입니다. 진단 정보를 복사해 주세요.';
  return hlsError(code, message, {...details, ...(name === 'AbortError' || name === 'TimeoutError' ? {name} : {})});
}

// Every reason comes from extension code. Never include server response bodies,
// exception messages from the page, URLs, or request header values in reports.
export function failureDetails(error, stage) {
  const normalized = normalizeHlsError(error);
  return {errorCode:normalized.code, reason:normalized.safeMessage, stage:normalized.stage || stage || 'unknown',
    retryCount:normalized.retryCount, fallbackErrorCode:normalized.fallbackErrorCode, keyResponseFormat:normalized.keyResponseFormat,
    encryptionMethod:normalized.encryptionMethod, keyFormat:normalized.keyFormat,
    httpStatus:normalized.httpStatus || null, responseType:normalized.responseType || '',
    bodyKind:normalized.bodyKind || 'unknown', requestMode:normalized.requestMode || '',
    segmentIndex:normalized.segmentIndex ?? null, segmentCount:normalized.segmentCount ?? null,
    ...(Number.isSafeInteger(normalized.discontinuityCount)?{discontinuityCount:normalized.discontinuityCount}:{}),
    ...(Number.isFinite(normalized.bytesReceived) ? {bytesReceived:normalized.bytesReceived} : {})};
}
