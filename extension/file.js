import './page-session.mjs';
import {progressStatus} from './progress-ui.mjs';
import {createSaveUI} from './save-ui.mjs';
import {transferFile, explainTransfer} from './file-core.mjs';
import {createFileFetch} from './file-request.mjs';
import {createPageFetch,pageError} from './hls-page-fetch.mjs';
import {formatBytes} from './media.mjs';
import {bindSaveName} from './save-name.mjs';
import {waitForDownload, diagnostic} from './download-utils.mjs';
const $ = id => document.getElementById(id);
const jobId=location.hash.slice(1);
let job, saveName, busy = false, controller, errorCode = '', saveMode = '', ready = false;
let requestMode='extension', firstAttempt=null, failure={}, sourceDiagnostics={};
let sourceBusy=false,privacyAccepted=false,pageRetryAvailable=false;
const ui=createSaveUI();
function status(text,error=false,state) { progressMessage.cancel(); ui.show(text,error,state); }
const progressMessage=progressStatus(message=>status(message));
function buttons() {
  for (const id of ['start','fallback','find-source']) $(id).disabled=busy || sourceBusy || !ready || !privacyAccepted;
  for (const button of $('source-candidates').querySelectorAll('button')) button.disabled=busy || sourceBusy;
  const cancelFocused=document.activeElement===$('cancel');
  $('cancel').hidden = !busy; saveName?.setBusy(busy || sourceBusy);
  if(cancelFocused && !busy && ready)$('start').focus();
}
async function refreshSources() {
  if (busy || sourceBusy || !ready) return;
  sourceBusy=true; buttons(); $('source-panel').hidden=false;
  if(!errorCode)status('현재 플레이어를 확인하고 있습니다.',false,'reconnect'); $('source-candidates').replaceChildren();
  $('source-status').textContent='원본 페이지의 현재 플레이어를 확인하고 있습니다.';
  try {
    const found=await chrome.runtime.sendMessage({type:'FIND_FILE_SOURCES',jobId});
    if (!found?.ok) throw pageError(found?.code || 'SOURCE_BRIDGE_FAILED');
    sourceDiagnostics={...sourceDiagnostics,...found.diagnostics,currentSourceCandidates:found.candidates.length};
    $('source-status').textContent=found.candidates.length ? '현재 플레이어에서 찾은 영상입니다. 원하는 영상을 연결한 뒤 저장 시작을 눌러 주세요.' :
      found.diagnostics?.sourceBlobPlayers ? '현재 플레이어는 스트리밍 주소(blob)를 사용합니다. 확장 목록에서 HLS 영상을 선택해 주세요. 이 화면에서는 일반 파일 주소를 연결합니다.' :
      '현재 접근 가능한 플레이어에서 일반 영상 주소를 찾지 못했습니다. 원본 탭에서 원하는 영상이 표시되는지 확인한 뒤 다시 찾아 주세요.';
    for (const [index,candidate] of found.candidates.entries()) {
      const row=document.createElement('div'),label=document.createElement('p'),button=document.createElement('button');
      row.className='source-candidate';
      label.textContent=[`영상 ${index+1}`,candidate.playing ? '재생 중' : '일시 정지',candidate.host,
        candidate.width && candidate.height ? `${candidate.width}×${candidate.height}` : '',
        candidate.duration ? `${Math.floor(candidate.duration/60)}:${String(Math.floor(candidate.duration%60)).padStart(2,'0')}` : ''].filter(Boolean).join(' · ');
      button.type='button'; button.className='secondary'; button.textContent='이 영상으로 연결';
      button.addEventListener('click',()=>selectSource(candidate.id)); row.append(label,button); $('source-candidates').append(row);
    }
  } catch(error) {$('source-status').textContent=error.safeMessage || pageError('SOURCE_BRIDGE_FAILED').safeMessage;}
  finally {sourceBusy=false; buttons();}
}
async function selectSource(candidateId) {
  if (busy || sourceBusy) return;
  sourceBusy=true; buttons();
  try {
    const selected=await chrome.runtime.sendMessage({type:'SELECT_FILE_SOURCE',jobId,candidateId});
    if (!selected?.ok) throw pageError(selected?.code || 'SOURCE_BRIDGE_FAILED');
    Object.assign(job,selected.job); saveName.refresh(); ui.result(saveName.get().split('.').pop()); $('host').textContent=new URL(job.url).hostname;
    $('source-candidates').replaceChildren(); $('source-panel').hidden=true;
    privacyAccepted=false;ready=false;pageRetryAvailable=false;$('privacy-gate').hidden=false;$('privacy-ack').checked=false;$('allow-http').checked=false;
    $('http-option').hidden=!job.url.startsWith('http://');$('page-retry').hidden=true;$('page-retry-note').hidden=true;
    updatePrivacyButton();
    errorCode=''; firstAttempt=null; failure={}; sourceDiagnostics={sourceSelection:'current-player'};
    status('새 영상 주소에 대한 요청 안내를 확인해 주세요.',false,'preparing');
  } catch(error) {$('source-status').textContent=error.safeMessage || pageError('SOURCE_BRIDGE_FAILED').safeMessage;}
  finally {sourceBusy=false; buttons();}
}
async function start(forceBuffer=false,usePage=false) {
  if (!ready || busy || sourceBusy) return;
  busy=true; $('cancel').disabled=false; errorCode=''; requestMode=usePage?'original-page':'extension'; firstAttempt=null; failure={}; sourceDiagnostics={};pageRetryAvailable=false;$('page-retry').hidden=true;$('page-retry-note').hidden=true;controller=new AbortController(); buttons();
  $('progress').value=0; $('source-panel').hidden=true;
  let writable, objectURL, savedFilename;
  saveMode = !forceBuffer && typeof window.showSaveFilePicker === 'function' ? 'stream-to-file' : 'buffer';
  const hasSource=!!job.sourceDocument || Number.isInteger(job.sourceTabId);
  try {
    const filename = savedFilename = saveName.get();
    status('저장 위치를 선택해 주세요.',false,'preparing');
    if (saveMode === 'stream-to-file') {
      // Call the picker before any await that would lose the user's click gesture.
      const handle = await window.showSaveFilePicker({suggestedName:filename, startIn:'downloads', id:'video-catcher'});
      controller.signal.throwIfAborted();
      savedFilename=handle.name || filename;
      writable = await handle.createWritable();
    }
    status(usePage?'원본 페이지에서 다시 받습니다. 같은 출처의 로그인 쿠키가 사용될 수 있습니다.':'영상 서버에서 파일을 받고 있습니다.',false,'receiving');
    const fetchImpl=createFileFetch({pageFetch:hasSource?createPageFetch(jobId,{onSource:value=>sourceDiagnostics=value}):undefined,
      getMode:()=>requestMode,allowHttp:()=>!!job.httpAllowed,allowedOrigins:()=>job.allowedOrigins || []});
    const result = await transferFile(job.url,{signal:controller.signal,writable,fetchImpl,onProgress:({bytes,total,phase}) => {
      if(phase==='commit'){$('cancel').disabled=true;status('파일 확정 중… 완료 표시가 나올 때까지 기다려 주세요.',false,'committing');return;}
      if (total) $('progress').value = Math.min(99,bytes/total*100);
      else $('progress').removeAttribute('value');
      progressMessage(`${formatBytes(bytes)}${total ? ' / '+formatBytes(total) : ' · 전체 크기 미확인'} 받음 · 저장 중`);
    }});
    if (result.blob) {
      controller.signal.throwIfAborted();
      status('파일을 받았습니다. 브라우저에서 저장 위치를 선택해 주세요.',false,'committing');
      objectURL=URL.createObjectURL(result.blob);
      const id=await chrome.downloads.download({url:objectURL,filename,saveAs:true,conflictAction:'uniquify'});
      await waitForDownload(id,controller.signal);
    }
    $('progress').value=100;
    ui.complete(savedFilename,saveMode);
    status(`저장 완료 · ${formatBytes(result.bytes)}. 이제 이 탭을 닫아도 됩니다.`,false,'complete');
  } catch (error) {
    errorCode=error.code || (error instanceof TypeError ? 'NETWORK_FETCH_FAILED' : error.name === 'TimeoutError' ? 'TIMEOUT' : error.name) || 'UNKNOWN';
    failure={reason:error.safeMessage || (error instanceof TypeError ? '영상 서버에 연결하지 못했습니다.' : null),
      stage:error.stage || null,httpStatus:error.httpStatus || null,responseType:error.responseType || '',bytesReceived:error.bytesReceived || 0};
    if (writable) await writable.abort().catch(() => {});
    status(explainTransfer(error),error.name !== 'AbortError',error.name==='AbortError'?'canceled':/^SOURCE_/.test(errorCode)?'reconnect':'error');
    const retryable=['HTTP_401','HTTP_403','HTTP_404','HTTP_408','HTTP_429','HTTP_500','HTTP_502','HTTP_503','HTTP_504','NETWORK_FAILED','NETWORK_FETCH_FAILED','NOT_VIDEO','EMPTY_RESPONSE'];
    pageRetryAvailable=!usePage && hasSource && (error instanceof TypeError || retryable.includes(errorCode));
    $('page-retry').hidden=!pageRetryAvailable;$('page-retry-note').hidden=!pageRetryAvailable;
  } finally {
    if (objectURL) URL.revokeObjectURL(objectURL);
    busy=false; buttons();
  }
  if (['SOURCE_NOT_FOUND','SOURCE_FRAME_GONE','SOURCE_AMBIGUOUS'].includes(errorCode)) await refreshSources();
}
$('start').addEventListener('click',()=>start());
$('fallback').addEventListener('click',()=>start(true));
$('page-retry').addEventListener('click',()=>start(false,true));
$('cancel').addEventListener('click',()=>controller?.abort());
$('find-source').addEventListener('click',refreshSources);
$('diagnostic').addEventListener('click',async()=>{
  const report=diagnostic(job,errorCode,saveMode,{requestMode,firstAttempt,...sourceDiagnostics,...failure});$('diagnostic-text').textContent=report;
  try { await navigator.clipboard.writeText(report); $('copy-status').textContent='진단 정보를 복사했습니다. 주소·토큰·페이지 제목은 포함하지 않습니다.'; }
  catch { $('diagnostic-detail').hidden=false;$('diagnostic-detail').open=true;$('copy-status').textContent='아래 진단 내용을 선택해 복사해 주세요.';$('diagnostic-text').focus(); }
});
window.addEventListener('pagehide',()=>{controller?.abort();});
window.addEventListener('beforeunload',event=>{if(busy){event.preventDefault();event.returnValue='';}});
try {
  if (!/^[a-f0-9-]{36}$/.test(jobId)) throw new Error('올바른 작업 주소가 아닙니다.');
  job=(await chrome.storage.session.get(`job:${jobId}`))[`job:${jobId}`];
  if (!job || job.kind !== 'file') throw new Error('작업이 만료되었습니다. 원본 페이지에서 확장을 다시 열어 주세요.');
  $('title').textContent=job.title || '동영상 파일';
  saveName = bindSaveName(job);
  $('host').textContent=new URL(job.url).hostname;
  $('context').textContent=job.sourceDocument || Number.isInteger(job.sourceTabId) ? '직접 요청이 실패했을 때 원본 페이지 경로를 따로 선택할 수 있습니다. 이 경로는 같은 출처의 로그인 쿠키를 사용할 수 있습니다.' : '원본 영상 탭 정보를 찾지 못했습니다. 원본 페이지를 새로고침하고 재생한 뒤 다시 선택해 주세요.';
  $('http-option').hidden=!job.url.startsWith('http://');
  ui.mode(); ui.result(saveName.get().split('.').pop());
  ui.startLabel(typeof window.showSaveFilePicker==='function'?'저장 시작':'대체 저장');
  ready=false;privacyAccepted=false;buttons();status('네트워크 안내를 확인하기 전에는 영상 서버에 요청하지 않습니다.',false,'preparing');
} catch(error) { errorCode=error.code || error.name; status(explainTransfer(error),true); }

