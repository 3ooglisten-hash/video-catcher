import {createPlayerKeyRequest,failedSegmentKeyContext} from './player-key-request.mjs';
import './page-session.mjs';
import {progressStatus} from './progress-ui.mjs';
import {createSaveUI,playerKeyRecoveryHint} from './save-ui.mjs';
import {loadPlaylist, parsePlaylistResponse, assemble} from './hls-core.mjs';
import {streamHls} from './hls-stream.mjs';
import {streamHlsArchive,assembleHlsArchive} from './hls-archive.mjs';
import {streamHlsMp4,assembleHlsMp4} from './hls-mp4.mjs';
import {inspectMp4File} from './mp4-inspection.mjs';
import {formatBytes,fileName} from './media.mjs';
import {bindSaveName} from './save-name.mjs';
import {waitForDownload, diagnostic} from './download-utils.mjs';
import {hlsError, failureDetails, canRetryInOriginalPage} from './hls-errors.mjs';
import {downloadError} from './request-context.mjs';
import {createPageFetch} from './hls-page-fetch.mjs';
import {createHlsFetch} from './hls-request.mjs';
import {assertRequestTarget} from './network-security.mjs';
import {buildPlayerKeySnapshotGroups,playerKeySnapshotPosition,summarizePlayerKeySnapshot} from './player-key-snapshot.mjs';
const $ = id => document.getElementById(id);
const jobId = location.hash.slice(1);
let job, saveName, variants = [], selected, controller, loading, busy = false, failure = {}, stage = 'context-setup';
let requestMode = 'extension', firstAttempt = null, sourceDiagnostics = {}, keyDiagnostics = {};
let saveMode=typeof window.showSaveFilePicker==='function' ? 'hls-mp4-to-file' : 'hls-mp4-buffer';
let trackInfo={};
const playerCryptoKeys=new Map();
let inspection={},retryTotal=0,privacyAccepted=false,pageRetryAvailable=false,pendingOrigins=[],pendingVariantApproval=false;
let resolveKeySnapshotAction=null;
const pageFetch = createPageFetch(jobId,{onSource:value=>sourceDiagnostics={...sourceDiagnostics,...value}});
const playerKey=createPlayerKeyRequest(jobId,{onSource:value=>sourceDiagnostics={...sourceDiagnostics,...value},onWait:value=>{
  keyDiagnostics={...keyDiagnostics,playerKeyWait:value.state};
  if(value.state==='waiting'){
    const paused=value.sourcePlayingCount===0?' 원본 영상이 정지 상태라면 키가 준비되지 않을 수 있습니다.':'';
    status(`선택한 원본 플레이어의 메모리 캐시에서 이 구간의 AES 키를 기다립니다. 최대 ${Math.ceil(value.maxWaitMs/1000)}초 동안 확인합니다. 원본 탭에서 해당 구간을 재생하면 키가 캐시에 들어올 수 있습니다. 확장은 키 주소로 별도 요청을 보내지 않습니다.${paused}`,false,'preparing');
  }
}});
const activeFetch=createHlsFetch({pageFetch,playerKey,onKeyRecovery:value=>keyDiagnostics={...keyDiagnostics,...value},getMode:()=>requestMode,
  allowHttp:()=>!!job?.httpAllowed,allowedOrigins:()=>job?.allowedOrigins || [],
  onPageRequest:()=>status('사용자가 선택한 원본 페이지 경로로 요청하고 있습니다. 같은 출처의 로그인 쿠키가 사용될 수 있습니다.',false,'receiving')});
