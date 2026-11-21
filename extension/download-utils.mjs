import {diagnosticCodes} from './diagnostic-schema.mjs';
import {downloadError} from './request-context.mjs';

function downloadFailure(code) {
  const message = downloadError(code);
  return Object.assign(new Error(message), {code, safeMessage: message});
}

export async function startDownload(options) {
  let id;
  // Tell the worker which name this download should get. Another extension
  // listening to downloads.onDeterminingFilename makes Chrome ignore the
  // `filename` below and fall back to the blob URL (a UUID).
  if (typeof options?.filename === 'string' && typeof options?.url === 'string') {
    try { await chrome.runtime.sendMessage({type: 'DOWNLOAD_NAME', url: options.url, filename: options.filename, conflictAction: options.conflictAction || 'uniquify'}); } catch {}
  }
  try {
    id = await chrome.downloads.download(options);
  } catch (error) {
    const code = /cancel/i.test(error?.message || '') ? 'USER_CANCELED' : 'DOWNLOAD_START_FAILED';
    throw downloadFailure(code);
  }
  if (!Number.isSafeInteger(id) || id < 0) throw downloadFailure('DOWNLOAD_START_FAILED');
  return id;
}

export async function downloadItem(id) {
  if (!Number.isSafeInteger(id) || id < 0) return null;
  try {
    const items = await chrome.downloads.search({id});
    return items.find(item => item?.id === id) || null;
  } catch {
    return null;
  }
}

export function downloadBaseName(item) {
  const name = typeof item?.filename === 'string' ? item.filename.split(/[\\/]/).pop() : '';
  return name && name !== '.' && name !== '..' ? name : '';
}

export function waitForDownload(id, signal) {
  if (!Number.isSafeInteger(id) || id < 0) return Promise.reject(downloadFailure('DOWNLOAD_START_FAILED'));
  return new Promise((resolve,reject) => {
    const cleanup = () => { chrome.downloads.onChanged.removeListener(changed); signal?.removeEventListener('abort',abort); };
    const finish = (state,code) => {
      if (state === 'complete') { cleanup(); resolve(); }
      if (state === 'interrupted') { cleanup(); reject(downloadFailure(code || 'DOWNLOAD_INTERRUPTED')); }
    };
    const changed = delta => { if (delta.id === id) finish(delta.state?.current,delta.error?.current); };
    const abort = () => { chrome.downloads.cancel(id).catch(() => {}); cleanup(); reject(new DOMException('취소','AbortError')); };
    chrome.downloads.onChanged.addListener(changed);
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) { abort(); return; }
    chrome.downloads.search({id}).then(items => {
      if (!items.length) { cleanup(); reject(new Error('브라우저 다운로드 상태를 확인할 수 없습니다.')); }
      else finish(items[0].state,items[0].error);
    },error => { cleanup(); reject(error); });
  });
}


const enums={inspectionStatus:['passed','warning','failed','canceled'],playerKeyLoad:["cache"],playerKeyMatch:["exact-uri","segment-bound","none"],playerKeyCheck:["ready","cache-miss","key-not-cached","key-unavailable","player-not-ready","segment-mismatch"],playerKeyWait:['waiting','ready','timed-out','stopped'],keyResponseFormat:['encrypted-envelope','json'],keySource:['player-cache'],keyRecovery:['started','success','failed'],encryptionMethod:['NONE','AES-128','SAMPLE-AES','SAMPLE-AES-CTR','unknown'],keyFormat:['identity','fairplay','widevine','playready','other'],remuxMode:['copy'],stage:['key-snapshot','mp4-verify','mp4-prepare','mp4-remux','unknown','context-setup','playlist-fetch','playlist-parse','key-fetch','segment-decrypt','init-fetch','segment-fetch','file-picker','file-fetch','file-read','file-write','file-commit','file-save'],requestMode:['extension','original-page'],sourceCheck:['ready','tab-check','page-check','document-check','frame-scan','job-check','transfer-script'],sourceResolution:['failed','original-document','rediscovered-frame'],sourceEvidence:['player','resource','history','resource-history','resource-timing','playlist-hint','player-config-request','none','unknown'],sourceSelection:['current-player'],bodyKind:['html','hls','mp4','ts','unknown','empty','json','dash'],responseType:['text/html','text/plain','application/json','application/octet-stream','video/mp4','video/mp2t','video/webm','image/jpeg','application/vnd.apple.mpegurl','application/x-mpegurl']};
const numbers=['retryTotal','retryCount','checkedPackets','checkedDurationMs','maxTimelineGapMs','audioTracks','videoTracks','discontinuityCount','bytesReceived','segmentIndex','segmentCount','sourceMatches','sourceFramesScanned','sourceVideoCount','sourcePlayingCount','sourceBlobPlayers','sourceShadowRoots','currentSourceCandidates','frameCount','videoCount','playingCount','blobPlayers','configuredPlayers','requestCount','playlistHints','detectedFiles','detectedHls','detectedDash','segmentRequests','inferredPlaylists'];
const code=value=>diagnosticCodes.has(value) || /^HTTP_[1-5][0-9]{2}$/.test(value || '') ? value : value==='' ? '' : 'UNKNOWN';
function safeFailure(input={},nested=false){
 const out={};
 for(const [key,allowed] of Object.entries(enums))if(allowed.includes(input[key]))out[key]=input[key];
 for(const key of numbers)if(Number.isSafeInteger(input[key]) && input[key]>=0)out[key]=input[key];
 if(Number.isInteger(input.httpStatus) && input.httpStatus>=100 && input.httpStatus<=599)out.httpStatus=input.httpStatus;
 for(const key of ['errorCode','initialSourceError','fallbackErrorCode'])if(input[key]!==undefined)out[key]=code(input[key]);
 if(typeof input.encrypted==='boolean')out.encrypted=input.encrypted;
 if(typeof input.archiveRequired==='boolean')out.archiveRequired=input.archiveRequired;
 if(!nested && input.firstAttempt && typeof input.firstAttempt==='object')out.firstAttempt=safeFailure(input.firstAttempt,true);
 return out;
}
// No hostname, paths, free-form reasons, exception text, header values or IDs.
export function diagnostic(job,errorCode='',mode='',failure={}) {
 const safe=safeFailure(failure),error=code(errorCode || safe.errorCode || '');
 return JSON.stringify({extension:'Video Catcher',version:chrome.runtime.getManifest().version,
 browser:navigator.userAgent.match(/(?:Edg|Chrome)\/[\d.]+/g)?.join(' ') || '',
 kind:['file','hls','dash','detection'].includes(job?.kind)?job.kind:'',
 routingContextCaptured:!!job?.requestContext?.observed,refererCaptured:!!job?.requestContext?.referer,originCaptured:!!job?.requestContext?.origin,
 contextRecovery:job?.contextRecovery ? code(job.contextRecovery) : 'not-needed',sourceFrameAvailable:!!job?.sourceDocument,
 saveMode:['stream-to-file','buffer','hls-stream-to-file','hls-buffer','hls-archive-to-file','hls-archive-buffer','hls-mp4-to-file','hls-mp4-buffer','stream-tracked','hls-stream-tracked','hls-archive-tracked','hls-mp4-tracked','scan'].includes(mode)?mode:'',...safe,errorCode:error,
 ...(error?{reason:'오류 코드와 실패 단계를 확인해 주세요. 상세 설명은 저장 화면에 표시됩니다.'}:{})},null,2);
}
