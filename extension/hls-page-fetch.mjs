import {hlsError} from './hls-errors.mjs';

export function pageError(code) {
  const messages = {
    HTTP_NOT_ALLOWED:'암호화되지 않은 HTTP 요청을 차단했습니다. HTTPS 주소를 사용하거나 이 저장 작업에서만 HTTP를 명시적으로 허용해 주세요.',
    HTTP_KEY_BLOCKED:'암호화 키는 HTTP로 요청하지 않습니다. HTTPS 재생목록을 사용해 주세요.',
    REQUEST_ORIGIN_NOT_APPROVED:'재생목록이 새 서버를 참조해 요청을 보류했습니다. 표시된 서버를 확인하고 이 작업에서 허용해 주세요.',
    REQUEST_REDIRECT_BLOCKED:'서버가 다른 주소로 이동을 요청했습니다. 이동 전 목적지를 확인할 수 없어 저장을 중단했습니다.',
    REQUEST_URL_INVALID:'지원하지 않는 영상 서버 주소입니다.',
    LOCAL_NETWORK_BLOCKED:'로컬·사설 네트워크 주소 요청을 차단했습니다. 내부 NAS는 외부 영상 저장 경로에서 지원하지 않습니다.',
    NETWORK_SECURITY_UNAVAILABLE:'이 브라우저에서 공개 서버 주소를 안전하게 확인할 수 없어 직접 요청을 중단했습니다. Chrome 또는 Edge를 업데이트해 주세요.',
    SOURCE_TAB_CLOSED:'원본 영상 탭이 닫혔습니다. 영상 페이지를 다시 열고 확장에서 영상을 선택해 주세요.',
    SOURCE_TAB_UNKNOWN:'원본 영상 탭 정보가 없습니다. 원본 페이지에서 확장을 다시 열고 영상을 선택해 주세요.',
    SOURCE_TAB_DISCARDED:'브라우저가 원본 탭을 절전 처리했습니다. 원본 탭으로 돌아가 영상을 재생해 주세요.',
    SOURCE_PERMISSION_DENIED:'원본 영상 프레임에 접근할 권한이 없습니다. 확장의 사이트 접근 권한을 확인하고 원본 페이지를 새로고침해 주세요.',
    SOURCE_FRAME_GONE:'원래 영상 프레임이 사라졌습니다. 원본 페이지에서 영상을 재생하고 확장에서 다시 선택해 주세요.',
    SOURCE_SCRIPT_FAILED:'원본 영상 프레임에서 확장 코드를 실행하지 못했습니다. 원본 페이지를 새로고침하고 영상을 다시 선택해 주세요.',
    SOURCE_AMBIGUOUS:'같은 영상이 여러 프레임에서 발견되었습니다. 원하는 영상을 재생하고 확장에서 다시 선택해 주세요.',
    SOURCE_JOB_EXPIRED:'저장 작업과 탭의 연결이 만료되었습니다. 원본 페이지에서 확장을 열고 새 저장 탭을 만들어 주세요.',
    SOURCE_BRIDGE_FAILED:'확장의 원본 페이지 연결 처리와 통신하지 못했습니다. 확장을 새로고침하고 원본 페이지에서 저장 화면을 다시 열어 주세요.',
    SOURCE_UNAVAILABLE:'원본 영상 탭을 찾을 수 없습니다. 원본 페이지를 열고 다시 재생해 주세요.',
    SOURCE_CHANGED:'원본 영상 페이지가 바뀌었습니다. 확장프로그램에서 영상을 다시 선택해 주세요.',
    SOURCE_NOT_FOUND:'처음 선택한 영상 주소를 현재 페이지에서 찾지 못했습니다. 주소나 플레이어가 바뀌었을 수 있습니다.',
    SOURCE_SELECTION_STALE:'선택한 영상의 주소나 프레임이 다시 바뀌었습니다. 현재 영상 다시 찾기를 눌러 주세요.',
    PAGE_TIMEOUT:'원본 페이지의 영상 요청 시간이 초과되었습니다.',
    PAGE_CANCELED:'원본 페이지의 영상 요청을 취소했습니다.',
    PAGE_STREAM_EXPIRED:'원본 페이지의 영상 연결이 종료되었습니다. 다시 시도해 주세요.',
    PAGE_FETCH_FAILED:'원본 페이지에서도 영상 요청에 실패했습니다. 재생 상태와 사이트 접근 권한을 확인해 주세요.'
  };
  return hlsError(code in messages ? code : 'PAGE_FETCH_FAILED', messages[code] || messages.PAGE_FETCH_FAILED, {requestMode:'original-page'});
}

export function createPageFetch(jobId, {onSource = () => {}} = {}) {
  return async (url, {signal,headers,mediaStage} = {}) => {
    signal?.throwIfAborted();
    const transferId = crypto.randomUUID();
    const send = async action => {
      let result;
      try {
        result = await chrome.runtime.sendMessage({type:'PAGE_TRANSFER',jobId,transferId,action,url,purpose:mediaStage==='key-fetch'?'key':'media',
          range:new Headers(headers).get('range'), ifRange:new Headers(headers).get('if-range')});
      } catch { throw pageError('SOURCE_BRIDGE_FAILED'); }
      if (!result?.ok) throw pageError(result?.code || 'SOURCE_BRIDGE_FAILED');
      if (action!=='cancel' && result.result?.sourceDiagnostics) onSource(result.result.sourceDiagnostics);
      return result.result;
    };
    const cancel = () => { signal?.removeEventListener('abort',abort); return send('cancel').catch(() => {}); };
    const abort = () => { void cancel(); };
    signal?.addEventListener('abort',abort,{once:true});
    try {
      const result = await send('begin');
      signal?.throwIfAborted();
      if (result.code !== 'PAGE_STARTED') throw pageError(result.code);
      const body = new ReadableStream({
        async pull(controller) {
          try {
            signal?.throwIfAborted();
            const next = await send('pull');
            signal?.throwIfAborted();
            if (next.code === 'PAGE_DONE') {
              signal?.removeEventListener('abort',abort); controller.close(); return;
            }
            if (next.code !== 'PAGE_CHUNK') throw pageError(next.code);
            const binary = atob(next.data);
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            controller.enqueue(bytes);
          } catch (error) { await cancel(); controller.error(error); }
        }, cancel
      }, {highWaterMark:0});
      // Response forbids a body for 204/205/304. Cancel their source reader.
      const noBody = [204,205,304].includes(result.status);
      if (noBody) await cancel();
      const response = new Response(noBody ? null : body,{status:result.status,headers:result.headers});
      Object.defineProperty(response,'url',{value:result.url});
      return response;
    } catch (error) { await cancel(); throw error; }
  };
}