function updatePrivacyButton(){
  const http=!$('http-option').hidden;
  $('privacy-continue').disabled=!$('privacy-ack').checked || (http && !$('allow-http').checked) || busy || sourceBusy;
}
$('privacy-ack').addEventListener('change',updatePrivacyButton);
$('allow-http').addEventListener('change',updatePrivacyButton);
$('privacy-continue').addEventListener('click',async()=>{
  if($('privacy-continue').disabled || !job)return;
  $('privacy-continue').disabled=true;
  try{
    const allowHttp=!$('http-option').hidden && $('allow-http').checked;
    const ack=await chrome.runtime.sendMessage({type:'ACKNOWLEDGE_NETWORK',jobId,allowHttp});
    if(!ack?.ok)throw pageError(ack?.code || 'SOURCE_JOB_EXPIRED');
    const setup=await chrome.runtime.sendMessage({type:'SETUP_JOB',jobId});
    if(!setup?.ok)throw pageError(setup?.code || 'SOURCE_JOB_EXPIRED');
    job=setup.job || job;privacyAccepted=true;ready=true;$('privacy-gate').hidden=true;
    status(typeof window.showSaveFilePicker==='function'?'제목과 파일 형식을 확인한 뒤 저장을 시작하세요.':'최대 512 MiB까지 받은 뒤 브라우저에서 저장합니다.',false,'ready');buttons();
  }catch(error){status(error.safeMessage || error.message || '네트워크 안내를 확인하지 못했습니다.',true,'error');updatePrivacyButton();}
});
