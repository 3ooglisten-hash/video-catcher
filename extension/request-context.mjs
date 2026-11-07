import {httpURL} from './media.mjs';

// Preserve only routing context already sent by the player. Never copy Cookie,
// Authorization, Range, or arbitrary request headers from another request.
export function captureContext(headers, targetURL) {
  const safe = httpURL(targetURL);
  if (!safe) return null;
  const get = name => headers.find(h => h.name.toLowerCase() === name)?.value || '';
  const observedReferer = httpURL(get('referer')) || '';
  // Extension initiated requests receive the origin only. Never retain or
  // replay a source path/query that may contain account identifiers or tokens.
  const referer = observedReferer ? new URL(observedReferer).origin + '/' : '';
  let origin = get('origin');
  if (origin !== 'null') {
    try { if (new URL(origin).origin !== origin || !httpURL(origin)) origin = ''; }
    catch { origin = ''; }
  }
  return {targetOrigin: new URL(safe).origin, referer, origin, observed: true};
}

export function contextHeaders(context, targetURL) {
  const url = httpURL(targetURL);
  if (!context?.observed || !url || new URL(url).origin !== context.targetOrigin) return [];
  const safe = captureContext([
    {name:'Referer', value:context.referer || ''}, {name:'Origin', value:context.origin || ''}
  ], url);
  return [['referer', safe.referer], ['origin', safe.origin]]
    .map(([header,value]) => value ? {header, operation:'set', value} : {header, operation:'remove'});
}

export function exactURLPattern(url) {
  return '^' + url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
}

export function downloadError(code) {
  const messages = {
    HTTP_NOT_ALLOWED:'암호화되지 않은 HTTP 요청을 차단했습니다. HTTPS 주소를 사용하거나 이 저장 작업에서만 HTTP를 명시적으로 허용해 주세요.',
    HTTP_KEY_BLOCKED:'암호화 키는 HTTP로 요청하지 않습니다. HTTPS 재생목록을 사용해 주세요.',
    REQUEST_ORIGIN_NOT_APPROVED:'재생목록이 새 서버를 참조해 요청을 보류했습니다. 표시된 서버를 확인하고 이 작업에서 허용해 주세요.',
    REQUEST_REDIRECT_BLOCKED:'서버가 다른 주소로 이동을 요청했습니다. 이동 전 목적지를 확인할 수 없어 저장을 중단했습니다.',
    REQUEST_URL_INVALID:'지원하지 않는 영상 서버 주소입니다.',
    REQUEST_MODE_UNAVAILABLE:'현재 저장 작업에서 사용할 수 있는 요청 경로가 없습니다.',
    LOCAL_NETWORK_BLOCKED:'로컬·사설 네트워크 주소 요청을 차단했습니다. 내부 NAS는 외부 영상 저장 경로에서 지원하지 않습니다.',
    SERVER_FORBIDDEN:'서버가 저장 요청을 거부했습니다. 페이지를 새로고침하고 다시 재생한 뒤 시도해 주세요.',
    SERVER_UNAUTHORIZED:'로그인 또는 영상 주소가 만료되었습니다. 원본 페이지에서 다시 재생해 주세요.',
    SERVER_BAD_CONTENT:'서버가 올바른 영상 데이터를 반환하지 않았습니다.',
    SERVER_CROSS_ORIGIN_REDIRECT:'다른 서버로 이동하는 과정에서 저장이 차단되었습니다.',
    NETWORK_FAILED:'네트워크 연결이 끊겼습니다. 연결을 확인하고 다시 시도해 주세요.',
    NETWORK_TIMEOUT:'서버 응답 시간이 초과되었습니다.',
    NETWORK_SERVER_DOWN:'영상 서버에 연결할 수 없습니다.',
    FILE_ACCESS_DENIED:'저장 폴더에 쓸 권한이 없습니다. 다른 폴더를 선택해 주세요.',
    FILE_NO_SPACE:'저장 공간이 부족합니다.',
    FILE_BLOCKED:'브라우저 또는 보안 프로그램이 파일 저장을 차단했습니다.',
    FILE_VIRUS_INFECTED:'브라우저가 파일의 보안 문제를 감지했습니다.',
    FILE_SECURITY_CHECK_FAILED:'브라우저의 파일 보안 검사를 통과하지 못했습니다.',
    DOWNLOAD_START_FAILED:'브라우저가 다운로드를 시작하지 못했습니다. 다시 시도해 주세요.',
    USER_CANCELED:'저장을 취소했습니다.',
    USER_SHUTDOWN:'브라우저가 종료되어 다운로드가 중단되었습니다.',
    SERVER_CONTENT_LENGTH_MISMATCH:'서버가 전달한 파일 크기가 예상과 다릅니다.'
  };
  return `${messages[code] || '파일 저장에 실패했습니다. 진단 정보를 복사해서 알려주세요.'} (${code || 'UNKNOWN'})`;
}