const ui=createSaveUI();
const status = (message, error = false, state,recovery='') => { progressMessage.cancel(); ui.show(message,error,state,recovery); };
const progressMessage=progressStatus(message=>status(message));
function report() { return diagnostic(job, failure.errorCode || '', saveMode, {...failure,requestMode,firstAttempt,...sourceDiagnostics,...keyDiagnostics,...trackInfo,retryTotal,inspectionStatus:inspection.status,checkedPackets:inspection.checkedPackets,checkedDurationMs:inspection.durationMs,maxTimelineGapMs:inspection.maxGapMs,...(saveMode.startsWith('hls-mp4')?{remuxMode:'copy'}:{}),...(selected?{discontinuityCount:selected.discontinuityCount,archiveRequired:!!selected.archive,encrypted:!!selected.encrypted,...(selected.encrypted?{encryptionMethod:"AES-128",keyFormat:"identity"}:{})}:{})}); }
function showInspection(scope){
  const titles={passed:'파일 검사 완료',warning:'파일 검사 · 재생 확인 필요',failed:'파일 검사 실패',canceled:'파일 검사 취소'};
  const warnings={TIMELINE_GAP:'250ms보다 큰 시간 공백이 있습니다.',TIMELINE_REORDER:'시간 순서가 크게 바뀌는 구간이 있습니다.',LATE_TRACK_START:'늦게 시작하는 트랙이 있습니다.',DURATION_DIFFERENCE:'재생목록과 파일의 재생 시간 차이가 있습니다.',TRACK_END_DIFFERENCE:'영상과 음성의 끝나는 시간이 다릅니다.'};
  $('inspection-result').hidden=false;$('inspection-result').dataset.result=inspection.status;
  $('inspection-title').textContent=titles[inspection.status] || '파일 검사';
  $('inspection-summary').textContent=inspection.checkedPackets?`${scope} · 영상 ${inspection.videoTracks}개 · 음성 ${inspection.audioTracks}개 · ${(inspection.durationMs/1000).toFixed(1)}초 · ${inspection.checkedPackets.toLocaleString()}개 패킷 확인`:scope;
  $('inspection-note').textContent=inspection.status==='passed'?'MP4 구조·트랙·패킷 수·영상/음성 데이터 일치와 시간축을 확인했습니다. 실제 재생·청취 검사는 아닙니다.':inspection.status==='canceled'?'파일은 저장되어 있습니다. 검사만 취소했습니다. 저장된 MP4의 재생 상태를 확인해 주세요.':inspection.status==='failed'?'파일은 저장되어 있습니다. 검사를 통과하지 못했으므로 재생 상태와 아래 진단 정보를 확인해 주세요.':inspection.warningCodes.map(c=>warnings[c]).filter(Boolean).join(' ')+' 파일을 재생해 해당 지점을 확인해 주세요.';
}
function resetFailure() { failure = {}; if(!$('diagnostic-detail').open)$('diagnostic-detail').hidden=true; else $('diagnostic-text').textContent=report(); }
function showFailure(error) {
  if (stage === 'file-save' && /^[A-Z_]+$/.test(error.code || '')) error = hlsError(error.code, downloadError(error.code));
  failure = failureDetails(error, stage);
  failure.requestMode = requestMode;
  const recovery=playerKeyRecoveryHint(failure,sourceDiagnostics,keyDiagnostics);
  status(`${failure.reason} (${failure.errorCode})`, failure.errorCode !== 'CANCELED',failure.errorCode==='CANCELED'?'canceled':/^SOURCE_/.test(failure.errorCode)?'reconnect':'error',recovery);
  $('diagnostic-detail').hidden = false;
  $('diagnostic-text').textContent = report();
}
async function readPlaylist(url, signal) {
  return loadPlaylist(url,signal,activeFetch);
}
function beginLoad() {
  playerKey.clearStagedKey();
  playerCryptoKeys.clear();
  loading?.abort();
  const own = loading = new AbortController();
  resetFailure(); selected = undefined;trackInfo={};inspection={};retryTotal=0;$('inspection-result').hidden=true;
  $('key-preflight').hidden=true;
  ui.startLabel('저장 시작'); ui.result();
  status('재생목록과 저장 형식을 확인하고 있습니다.',false,'preparing');
  saveName?.refresh();
  $('start').disabled = true; $('fallback').disabled = true;$('original').disabled=true; $('summary').textContent = ''; $('retry').hidden = true;$('page-retry').hidden=true;$('page-retry-note').hidden=true;$('origin-approval').hidden=true;
  return own;
}

