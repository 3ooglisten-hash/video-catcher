const params = new URLSearchParams(location.hash.slice(1));
const tabId = Number(params.get('tab')), id = Number(params.get('id'));
const target = {tabId, documentIds:[params.get('doc')]};
const token = crypto.randomUUID(), status = document.querySelector('#status'), cancel = document.querySelector('#cancel');
const progress = document.querySelector('#progress');
const started = performance.now();
const clock = seconds => [Math.floor(seconds/3600), Math.floor(seconds/60)%60, Math.floor(seconds)%60]
  .map(value => String(value).padStart(2,'0')).join(':');
function elapsed() {
  document.querySelector('#elapsed').textContent = clock((performance.now()-started)/1000);
}
let timer = setInterval(elapsed,1000);
function stage(state, title, detail) {
  document.body.dataset.state = state;
  document.querySelector('#phase').textContent = title;
  status.textContent = detail;
  if (state === 'merge') progress.removeAttribute('value');
  if (state === 'done') progress.value = 100;
  document.querySelector('#percent').textContent = progress.hasAttribute('value') ? progress.value+'%' : '';
}
async function offerRecovery({key,ends}, duration) {
  const recover = document.querySelector('#recover');
  cancel.textContent = '저장 안 함';
  recover.hidden = cancel.disabled = false;
  const shortest = Math.min(...ends.map(t => t.end));
  document.querySelector('#coverage').textContent = clock(shortest)+' / '+clock(duration);
  const differences = ends.map(({type,end}) => {
    const delta = end-duration;
    return (type==='video'?'영상':'음성')+' '+(delta>0?'+':'')+delta.toFixed(3)+'초';
  });
  stage('review','트랙 길이 확인', '원본 길이 대비 '+differences.join(', ')+'. 끝부분이 다를 수 있어요. 원본 탭을 열어 두고 10분 안에 저장하세요.');
  clearInterval(timer);
  timer = null;
  elapsed();
  const save = await new Promise(resolve => {
    const timeout = setTimeout(() => resolve(null),600000);
    function choose(value) { clearTimeout(timeout); resolve(value); }
    recover.onclick = () => choose(true);
    cancel.onclick = () => choose(false);
  });
  recover.hidden = cancel.disabled = true;
  const [reply] = await chrome.scripting.executeScript({target,args:[key,save],func:async (key,save) => {
    const mod = await import(chrome.runtime.getURL('mse-save.mjs'));
    return mod.resolveCapture(key,save);
  }});
  if (save === null || !reply?.result) throw Error('수집본 보관 시간이 지났습니다. 다시 수집해 주세요.');
  if (save) stage('saved','수집본 저장 요청 완료','다운로드 목록에서 수집본 파일과 끝부분을 확인하세요.');
  else stage('cancel','저장 취소','수집본을 삭제했습니다.');
}
let cancelled = false, tracks = [];
cancel.onclick = () => { cancelled = true; cancel.disabled = true; };
async function step(action) {
  const [entry] = await chrome.scripting.executeScript({target, world:'MAIN', args:[id, token, action],
    func:(id, token, action) => {
      try { return {result:globalThis.__videoCatcherMSE.readAhead(id,token,action)}; }
      catch (error) { return {error:error.message}; }
    }});
  if (entry.result?.error) throw Error(entry.result.error);
  return entry.result?.result;
}
try {
  const original = await chrome.tabs.get(tabId);
  let previousHelpers = 0, last = -1, lastChange = performance.now(), action = 'start';
  while (!cancelled) {
    const result = await step(action);
    if (cancelled) break;
    action = 'poll';
    if (!result || !Number.isFinite(result.duration)) throw Error('원본 페이지의 영상 정보를 확인할 수 없습니다.');
    if (Array.isArray(result.groups) || Array.isArray(result.tracks)) {
      const groups = result.groups;
      tracks = groups ? groups[0] : result.tracks;
      if (!tracks.length || tracks.length > 8 || !tracks.every(track => typeof track.url === 'string' && track.url.startsWith('blob:')))
        throw Error('영상 트랙을 열 수 없습니다.');
      cancel.disabled = true;
      document.querySelector('#mode').textContent = groups ? '3구간 병렬 수집' : '단일 구간 수집';
      stage('merge','MP4로 합치는 중','영상과 음성의 길이 및 구간 경계를 확인하고 있어요.');
      const [save] = await chrome.scripting.executeScript({target, args:[tracks,original.title,result.duration,groups ?? null],
        func:async (tracks,title,duration,groups) => {
          try { const mod = await import(chrome.runtime.getURL('mse-save.mjs'));
            if (groups) await mod.saveParallelCapture(groups,title,duration);
            else return {ok:true,recovery:await mod.saveFullCapture(tracks,title,duration)};
            return {ok:true}; }
          catch (error) { return {error:error.message}; }
        }});
      if (!save.result?.ok && groups) {
        await step('single');
        await chrome.scripting.executeScript({target,world:'MAIN',args:[tracks.map(t=>t.url)],func:urls=>globalThis.__videoCatcherMSE.release(urls)});
        tracks=[];
        previousHelpers=2; lastChange=performance.now(); last=-1; cancel.disabled=false;
        continue;
      }
      if (!save.result?.ok) throw Error(save.result?.error || 'MP4를 저장하지 못했습니다.');
      if (save.result.recovery) {
        await step('cancel').catch(() => {});
        await releaseTracks();
        await offerRecovery(save.result.recovery,result.duration);
        break;
      }
      document.querySelector('#coverage').textContent = clock(result.duration)+' / '+clock(result.duration);
      stage('done','다운로드 요청 완료','브라우저 다운로드 목록에서 파일 저장 결과를 확인하세요.');
      break;
    }
    if (!Number.isFinite(result.end)) throw Error('버퍼 위치를 확인할 수 없습니다.');
    // Dropping helpers discards their progress. Measure stalls against
    // the original player's position from this point onward.
    const fallback = previousHelpers > 0 && !result.helpers;
    previousHelpers = result.helpers;
    if (fallback || result.end > last) { last = result.end; lastChange = performance.now(); }
    if (performance.now()-lastChange > 45000) throw Error('45초 동안 다음 구간을 받지 못했습니다. 원본 탭의 재생 상태를 확인해 주세요.');
    const percent = Math.min(99,Math.floor(100*result.end/result.duration));
    progress.value = percent;
    document.querySelector('#coverage').textContent = clock(result.end)+' / '+clock(result.duration);
    document.querySelector('#mode').textContent = result.helpers ? '3구간 병렬 수집' : '단일 구간 수집';
    if (document.body.dataset.state !== 'collect' || fallback)
      stage('collect','영상 수집 중',fallback ? '단일 구간으로 전환했어요. 원본 탭을 열어 두세요.' : '원본 탭을 열어 두세요. 수집 중에는 재생이 일시정지됩니다.');
    document.querySelector('#percent').textContent = percent+'%';
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (cancelled) stage('cancel','수집 취소','수집을 취소했습니다. 이 탭을 닫아도 됩니다.');
} catch (error) { stage('error','저장 중단',error.message); }
finally {
  clearInterval(timer);
  if (timer !== null) elapsed();
  cancel.hidden = true;
  const close = document.querySelector('#close');
  close.hidden = false;
  close.onclick = () => window.close();
  cancel.disabled = true;
  await step('cancel').catch(() => {});
  await releaseTracks();
}
async function releaseTracks() {
  if (tracks.length) await chrome.scripting.executeScript({target,world:'MAIN',args:[tracks.map(t=>t.url)],
    func:urls => globalThis.__videoCatcherMSE?.release(urls)}).catch(() => {});
  tracks = [];
}
