// Presentation only: transfers, file transactions and security stay in their existing modules.
import {buttonLabel} from './ui-elements.mjs';
const $=id=>document.getElementById(id);
const states={preparing:['준비 중','info'],ready:['저장 준비 완료','check'],receiving:['받는 중','download'],retrying:['구간 재시도 대기','refresh'],verifying:['파일 검사 중','file'],warning:['파일 저장됨 · 확인 필요','alert'],committing:['파일 확정 중','file'],complete:['저장 완료','check'],canceled:['저장 취소','stop'],error:['저장하지 못했습니다','alert'],reconnect:['원본 연결을 확인해 주세요','link']};
export function playerKeyRecoveryHint(failure,sourceDiagnostics={},keyDiagnostics={}){
 if(failure?.errorCode!=='HLS_PLAYER_KEY_NOT_READY')return '';
 const index=Number.isSafeInteger(failure.segmentIndex)&&failure.segmentIndex>0?failure.segmentIndex:null;
 const count=Number.isSafeInteger(failure.segmentCount)&&failure.segmentCount>=index?failure.segmentCount:null;
 const position=index&&count?`저장 중 ${index}/${count}번째 구간에서 멈췄습니다. `:'';
 const paused=sourceDiagnostics.playerKeyCheck==='key-not-cached'&&sourceDiagnostics.sourcePlayingCount===0;
 const playback=paused?'원본 영상은 현재 재생 중이 아닙니다. ':'';
 const waited=keyDiagnostics.playerKeyWait==='timed-out'?'메모리 캐시를 최대 30초 확인했지만 키를 찾지 못했습니다. ':'';
 const encryptedEnvelope=failure.stage==='key-fetch'&&failure.keyResponseFormat==='encrypted-envelope';
 const next=encryptedEnvelope?'원본 탭에서 막힌 구간까지 재생한 뒤 ‘키 캐시 다시 확인’을 누르세요. 키가 확인되면 ‘저장 시작’을 누릅니다.':'원본 탭에서 막힌 구간까지 재생한 뒤 ‘다시 확인’을 누르고 ‘저장 시작’을 하세요.';
 return `${playback}${position}${waited}${next} 새 저장은 처음부터 다시 받습니다. 보안을 위해 확장은 플레이어 키 주소로 별도 요청을 보내지 않습니다.`;
}
export function createSaveUI() {
 let state='preparing';
 function show(message,error=false,next,recoveryOverride='') {
  const nextState=next || (error?'error':state),changed=nextState!==state;
  state=nextState;
  const [title,icon]=states[state];
  $('task-state').dataset.state=state;$('state-title').textContent=title;
  $('state-icon').setAttribute('href',`icons/ui.svg#${icon}`);
  const code=message.match(/\s*\(([A-Z][A-Z0-9_]+)\)$/);
  const body=code?message.slice(0,code.index):message;
  const cause=['error','reconnect'].includes(state)?body.match(/^(.+?[.!?])\s+(.+)$/):null;
  $('status').textContent=cause?cause[1]:body;
  if(code){const node=document.createElement('span');node.className='error-code';node.textContent=` (${code[1]})`;$('status').append(node);}
  $('status').classList.toggle('error',error);
  $('progress').hidden=!['receiving','retrying','verifying','committing','complete','warning'].includes(state);
  if(!['receiving','retrying','verifying','committing','complete','warning'].includes(state))$('progress').removeAttribute('aria-valuetext');
  if(state==='complete')$('progress').setAttribute('aria-valuetext','저장 완료');
  if(state==='committing')$('progress').setAttribute('aria-valuetext','파일 확정 중');
  if(state==='warning')$('progress').setAttribute('aria-valuetext','파일 저장됨 · 검사 확인 필요');
  const recovery={error:'원본 탭에서 재생 상태를 확인한 뒤 다시 저장하세요. 계속 실패하면 아래 진단 정보를 확인하세요.',reconnect:'아래에서 현재 영상을 다시 찾거나, 원본 페이지에서 새 저장 설정을 여세요.',canceled:'다시 저장하면 처음부터 받습니다. 새로 선택한 파일은 비어 있을 수 있습니다.'};
  $('recovery-hint').textContent=recoveryOverride||cause?.[2]||recovery[state]||'';$('recovery-hint').hidden=!$('recovery-hint').textContent;
  $('mode').hidden=['complete','warning'].includes(state);document.querySelector('.tab-reminder').hidden=['complete','warning'].includes(state);
  $('completed-file').hidden=!['complete','warning'].includes(state);
  // Announce stage changes, never every incoming network chunk.
  if(changed)$('announcement').textContent=title+'. '+(state==='receiving'?'영상 데이터를 받고 있습니다.':message);
 }
 function result(extension,{archive=false,remux=false}={}) {
  const ext=(extension||'').toUpperCase();
  $('result-kind').textContent=ext||'FILE';
  $('result-title').textContent=archive?'HLS ZIP으로 저장':ext?`${ext} 파일로 저장`:'저장 형식 확인 중';
  $('result-description').textContent=remux?'영상·음성을 재인코딩 없이 MP4 하나로 묶습니다. 따로 합치는 프로그램이 필요 없습니다.':archive?'재생목록과 영상 구간을 함께 담습니다. ZIP을 모두 푼 뒤 playlist.m3u8을 여세요. 단일 MP4 변환 파일이 아닙니다.':ext==='TS'?'영상 구간을 TS 파일 하나에 저장합니다. TS를 지원하는 플레이어로 여세요.':ext==='MP4'?'MP4 파일 하나로 저장합니다. 원본 형식을 유지하며 재인코딩하지 않습니다.':ext?'원본 형식을 유지한 영상 파일 하나를 저장합니다.':'재생목록을 읽으면 실제 결과 파일을 안내합니다.';
 }
 function mode() {
  const direct=typeof window.showSaveFilePicker==='function';
  $('fallback').hidden=!direct;
  $('mode').textContent=direct?'저장 위치를 먼저 선택하고 파일에 직접 기록합니다.':'대체 저장 방식 · 최대 512 MiB. 받은 뒤 브라우저에서 저장 위치를 선택합니다.';
  $('method-detail').textContent=direct?'기본 저장에는 전체 512 MiB 제한이 없습니다. 저장 장치의 여유 공간이 필요합니다. 직접 저장 파일은 브라우저 다운로드 목록에 표시되지 않습니다.':'이 환경에서는 파일에 직접 기록할 수 없어 기본 버튼으로 대체 저장을 사용합니다. 전체 512 MiB 제한이 적용됩니다.';
 }
 function complete(filename,method) {
  $('completed-name').textContent=filename;
  $('completed-method').textContent=method.includes('to-file')?'선택한 폴더에 직접 저장 · 브라우저 다운로드 목록에 표시되지 않음':'브라우저 다운로드로 저장 · 다운로드 목록에서 확인';
 }
 function startLabel(text){buttonLabel($('start'),text,'download');}
 return {show,result,mode,complete,startLabel};
}