const sourceSnapshotErrors=new Set(['SOURCE_TAB_CLOSED','SOURCE_TAB_DISCARDED','SOURCE_CHANGED','SOURCE_FRAME_GONE','SOURCE_PERMISSION_DENIED','SOURCE_JOB_EXPIRED','SOURCE_SCRIPT_FAILED']);
function snapshotError(code){
  const messages={
    SOURCE_TAB_CLOSED:'원본 영상 탭이 닫혔습니다. 원본 페이지를 다시 열고 영상을 선택해 주세요.',
    SOURCE_TAB_DISCARDED:'원본 영상 탭이 일시 중지되었습니다. 원본 페이지를 다시 열고 영상을 선택해 주세요.',
    SOURCE_CHANGED:'원본 페이지나 선택한 플레이어 문서가 바뀌었습니다. 원본 페이지에서 영상을 다시 선택해 주세요.',
    SOURCE_FRAME_GONE:'선택한 원본 플레이어 문서를 찾을 수 없습니다. 원본 페이지에서 영상을 다시 선택해 주세요.',
    SOURCE_PERMISSION_DENIED:'원본 플레이어를 확인할 권한이 없습니다. 원본 페이지에서 확장을 다시 열어 주세요.',
    SOURCE_JOB_EXPIRED:'저장 작업이 만료되었습니다. 원본 페이지에서 영상을 다시 선택해 주세요.',
    SOURCE_SCRIPT_FAILED:'원본 플레이어 확인을 실행하지 못했습니다. 원본 페이지에서 영상을 다시 선택해 주세요.',
    KEY_SNAPSHOT_INVALID:'키 캐시 확인 요청을 검증하지 못했습니다. 저장 화면을 다시 열어 주세요.',
    PAGE_BUSY:'다른 원본 플레이어 작업이 진행 중입니다. 잠시 후 다시 점검해 주세요.'
  };
  return hlsError(code,messages[code]||'원본 플레이어의 키 캐시를 확인하지 못했습니다. 다시 점검하거나 그대로 저장을 진행해 주세요.',{stage:'key-snapshot'});
}
async function inspectKeySnapshot(groups,signal){
  signal?.throwIfAborted();
  const scanGroups=(groups||[]).filter(group=>group.supported&&group.contexts.length).slice(0,256);
  if(!scanGroups.length)return {ok:true,available:false,states:[]};
  const requestId=crypto.randomUUID();let timer;
  const cancel=()=>{void chrome.runtime.sendMessage({type:'CANCEL_PLAYER_KEY_CACHE',jobId,requestId}).catch(()=>{});};
  const onAbort=()=>cancel();signal?.addEventListener('abort',onAbort,{once:true});
  const responsePromise=chrome.runtime.sendMessage({type:'CHECK_PLAYER_KEY_CACHE',jobId,requestId,groups:scanGroups});
  const timeoutPromise=new Promise(resolve=>{timer=setTimeout(()=>resolve({ok:false,code:'KEY_SNAPSHOT_TIMEOUT'}),20_000);});
  let response;
  try{response=await Promise.race([responsePromise,timeoutPromise]);}
  catch{response={ok:false,code:'KEY_SNAPSHOT_UNAVAILABLE'};}
  finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
  if(signal?.aborted)signal.throwIfAborted();
  if(response?.code==='KEY_SNAPSHOT_TIMEOUT'){cancel();return {ok:true,available:false,states:[]};}
  if(response?.ok)return response;
  if(sourceSnapshotErrors.has(response?.code))throw snapshotError(response.code);
  if(response?.code==='PAGE_CANCELED'){signal?.throwIfAborted();return {ok:true,available:false,states:[]};}
  if(response?.code==='KEY_SNAPSHOT_INVALID'||response?.code==='PAGE_BUSY')throw snapshotError(response.code);
  return {ok:true,available:false,states:[]};
}
function showKeySnapshot(groups,result){
  const summary=summarizePlayerKeySnapshot(groups,result);
  $('key-preflight').hidden=false;
  $('key-preflight-status').textContent=summary.total
    ?`현재 확인 가능한 키: ${summary.confirmed}/${summary.total}개 선언 확인됨${summary.unconfirmed?` · 미확인 ${summary.unconfirmed}개`:''}${summary.unavailable?` · 점검 불가 ${summary.unavailable}개`:''}`
    :'암호화 키 선언 정보를 확인하지 못했습니다. 점검 불가 상태로 표시합니다.';
  const first=summary.firstNotConfirmed;
  if(first){
    const state=result?.states?.find(item=>item.id===first.id)?.state;
    const label=state==='unavailable'?'점검 불가':'미확인';
    const position=playerKeySnapshotPosition(first.startSeconds,groups.duration)||'재생 시간 확인 불가';
    $('key-preflight-position').textContent=state==='unavailable'
      ?`${label} 선언이 처음 필요한 위치: ${position}. 플레이어 구조를 읽지 못한 상태일 수 있어, 재생해도 확인되지 않을 수 있습니다.`
      :`${label} 선언이 처음 필요한 위치: ${position}. 원본 탭에서 해당 지점까지 재생한 뒤 다시 점검할 수 있습니다.`;
  }else if(summary.total){
    $('key-preflight-position').textContent='선택한 재생목록의 키 선언을 모두 확인했습니다. 캐시 변경이나 다른 저장 오류는 여전히 발생할 수 있습니다.';
  }else $('key-preflight-position').textContent='플레이어가 지원되지 않거나 선택한 원본 문서를 찾지 못하면 키 상태를 확인할 수 없습니다.';
  $('key-preflight-source').disabled=summary.confirmed===summary.total&&summary.total>0;
  $('key-preflight-recheck').disabled=false;$('key-preflight-proceed').disabled=false;$('key-preflight-cancel').disabled=false;
}
function waitForKeySnapshotAction(signal){
  return new Promise(resolve=>{
    const finish=action=>{signal?.removeEventListener('abort',onAbort);resolveKeySnapshotAction=null;resolve(action);};
    const onAbort=()=>finish('cancel');
    resolveKeySnapshotAction=finish;
    signal?.addEventListener('abort',onAbort,{once:true});
    if(signal?.aborted)onAbort();
  });
}
async function focusSourceForKeySnapshot(groups,result){
  let response;try{response=await chrome.runtime.sendMessage({type:'FOCUS_SOURCE_TAB',jobId});}
  catch{throw snapshotError('SOURCE_TAB_CLOSED');}
  if(!response?.ok)throw snapshotError(response?.code||'SOURCE_FRAME_GONE');
  const summary=summarizePlayerKeySnapshot(groups,result);
  const first=summary.firstNotConfirmed,state=first&&result?.states?.find(item=>item.id===first.id)?.state;
  const position=first&&playerKeySnapshotPosition(first.startSeconds,groups.duration)||'재생 시간 확인 불가';
  $('key-preflight-position').textContent=first
    ?state==='unavailable'
      ?'원본 탭을 열었습니다. 점검 불가는 플레이어 내부 구조 미지원일 수 있습니다. 다시 점검해도 확인되지 않을 수 있습니다.'
      :`원본 탭을 열었습니다. ${position}까지 재생한 뒤 저장 탭으로 돌아와 ‘다시 점검’을 누르세요.`
    :'원본 탭을 열었습니다. 영상이 재생된 뒤 저장 탭으로 돌아와 ‘다시 점검’을 누르세요.';
}

