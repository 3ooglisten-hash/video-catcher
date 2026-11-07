export const PREFIX_LIMIT=8192;
export const responseError=(code,safeMessage)=>Object.assign(new Error(safeMessage),{code,safeMessage});
export function bodyKind(bytes) {
  const text=new TextDecoder().decode(bytes.subarray(0,PREFIX_LIMIT)).replace(/^\uFEFF/,'').trimStart();
  if (!text) return 'empty';
  if (/^#EXTM3U(?:\s|$)/.test(text)) return 'hls';
  if (/^(?:<\?xml[^>]*>\s*)?<MPD\b/i.test(text)) return 'dash';
  if (/^(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html\b|html\b|head\b|body\b|script\b|meta\b|form\b|!--)/i.test(text)) return 'html';
  if (/^[{[]\s*(?:["}\]{[]|(?:true|false|null|[-\d]))/.test(text)) return 'json';
  const ascii=(start,end)=>String.fromCharCode(...bytes.subarray(start,end));
  if (['ftyp','moov','mdat','wide','free'].includes(ascii(4,8)) || ascii(0,4)==='OggS' ||
      (ascii(0,4)==='RIFF' && ascii(8,12)==='AVI ') ||
      (bytes[0]===0x1a && bytes[1]===0x45 && bytes[2]===0xdf && bytes[3]===0xa3)) return 'media';
  return 'other';
}
export function validateFilePrefix(prefix,mime='') {
  const kind=bodyKind(prefix);
  if (['html','json','empty'].includes(kind) || (/text\/html|application\/(?:json|xhtml)/i.test(mime) && kind!=='media'))
    throw responseError('NOT_VIDEO','영상 대신 로그인·오류 문서가 반환되었거나 영상 본문을 확인하지 못했습니다. 원본 페이지에서 재생 상태를 확인해 주세요.');
  if (['hls','dash'].includes(kind)) throw responseError('PLAYLIST_AS_FILE','일반 파일이 아닌 재생목록입니다. 확장 목록에서 HLS 항목을 선택해 주세요.');
  return kind;
}
function integer(value) {return /^\d+$/.test(value || '') && Number.isSafeInteger(Number(value)) ? Number(value) : null;}
export function responseLength(response,{range,wholeFile=false}={}) {
  const lengthHeader=response.headers.get('content-length');
  const length=lengthHeader===null ? null : integer(lengthHeader);
  if (lengthHeader!==null && length===null) throw responseError('SIZE_MISMATCH','서버가 올바르지 않은 파일 크기를 반환했습니다.');
  const encoded=!!response.headers.get('content-encoding') && response.headers.get('content-encoding').toLowerCase()!=='identity';
  if (response.status===206) {
    const match=/^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') || '');
    const start=match && integer(match[1]),end=match && integer(match[2]),total=match && (match[3]==='*'?null:integer(match[3]));
    if (!match || start===null || end===null || end<start || !Number.isSafeInteger(end-start+1) ||
        (match[3]!=='*' && (total===null || end>=total)) || encoded ||
        (range && (start!==range.start || end!==range.end)) ||
        (wholeFile && (start!==0 || total===null || end+1!==total)) || (!range && !wholeFile))
      throw responseError('PARTIAL_RESPONSE','서버가 전체 파일 또는 요청한 바이트 범위를 반환하지 않았습니다. 불완전한 파일은 저장하지 않았습니다.');
    const expected=end-start+1;
    if (length!==null && length!==expected) throw responseError('SIZE_MISMATCH','서버의 파일 크기와 바이트 범위가 일치하지 않습니다.');
    return expected;
  }
  if (range) throw responseError('PARTIAL_RESPONSE','서버가 요청한 바이트 범위를 제공하지 않았습니다.');
  return encoded ? null : length;
}
// Wait only for network work. A slow disk does not consume this timeout.
export function idleNetwork(signal,milliseconds=45000) {
  const controller=new AbortController();let timer;
  const abort=()=>controller.abort(signal.reason);
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  return {signal:controller.signal,async wait(task) {
    controller.signal.throwIfAborted();
    timer=setTimeout(()=>controller.abort(new DOMException('Timeout','TimeoutError')),milliseconds);
    let rejectAbort;const canceled=new Promise((_,reject)=>{rejectAbort=()=>reject(controller.signal.reason);controller.signal.addEventListener('abort',rejectAbort,{once:true});});
    try {return await Promise.race([Promise.resolve().then(task),canceled]);}
    finally {clearTimeout(timer);controller.signal.removeEventListener('abort',rejectAbort);}
  },dispose(){clearTimeout(timer);signal?.removeEventListener('abort',abort);}};
}
// Consume only a finite prefix, then replay it without cloning a whole response.
// The native reader is canceled on rejection, cancellation or consumer cancel.
export async function checkedResponse(response,{signal,mode='file'}={}) {
  if (!response.ok || !response.body) return response;
  const reader=response.body.getReader(),network=idleNetwork(signal),prefix=new Uint8Array(PREFIX_LIMIT);
  let length=0,rest,ended=false,disposed=false;
  const cleanup=()=>{if(disposed)return;disposed=true;network.dispose();signal?.removeEventListener('abort',cancel);reader.releaseLock();};
  const cancel=()=>{void reader.cancel(signal?.reason).catch(()=>{});};
  signal?.addEventListener('abort',cancel,{once:true});
  try {
    while(length<PREFIX_LIMIT) {
      const next=await network.wait(()=>reader.read());network.signal.throwIfAborted();
      if(next.done){ended=true;break;}
      const count=Math.min(PREFIX_LIMIT-length,next.value.length);prefix.set(next.value.subarray(0,count),length);length+=count;
      if(count<next.value.length)rest=next.value.subarray(count);
    }
    const head=prefix.subarray(0,length),kind=bodyKind(head);
    if(mode==='none'){}
    else if(mode==='file')validateFilePrefix(head,response.headers.get('content-type') || '');
    else if(!(mode==='hls-key' && ended && length===16) && ['html','json','empty'].includes(kind))throw Object.assign(responseError('HLS_HTML_RESPONSE','영상 대신 로그인·오류 문서가 반환되었습니다. 원본 페이지에서 재생 상태를 확인해 주세요.'),{bodyKind:kind});
    let sent=false;
    const body=new ReadableStream({async pull(controller){
      try {
        signal?.throwIfAborted();
        if(!sent){sent=true;if(head.length){controller.enqueue(head);return;}}
        if(rest?.length){controller.enqueue(rest);rest=null;return;}
        if(ended){cleanup();controller.close();return;}
        const next=await reader.read();signal?.throwIfAborted();
        if(next.done){ended=true;cleanup();controller.close();}else controller.enqueue(next.value);
      } catch(error){cancel();cleanup();controller.error(error);}
    },cancel(){cancel();cleanup();}},{highWaterMark:0});
    const result=new Response(body,{status:response.status,headers:response.headers});
    Object.defineProperty(result,'url',{value:response.url});return result;
  } catch(error){cancel();cleanup();throw Object.assign(error,{httpStatus:response.status});}
}