function availableSource(){return !!job?.sourceDocument || Number.isInteger(job?.sourceTabId);}
function offerPageRetry(error){
  const encryptedPlayerKey=error?.code==='HLS_PLAYER_KEY_NOT_READY' && error?.keyResponseFormat==='encrypted-envelope' && error?.stage==='key-fetch';
  const cacheCheckAvailable=encryptedPlayerKey && availableSource() && !!failedSegmentKeyContext(selected,error?.segmentIndex);
  pageRetryAvailable=requestMode==='extension' && availableSource() && canRetryInOriginalPage(error);
  $('retry').querySelector('span').textContent=cacheCheckAvailable?'키 캐시 다시 확인':'다시 확인';
  $('page-retry').textContent=selected?'원본 페이지 경로로 처음부터 다시 저장':'원본 페이지 경로로 다시 확인';
  $('page-retry-note').textContent=encryptedPlayerKey
    ? '사용자가 선택하면 HLS 요청을 처음부터 원본 페이지 경로로 다시 시작합니다. 같은 출처 키 요청에는 로그인 쿠키와 페이지 URL 경로·쿼리가 Referer로 포함될 수 있고, 다른 출처에는 출처만 전송됩니다. 이동 요청은 차단합니다. 플레이어 키 요청기를 실행하지 않으며, 키가 메모리에 준비되지 않았다면 다시 실패할 수 있습니다.'
    : '직접 요청이 실패했습니다. 이 경로를 선택하면 브라우저가 같은 출처의 로그인 쿠키를 사용할 수 있습니다. 영상 이동 요청은 목적지를 확인할 수 없어 중단합니다.';
  $('page-retry').hidden=!pageRetryAvailable;$('page-retry-note').hidden=!pageRetryAvailable;
}
async function recheckFailedPlayerKey(){
  const previous={...failure},target=failedSegmentKeyContext(selected,previous.segmentIndex);
  if(!target){await inspect();return;}
  keyDiagnostics={};
  busy=true;controller=new AbortController();$('start').disabled=true;$('fallback').disabled=true;$('original').disabled=true;$('quality').disabled=true;$('cancel').hidden=false;$('cancel').disabled=false;$('retry').disabled=true;
  status(`원본 플레이어 메모리에서 ${previous.segmentIndex}번 구간의 AES 키를 확인합니다. 서버에 키 주소 요청을 보내지 않습니다.`,false,'preparing');
  let bytes;
  try{
    bytes=await playerKey(target.keyURL,{signal:controller.signal,keyContext:target.keyContext});
    controller.signal.throwIfAborted();
    if(!await playerKey.stageVerifiedKey(target.keyURL,target.keyId,target.keyContext,bytes))throw hlsError('HLS_CRYPTO_UNAVAILABLE','확인한 키를 저장 탭 메모리에 안전하게 준비하지 못했습니다. 저장을 다시 확인해 주세요.',{stage:'key-fetch'});
    controller.signal.throwIfAborted();
    bytes?.fill(0);bytes=null;
    keyDiagnostics={...keyDiagnostics,playerKeyWait:'ready'};
    failure={};pageRetryAvailable=false;$('page-retry').hidden=true;$('page-retry-note').hidden=true;$('diagnostic-detail').hidden=true;$('retry').hidden=true;
      status(`원본 플레이어 캐시에서 ${previous.segmentIndex}번 구간의 키를 확인해 저장 탭 메모리에 준비했습니다. 저장을 다시 시작하면 같은 HLS 키 선언에 속한 구간을 복호화할 때 한 번 사용합니다. 다른 키 선언에는 사용하지 않으며, 키는 10분 뒤 만료됩니다.`,false,'ready');
  }catch(error){
    bytes?.fill(0);
    playerKey.clearStagedKey();
    if(controller.signal.aborted||error?.name==='AbortError'){
      status('키 캐시 확인을 취소했습니다. 영상 데이터는 받지 않았습니다.',false,'canceled');
      return;
    }
    Object.assign(error,{stage:error.stage||'key-fetch',keyResponseFormat:'encrypted-envelope',segmentIndex:previous.segmentIndex,segmentCount:previous.segmentCount,bytesReceived:previous.bytesReceived});
    showFailure(error);$('retry').hidden=false;offerPageRetry(error);
  }finally{
    busy=false;$('start').disabled=!selected;$('fallback').disabled=!selected;$('original').disabled=!selected;$('quality').disabled=variants.length<2;$('cancel').hidden=true;$('retry').disabled=false;
  }
}
function showOriginApproval(origins,variantPending=false){
  pendingOrigins=[...new Set(origins)].slice(0,32);pendingVariantApproval=variantPending;
  const list=$('origin-list');list.replaceChildren(...pendingOrigins.map(origin=>{const li=document.createElement('li');li.textContent=new URL(origin).host;return li;}));
  $('origin-approval').hidden=false;$('start').disabled=true;$('fallback').disabled=true;$('original').disabled=true;$('quality').disabled=true;
  status('새 영상 서버의 사용을 확인해 주세요.',false,'reconnect');
}
function checkPlaylistTargets(targets,variantPending=false){
  const unknown=[];const rootOrigin=new URL(job.url).origin;
  for(const {url,purpose='media'} of targets){
    const safe=assertRequestTarget(url,{allowHttp:!!job.httpAllowed,allowedOrigins:[new URL(url).origin],purpose});
    const parsed=new URL(safe);
    if(parsed.protocol==='http:' && parsed.origin!==rootOrigin)throw Object.assign(new Error('HTTP 하위 서버는 이 작업에서 허용하지 않습니다.'),{code:'HTTP_NOT_ALLOWED'});
    if(!job.allowedOrigins?.includes(parsed.origin)){
      if(parsed.protocol!=='https:')throw Object.assign(new Error('새 서버는 HTTPS 연결만 허용할 수 있습니다.'),{code:'HTTP_NOT_ALLOWED'});
      unknown.push(parsed.origin);
    }
  }
  if(unknown.length){showOriginApproval(unknown,variantPending);return false;}
  $('origin-approval').hidden=true;return true;
}
function playlistTargets(playlist){
  const targets=[];
  for(const segment of playlist?.segments || []){
    targets.push({url:segment.url});
    if(segment.init?.url)targets.push({url:segment.init.url});
    if(segment.encryption?.uri)targets.push({url:segment.encryption.uri,purpose:'key'});
    if(segment.init?.encryption?.uri)targets.push({url:segment.init.encryption.uri,purpose:'key'});
  }
  return targets;
}
async function mediaPlaylist(url, signal, depth = 0) {
  if (depth > 4) throw hlsError('HLS_NESTING_LIMIT','재생목록이 너무 깊게 연결되어 있습니다.');
  if(!checkPlaylistTargets([{url,purpose:'playlist'}],true))return null;
  const playlist = await readPlaylist(url, signal);
  if (playlist.type === 'media') return playlist;
  const variant = playlist.variants.find(v => !v.separateAudio);
  if (!variant) throw hlsError('HLS_SEPARATE_AUDIO','영상과 음성이 분리된 HLS입니다. 이 버전에서는 두 트랙을 합칠 수 없습니다.');
  return mediaPlaylist(variant.url, signal, depth + 1);
}
function finishSelection(playlist){
  selected=playlist;saveName.refresh();
  $('summary').textContent = `${Math.floor(playlist.duration / 60)}분 ${Math.floor(playlist.duration % 60)}초 · ${playlist.segments.length}개 구간 · 오디오 미확인${playlist.encrypted?' · AES-128':''}${playlist.archive?' · 구간 전환 '+playlist.discontinuityCount+'개':''}`;
  $('format-note').textContent='기본 저장은 영상·음성 패킷을 재인코딩 없이 MP4 한 파일에 담습니다. 선택한 재생목록에 포함된 트랙만 저장하며 별도 음성을 추가하지 않습니다. 중간에 코덱·해상도·음성 구성이 바뀌면 중단합니다. MP4 저장의 개별 구간 한도는 64 MiB입니다.';
  if(playlist.encrypted)$('format-note').textContent+=' AES-128 구간은 복호화하여 저장하며 키는 파일에 포함하지 않습니다. 전용 키 응답을 사용하는 영상은 원본 페이지에서 영상 화면이 나온 뒤 저장해 주세요. 개별 암호화 구간은 최대 64 MiB입니다.';
  ui.result('mp4',{remux:true});
  ui.startLabel('MP4'+(typeof window.showSaveFilePicker==='function'?' 저장':' 대체 저장'));
  $('original-label').textContent=(playlist.archive?'원본 HLS ZIP':`원본 ${playlist.extension.toUpperCase()}`)+(typeof window.showSaveFilePicker==='function'?' 저장':' 대체 저장 · 최대 512 MiB');
  $('original-note').textContent=playlist.archive?'MP4로 묶을 수 없는 영상은 재생목록과 구간을 ZIP으로 보관할 수 있습니다. 모두 압축 해제한 뒤 playlist.m3u8을 여세요. 플레이어에 따라 구간마다 끊길 수 있습니다.':'MP4로 묶지 않고 원본 구간 형식 그대로 저장합니다. 별도 변환 과정이 없는 보조 저장 방식입니다.';
  $('quality').disabled=variants.length<2;$('start').disabled=false;$('fallback').disabled=false;$('original').disabled=false;
  status('제목과 화질을 확인한 뒤 MP4로 저장하세요. 코덱은 저장을 시작하면 확인합니다.',false,'ready');
}
async function choose() {
  const own = beginLoad(); stage = 'playlist-fetch';
  status('선택한 화질을 확인하고 있습니다.');
  try {
    const variant = variants[Number($('quality').value)];
    if (!variant || variant.separateAudio) throw hlsError('HLS_SEPARATE_AUDIO','별도 오디오 합치기는 지원하지 않습니다.');
    if(!checkPlaylistTargets([{url:variant.url,purpose:'playlist'}],true))return;
    const playlist = variant.playlist || await mediaPlaylist(variant.url, own.signal);
    if(!playlist)return;
    if (own.signal.aborted) return;
    selected=playlist;
    if(!checkPlaylistTargets(playlistTargets(playlist)))return;
    finishSelection(playlist);
  } catch (error) {
    if (own.signal.aborted) return;
    showFailure(error); $('retry').hidden = false;offerPageRetry(error);
  }
}
async function inspect(usePage=false) {
  if(!privacyAccepted)return;
  const previous=variants[Number($('quality').value)];
  const own = beginLoad(); stage = 'context-setup';
  requestMode = usePage?'original-page':'extension'; if(!usePage)firstAttempt = null; sourceDiagnostics = {}; keyDiagnostics = {};$('page-retry').hidden=true;$('page-retry-note').hidden=true;
  $('quality').disabled = true;
  status('원본 페이지의 재생 요청 정보를 확인하고 있습니다.');
  try {
    const setup = await chrome.runtime.sendMessage({type:'SETUP_JOB', jobId});
    if (own.signal.aborted) return;
    if (!setup?.ok) throw hlsError('JOB_SETUP_FAILED','저장 요청을 준비하지 못했습니다. 원본 영상 페이지에서 저장 화면을 다시 열어 주세요.');
    job = setup.job || job;
    stage = 'playlist-fetch'; status(requestMode==='original-page'?'원본 페이지에서 재생목록을 읽고 있습니다.':'재생목록을 확인하고 있습니다.');
    const playlist = await readPlaylist(job.url, own.signal);
    if (own.signal.aborted) return;
    variants = playlist.type === 'master' ? playlist.variants : [{url:job.url, resolution:'원본 화질', playlist}];
    $('quality').replaceChildren(...variants.map((variant, index) => {
      const option = document.createElement('option'); option.value = index;
      option.textContent = [variant.resolution || '해상도 미표시', variant.bandwidth ? `${(variant.bandwidth / 1000000).toFixed(1)} Mbps` : '', variant.separateAudio ? '별도 오디오 · 지원 안 됨' : ''].filter(Boolean).join(' · ');
      option.disabled = !!variant.separateAudio;
      return option;
    }));
    const first = variants.findIndex(v => !v.separateAudio);
    if (first < 0) throw hlsError('HLS_SEPARATE_AUDIO','영상과 음성이 분리된 HLS입니다. 이 버전에서는 두 트랙을 합칠 수 없습니다.');
    const preserved=previous?variants.findIndex(v=>!v.separateAudio && (v.url===previous.url || (v.resolution===previous.resolution && v.bandwidth===previous.bandwidth))):-1;
    $('quality').value = String(preserved>=0?preserved:first); $('quality').disabled = variants.length < 2;
    await choose();
  } catch (error) {
    if (own.signal.aborted) return;
    showFailure(error); $('retry').hidden = false;offerPageRetry(error);
  }
}
async function start(forceBuffer=false,original=false) {
  if (!selected || busy || !privacyAccepted) return;
  const usePage=requestMode==='original-page';
  if(usePage && requestMode!=='original-page')requestMode='original-page';
  if(pageRetryAvailable && usePage)firstAttempt={errorCode:failure.errorCode || 'NETWORK_FAILED',httpStatus:failure.httpStatus || null,stage:failure.stage || 'segment-fetch',requestMode:'extension'};
  pageRetryAvailable=false;$('page-retry').hidden=true;$('page-retry-note').hidden=true;$('origin-approval').hidden=true;
  resetFailure(); keyDiagnostics = {};trackInfo={};inspection={};retryTotal=0;$('inspection-result').hidden=true; stage = 'file-picker'; busy = true; $('cancel').disabled=false; controller = new AbortController();
  controller.signal.addEventListener('abort',()=>{playerKey.clearStagedKey();playerCryptoKeys.clear();},{once:true});
  const direct=!forceBuffer && typeof window.showSaveFilePicker==='function';
  saveMode=original?(selected.archive?(direct?'hls-archive-to-file':'hls-archive-buffer'):(direct?'hls-stream-to-file':'hls-buffer')):(direct?'hls-mp4-to-file':'hls-mp4-buffer');
  const filename = original?fileName($('save-title').value.trim() || job.title,job.url,job.mime || '',selected.extension):saveName.get(); let savedFilename=filename; saveName.setBusy(true);
  ui.result(original?selected.extension:'mp4',{archive:original && selected.archive,remux:!original});
  status('저장 위치를 선택해 주세요.',false,'preparing');
  $('start').disabled = true; $('fallback').disabled = true;$('original').disabled=true; $('quality').disabled = true; $('cancel').hidden = false; $('retry').hidden = true;
  $('progress').value = 0;
  let objectURL,writable,handle,committed=false,expected,keySnapshotRequired=false;
  const check=async source=>{
    stage='mp4-verify';$('cancel').disabled=false;
    status('MP4 구조와 영상·음성 데이터를 다시 읽어 확인하고 있습니다.',false,'verifying');
    const blob=typeof source==='function'?await source():source;
    controller.signal.throwIfAborted();
    inspection=await inspectMp4File(blob,{expected,playlistDuration:selected.duration,signal:controller.signal,onProgress:({completed,count})=>{
      $('progress').setAttribute('aria-valuetext',`파일 검사 ${completed} / ${count}개 패킷`);
      progressMessage(`파일 검사 중 · ${completed.toLocaleString()} / ${count.toLocaleString()}개 패킷`);
    }});
  };
  try {
    if (direct) {
      // Keep the picker in the original click gesture, before any other await.
      handle=await window.showSaveFilePicker({suggestedName:filename,startIn:'downloads',id:'video-catcher-hls'});
      controller.signal.throwIfAborted();
      savedFilename=handle.name || filename;
    }
    if(selected.encrypted){
      keySnapshotRequired=true;
      stage='key-snapshot';
      const snapshot=buildPlayerKeySnapshotGroups(selected);
      let snapshotResult;
      $('key-preflight').hidden=false;
      $('key-preflight-source').disabled=true;$('key-preflight-recheck').disabled=true;$('key-preflight-proceed').disabled=true;$('key-preflight-cancel').disabled=false;
      $('key-preflight-status').textContent='선택한 원본 플레이어의 메모리 캐시를 확인하고 있습니다. 영상 데이터 요청은 아직 시작하지 않았습니다.';
      $('key-preflight-position').textContent='키 바이트나 키 주소 요청을 가져오지 않고 상태만 확인합니다.';
      snapshotResult=await inspectKeySnapshot(snapshot.groups,controller.signal);
      while(true){
        controller.signal.throwIfAborted();
        showKeySnapshot(snapshot.groups,snapshotResult);
        const action=await waitForKeySnapshotAction(controller.signal);
        if(action==='cancel')controller.signal.throwIfAborted();
        if(action==='proceed')break;
        $('key-preflight-source').disabled=true;$('key-preflight-recheck').disabled=true;$('key-preflight-proceed').disabled=true;$('key-preflight-cancel').disabled=false;
        if(action==='focus'){
          $('key-preflight-status').textContent='원본 탭을 확인하고 있습니다.';
          await focusSourceForKeySnapshot(snapshot.groups,snapshotResult);
          $('key-preflight-source').disabled=false;$('key-preflight-recheck').disabled=false;$('key-preflight-proceed').disabled=false;$('key-preflight-cancel').disabled=false;
          continue;
        }
        $('key-preflight-status').textContent='원본 플레이어 메모리 캐시를 다시 점검합니다. 영상 요청은 아직 시작하지 않았습니다.';
        snapshotResult=await inspectKeySnapshot(snapshot.groups,controller.signal);
      }
      $('key-preflight').hidden=true;
    }
    if(direct)writable=await handle.createWritable();
    if(keySnapshotRequired){
      let sourceCheck;try{sourceCheck=await chrome.runtime.sendMessage({type:'VERIFY_SOURCE_DOCUMENT',jobId});}catch{sourceCheck={ok:false,code:'SOURCE_FRAME_GONE'};}
      if(!sourceCheck?.ok)throw snapshotError(sourceCheck?.code||'SOURCE_FRAME_GONE');
    }
    stage='segment-fetch';
    status('영상 구간을 다운로드하고 있습니다.',false,'receiving');
    const options={signal:controller.signal,fetchImpl:activeFetch,keyCache:playerCryptoKeys,onExpected:value=>expected=value,onTracks:info=>{
      trackInfo=info;
      $('summary').textContent=`${Math.floor(selected.duration/60)}분 ${Math.floor(selected.duration%60)}초 · ${selected.segments.length}개 구간 · 영상 ${info.videoTracks}개 · ${info.audioTracks?'음성 '+info.audioTracks+'개 포함':'음성 트랙 없음'}`;
    },onProgress:({completed,count,bytes,phase,retryAttempt,retryLimit,retryDelayMs,segmentIndex})=>{
      if(phase==='commit'){if(writable){$('cancel').disabled=true;status('파일 확정 중… 완료 표시가 나올 때까지 기다려 주세요.',false,'committing');}return;}
      if(phase==='retry'){retryTotal++;status(`${segmentIndex}번 구간을 ${Math.ceil(retryDelayMs/1000)}초 뒤 다시 받습니다. 자동 재시도 ${retryAttempt} / ${retryLimit}회 · 받은 구간은 유지합니다.`,false,'retrying');return;}
      if($('task-state').dataset.state==='retrying')status('영상 구간을 다시 받고 있습니다.',false,'receiving');
      const unit=original && selected.archive?'개 미디어 파일':'개 구간';
      $('progress').setAttribute('aria-valuetext',completed+' / '+count+unit);
      $('progress').value=Math.min(99,completed/count*100);
      progressMessage(`${completed} / ${count}${unit} · ${formatBytes(bytes)} 받음${!original?' · MP4로 묶는 중':writable?' · 파일에 기록 중':''}`);
    }};
    let bytes;
    if (writable) {
      const result=await (original?(selected.archive?streamHlsArchive:streamHls):streamHlsMp4)(selected,{...options,writable});bytes=result.archiveBytes??result.bytes;committed=true;
      if(!original){
        try{await check(()=>handle.getFile());}
        catch(error){
          inspection={status:controller.signal.aborted?'canceled':'failed'};
          failure=failureDetails(hlsError(inspection.status==='canceled'?'MP4_CHECK_CANCELED':'MP4_CHECK_FAILED','파일은 저장되었지만 검사를 완료하지 못했습니다. 저장된 파일의 재생 상태를 확인해 주세요.',{stage:'mp4-verify'}));
        }
      }
    }
    else {
      const blob=await (original?(selected.archive?assembleHlsArchive:assemble):assembleHlsMp4)(selected,options);bytes=blob.size;
      if(!original)await check(blob);
      controller.signal.throwIfAborted();stage='file-save';
      objectURL=URL.createObjectURL(blob);
      status('파일을 저장하고 있습니다. 브라우저에서 저장 위치를 선택해 주세요.',false,'committing');
      const downloadId=await chrome.downloads.download({url:objectURL,filename,saveAs:true,conflictAction:'uniquify'});
      await waitForDownload(downloadId,controller.signal);
    }
    $('progress').value=100;
    playerKey.clearStagedKey();playerCryptoKeys.clear();
    ui.complete(savedFilename,saveMode);
    if(!original)showInspection(direct?'저장된 파일을 다시 읽어 검사':'브라우저에 전달한 MP4 데이터 검사');
    const needsCheck=!original&&inspection.status!=='passed';
    status(needsCheck?`파일은 저장됐습니다 · ${formatBytes(bytes)}. 아래 파일 검사 결과를 확인해 주세요.`:`저장 완료 · ${formatBytes(bytes)}.${original && selected.archive?' ZIP을 모두 풀고 playlist.m3u8을 여세요.':!original?' 파일 검사 완료. 저장한 MP4 파일 하나를 플레이어에서 여세요.':' 이제 이 탭을 닫아도 됩니다.'}`,false,needsCheck?'warning':'complete');
    if(needsCheck){$('diagnostic-detail').hidden=false;$('diagnostic-text').textContent=report();}
  } catch (error) {
    if (writable && !committed) await writable.abort().catch(()=>{});
    $('key-preflight').hidden=true;
    showFailure(error);$('retry').hidden=false;
    offerPageRetry(error);
    if(/^HLS_MP4_/.test(failure.errorCode))$('save-method').open=true;
  }
  finally {
    if (objectURL) URL.revokeObjectURL(objectURL);
    const cancelFocused=document.activeElement===$('cancel');
    busy = false; $('start').disabled = !selected; $('fallback').disabled = !selected;$('original').disabled=!selected; $('quality').disabled = variants.length < 2; $('cancel').hidden = true;
    saveName.setBusy(false);
    if(cancelFocused && selected)$('start').focus();
  }
}
$('start').addEventListener('click',()=>start());
$('fallback').addEventListener('click',()=>start(true));
$('original').addEventListener('click',()=>start(false,true));
$('cancel').addEventListener('click',() => controller?.abort());
$('key-preflight-source').addEventListener('click',()=>resolveKeySnapshotAction?.('focus'));
$('key-preflight-recheck').addEventListener('click',()=>resolveKeySnapshotAction?.('recheck'));
$('key-preflight-proceed').addEventListener('click',()=>resolveKeySnapshotAction?.('proceed'));
$('key-preflight-cancel').addEventListener('click',()=>controller?.abort());
$('quality').addEventListener('change',choose);
$('retry').addEventListener('click',()=>{
  if(failure.errorCode==='HLS_PLAYER_KEY_NOT_READY' && failure.stage==='key-fetch' && failure.keyResponseFormat==='encrypted-envelope' && selected)void recheckFailedPlayerKey();
  else void inspect();
});
$('page-retry').addEventListener('click',async()=>{
  if(!pageRetryAvailable)return;
  firstAttempt={errorCode:failure.errorCode || 'NETWORK_FAILED',httpStatus:failure.httpStatus || null,stage:failure.stage || 'playlist-fetch',requestMode:'extension'};
  requestMode='original-page';pageRetryAvailable=false;
  if(selected)await start();else await inspect(true);
});
$('approve-origins').addEventListener('click',async()=>{
  if(!pendingOrigins.length)return;
  $('approve-origins').disabled=true;
  try{
    const result=await chrome.runtime.sendMessage({type:'APPROVE_TARGET_ORIGINS',jobId,origins:pendingOrigins});
    if(!result?.ok)throw hlsError(result?.code || 'REQUEST_ORIGIN_NOT_APPROVED','영상 서버를 허용하지 못했습니다.');
    job.allowedOrigins=result.allowedOrigins;const resumeVariant=pendingVariantApproval;pendingOrigins=[];pendingVariantApproval=false;$('origin-approval').hidden=true;
    if(resumeVariant)await choose();
    else if(selected && checkPlaylistTargets(playlistTargets(selected)))finishSelection(selected);
  }catch(error){showFailure(error);offerPageRetry(error);}
  finally{$('approve-origins').disabled=false;}
});
$('diagnostic').addEventListener('click',async () => {
  try { await navigator.clipboard.writeText(report()); $('copy-status').textContent = '오류 원인과 실패 단계를 복사했습니다. 주소·토큰·페이지 제목은 포함하지 않습니다.'; }
  catch { $('diagnostic-detail').hidden = false; $('diagnostic-detail').open=true; $('diagnostic-text').textContent = report(); $('copy-status').textContent = '아래 진단 내용을 선택해 복사해 주세요.'; $('diagnostic-text').focus(); }
});
window.addEventListener('pagehide',()=>{playerKey.clearStagedKey();playerCryptoKeys.clear();controller?.abort();loading?.abort();});
window.addEventListener('beforeunload',event => { if (busy) { event.preventDefault(); event.returnValue = ''; } });
try {
  if (!/^[a-f0-9-]{36}$/.test(jobId)) throw hlsError('JOB_INVALID','올바르지 않은 작업 주소입니다.');
  job = (await chrome.storage.session.get(`job:${jobId}`))[`job:${jobId}`];
  if (!job || job.kind !== 'hls') throw hlsError('JOB_EXPIRED','작업이 만료되었습니다. 원본 페이지에서 확장프로그램을 다시 열어 주세요.');
  $('title').textContent = job.title || 'HLS 영상'; $('host').textContent = new URL(job.url).hostname;
  $('http-option').hidden=!job.url.startsWith('http://');
  saveName = bindSaveName(job,() => selected?'mp4':undefined);
  ui.mode();
  status('네트워크 안내를 확인하기 전에는 재생목록이나 영상 서버에 요청하지 않습니다.',false,'preparing');
} catch (error) { showFailure(error); }
$('privacy-ack').addEventListener('change',updatePrivacyButton);
$('allow-http').addEventListener('change',updatePrivacyButton);
function updatePrivacyButton(){
  const http=!$('http-option').hidden;
  $('privacy-continue').disabled=!$('privacy-ack').checked || (http && !$('allow-http').checked) || busy;
}
$('privacy-continue').addEventListener('click',async()=>{
  if($('privacy-continue').disabled || !job)return;
  $('privacy-continue').disabled=true;
  try{
    const allowHttp=!$('http-option').hidden && $('allow-http').checked;
    const result=await chrome.runtime.sendMessage({type:'ACKNOWLEDGE_NETWORK',jobId,allowHttp});
    if(!result?.ok)throw hlsError(result?.code || 'SOURCE_JOB_EXPIRED','네트워크 안내를 확인하지 못했습니다.');
    privacyAccepted=true;job.networkAcknowledged=true;job.httpAllowed=allowHttp;$('privacy-gate').hidden=true;
    await inspect();
  }catch(error){showFailure(error);$('retry').hidden=true;updatePrivacyButton();}
});
