import {waitForDownload} from './download-utils.mjs';
import {queue} from './mp4-queue.mjs';
import {smart} from './mp4-engine.mjs';
import {diagnose,forget,recordRun,digest,siteMode} from './mp4-store.mjs';
const params = new URLSearchParams(location.hash.slice(1));
const tabId = Number(params.get('tab')), id = Number(params.get('id'));
const target = {tabId, documentIds:[params.get('doc')]};
const token = crypto.randomUUID(), status = document.querySelector('#status'), cancel = document.querySelector('#cancel');
const progress = document.querySelector('#progress');
let started = performance.now();
const pause=document.querySelector('#pause');
const note=document.querySelector('#checkpoint');
const diagnosis=document.querySelector('#diagnosis');
const controller=new AbortController();
const tailDelay=([15,30,45].includes(Number(params.get('delay')))?Number(params.get('delay')):15)*1000;
let paused=false;
pause.onclick=()=>{
  wasPaused=true;
  paused=!paused;
  pause.textContent=paused?'이어받기':'일시정지';
  legacy.disabled=paused;
  saveTail.disabled=paused;
  samples.length=0;
  stage(paused?'paused':'collect',paused?'일시정지':'영상 수집 중',
    paused?'현재 요청이 끝나면 수집을 멈춥니다. 원본 탭을 열어 두세요.':'수집을 계속합니다.');
};
const history=[];
function graph(rate,now) {
  if (history.length && now-history.at(-1).now<900) return;
  history.push({now,rate});
  while (history[0].now<now-60000) history.shift();
  document.querySelector('#plot').hidden=false;
  const canvas=document.querySelector('#chart'), c=canvas.getContext('2d');
  c.clearRect(0,0,1080,100);
  const max=Math.max(.001,...history.map(x=>x.rate));
  c.beginPath();
  const scale=1080/Math.max(5000,now-history[0].now);
  for (const point of history) c.lineTo(1080-(now-point.now)*scale,96-point.rate/max*90);
  c.strokeStyle=getComputedStyle(progress).getPropertyValue('--accent');
  c.lineWidth=4;
  c.stroke();
  c.lineTo(1080,100);
  c.lineTo(1080-(now-history[0].now)*scale,100);
  c.globalAlpha=.15;
  c.fillStyle=c.strokeStyle;
  c.fill();
  c.globalAlpha=1;
}
function problem(error) {
  diagnosis.hidden=false;
  diagnosis.textContent=diagnose(error.message);
}
function notify(partial) {
  chrome.notifications.create({type:'basic',iconUrl:chrome.runtime.getURL('icons/128.png'),
    title:'Video Catcher',message:partial?'수집본 MP4 저장 완료 · 끝부분을 확인하세요.':'전체 MP4 저장 완료'}).catch(()=>{});
}

let fallbackKey,siteKey,runDuration,runWidth=3,runMode,confirmed=false,wasPaused=false;
async function learn() {
  if ((!confirmed && document.body.dataset.state!=='error') || wasPaused || !siteKey || !(runDuration>=180) || !['smart','start','fast','classic','solo'].includes(runMode)) return;
  const profile=(await chrome.storage.local.get(siteKey))[siteKey];
  await chrome.storage.local.set({[siteKey]:recordRun(profile,runMode,(performance.now()-started)/1000,runDuration,runWidth,confirmed)});
}
async function confirmLegacy(url,partial) {
  if (typeof url!=='string' || !url.startsWith('blob:')) return;
  for (let i=0;i<12;i++) {
    const [item]=await chrome.downloads.search({url,limit:1});
    if (item?.url===url) {
      await waitForDownload(item.id);
      if (fallbackKey) await forget(fallbackKey).catch(()=>{});
      confirmed=!partial;
      notify(partial);
      return;
    }
    await new Promise(r=>setTimeout(r,200));
  }
}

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
  if (save) await confirmLegacy(reply.result,true);
  if (save) stage('saved','수집본 저장 요청 완료','다운로드 목록에서 수집본 파일과 끝부분을 확인하세요.');
  else stage('cancel','저장 취소','수집본을 삭제했습니다.');
}
let cancelled = false, tracks = [];
cancel.onclick = () => { cancelled = true; controller.abort(); cancel.disabled = true; };
const policy = params.get('mode');
const legacy = document.querySelector('#legacy');
const strategy = document.querySelector('#strategy');
const saveTail=document.querySelector('#save-tail');
let tailRequested=false;
saveTail.onclick=()=>{ tailRequested=true; saveTail.disabled=true; };
let switchRequested = false;
legacy.onclick = () => { switchRequested = true; legacy.disabled = true; };
const samples = [];
function metrics(result) {
  const now=performance.now();
  const prev=samples.at(-1);
  if (prev && (prev.end>result.end || prev.bytes>result.bytes || prev.retries!==result.retries ||
      prev.helpers!==result.helpers)) samples.length=0;
  samples.push({now,end:result.end,bytes:result.bytes,retries:result.retries,helpers:result.helpers});
  while (samples.length>2 && samples[1].now<now-8000) samples.shift();
  const first=samples[0], seconds=(now-first.now)/1000, gained=result.end-first.end;
  if (seconds>=1) graph((result.bytes-first.bytes)/seconds/1e6,now);
  document.querySelector('#rate').textContent = seconds>=1 ?
    ((result.bytes-first.bytes)/seconds/1e6).toFixed(2)+' MB/s' : '측정 중';
  document.querySelector('#eta').textContent = seconds>=2 && gained>0 ?
    clock(Math.ceil((result.duration-result.end)*seconds/gained)) : '계산 중';
  document.querySelector('#active').textContent = result.active+' / '+(1+result.helpers)+'구간';
  legacy.hidden = !result.adaptive || !result.helpers;
  strategy.hidden = legacy.hidden && !result.retries;
  document.querySelector('#policy').textContent = (result.adaptive?'자동 최적화':'기존 방식')+
    (result.retries?' · 구간 재시도 '+result.retries+'회':'');
}
function stopMetrics() {
  pause.hidden=true;
  saveTail.hidden=true;
  strategy.hidden=true;
  for (const name of ['rate','eta','active']) document.getElementById(name).textContent='—';
}
async function step(action) {
  const [entry] = await chrome.scripting.executeScript({target, world:'MAIN', args:[id, token, action],
    func:(id, token, action) => {
      try { return {result:globalThis.__videoCatcherMSE.readAhead(id,token,action)}; }
      catch (error) { return {error:error.message}; }
    }});
  if (entry.result?.error) throw Error(entry.result.error);
  return entry.result?.result;
}
async function execute() {
  started=performance.now();
  const original = await chrome.tabs.get(tabId);
  runMode=policy;
  if (!original.incognito && original.url && /^https:\/\/yasyadong0[45]\.tv\//.test(original.url))
    siteKey='mp4-site:'+await digest(new URL(original.url).origin);
  let restoreRoot=false,classic=false;
  if (policy==='fast' && siteKey) {
    runMode=siteMode((await chrome.storage.local.get(siteKey))[siteKey]);
    if (runMode==='classic') {
      classic=true;
      note.hidden=false;
      note.textContent='최근 성공률과 소요 시간을 반영해 기존 3구간으로 시작합니다.';
    }
  }
  pause.hidden=false;
  stage('collect','영상 수집 중','원본 탭을 열어 두세요.');
  if (policy==='smart') {
    const handled=await smart({target,id,token,original,tailDelay,
      cancelled:()=>cancelled, paused:()=>paused, legacy:()=>switchRequested, finish:()=>tailRequested,
      useAuto() {
        runMode='start';
        note.hidden=false;
        note.textContent='이 사이트에서 더 빨랐던 기존 자동 방식을 사용합니다.';
      },
      width(value) { runWidth=value; },
      reduce() {
        switchRequested=false;
        status.textContent='완료 구간은 유지하고 남은 구간을 정상 플레이어에 배정합니다.';
      },
      report(result,info) {
        if (info.resumed) wasPaused=true;
        runDuration=result.duration;
        metrics(result);
        note.hidden=false;
        note.textContent=(info.resumed?'복구 '+info.resumed+'개 · ':'')+(info.store?'보관':'수집')+' '+info.done+' / '+info.total+'개 · 연결 '+info.joined+'개'+(info.learned?' · 사이트 기록 반영':'');
        progress.value=Math.min(99,Math.floor(100*result.end/result.duration));
        document.querySelector('#percent').textContent=progress.value+'%';
        document.querySelector('#mode').textContent='하이브리드 · '+(result.helpers+1)+'구간';
        document.querySelector('#coverage').textContent=clock(result.end)+' / '+clock(result.duration);
        saveTail.hidden=!result.canSaveTail;
        if (result.canSaveTail) status.textContent='마지막 구간이 '+tailDelay/1000+'초간 멈추면 수집본으로 저장합니다.';
      },
      merge() { stopMetrics(); cancel.disabled=true; stage('merge','MP4 검증 및 저장 중','영상·음성의 시간과 연결 상태를 확인하고 있어요.'); },
      success(end,duration,peak) {
        note.textContent='최대 '+peak+'구간 · Chrome에서 저장 확인';
        document.querySelector('#coverage').textContent=clock(end??duration)+' / '+clock(duration);
        if (end) progress.value=99;
        stage(end?'partial':'done',end?'수집본 저장 완료':'MP4 저장 완료',end?'마지막 약 '+Math.ceil(duration-end)+'초가 빠진 수집본입니다.':'다운로드 목록에서 확인하세요.');
        confirmed=!end;
        notify(!!end);
      },
      fallback(error,started,key) {
        fallbackKey=key;
        classic=true;
        restoreRoot=started;
        if (error && !switchRequested) problem(error);
        switchRequested=tailRequested=false;
        pause.hidden=cancel.disabled=false;
        samples.length=0;
        note.hidden=false;
        note.textContent=error?'기존 방식으로 전환했습니다.':'이 사이트의 최근 결과를 반영해 기존 방식으로 시작합니다.';
        stage('collect','영상 수집 중','원본 탭을 열어 두세요.');
      }
    });
    if (handled) return;
  }
  if (restoreRoot) await step('revert');
  let previousHelpers = 0, last = -1, lastChange = performance.now(), action = restoreRoot?'poll':classic?'classic':['fast','classic','solo'].includes(policy)?policy:'start';
  while (!cancelled) {
    if (paused) {
      do { await step('pause'); await new Promise(r=>setTimeout(r,500)); } while(paused&&!cancelled);
      await step('resume'); lastChange=performance.now();
      continue;
    }
    if (switchRequested) {
      await step('legacy');
      switchRequested=false;
      last=-1; lastChange=performance.now(); samples.length=0;
      status.textContent='기존 방식으로 전환했어요. 원본 탭을 열어 두세요.';
    }
    const finishing = tailRequested && action==='poll';
    tailRequested=false;
    const result = await step(finishing?'tail':action);
    saveTail.disabled=false;
    if (cancelled) break;
    action = 'poll';
    if (!result || !Number.isFinite(result.duration)) throw Error('원본 페이지의 영상 정보를 확인할 수 없습니다.');
    runDuration=result.duration;
    if (runMode==='fast' && result.batch?.length) {
      const batch=result.batch;
      note.hidden=false;
      note.textContent='받은 MP4 조각을 순서대로 검사하고 있습니다.';
      try {
        await chrome.scripting.executeScript({target,args:[token,batch],func:async(key,batch)=>{
          try { await (await import(chrome.runtime.getURL('mse-fast.mjs'))).warmFast(key,batch); }
          catch { /* Unsupported layouts use the existing remuxer. */ }
        }});
      } finally {
        await chrome.scripting.executeScript({target,world:'MAIN',args:[batch.map(t=>t.url)],
          func:urls=>globalThis.__videoCatcherMSE?.release(urls)});
      }
    }
    if (Array.isArray(result.groups) || Array.isArray(result.tracks)) {
      const groups = result.groups;
      tracks = groups ? groups[0] : result.tracks;
      if (!tracks.length || tracks.length > 8 || !tracks.every(track => typeof track.url === 'string' && track.url.startsWith('blob:')))
        throw Error('영상 트랙을 열 수 없습니다.');
      cancel.disabled = true;
      stopMetrics();
      document.querySelector('#coverage').textContent = clock(result.partialEnd ?? result.duration)+' / '+clock(result.duration);
      document.querySelector('#mode').textContent = groups ? groups.length+'구간 병렬 수집' : '단일 구간 수집';
      stage('merge','MP4로 합치는 중','영상과 음성의 길이 및 구간 경계를 확인하고 있어요.');
      const [save] = await chrome.scripting.executeScript({target, args:[tracks,original.title,result.duration,groups ?? null,Number.isFinite(result.partialEnd),runMode==='fast'?token:null],
        func:async (tracks,title,duration,groups,partial,fastKey) => {
          try { const mod = await import(chrome.runtime.getURL('mse-save.mjs'));
            const saved = groups ? await mod.saveParallelCapture(groups,title,duration,partial,fastKey)
              : await mod.saveFullCapture(tracks,title,duration,true,partial);
            return {ok:true,fast:saved?.fast,url:saved?.url,partialEnd:saved?.partialEnd,recovery:saved?.key?saved:null}; }
          catch (error) { return {error:error.message,retryGroup:error.retryGroup}; }
        }});
      if (!save.result?.ok && groups) {
        const failed=save.result?.retryGroup;
        const retry=Number.isInteger(failed) && failed>0 && failed<groups.length && await step('retry:'+failed);
        if (!retry) await step(groups.length>3 ? 'legacy' : 'single');
        await releaseTracks();
        previousHelpers=groups.length-1; lastChange=performance.now(); last=-1; cancel.disabled=pause.hidden=false;
        samples.length=0;
        continue;
      }
      if (!save.result?.ok) throw Error(save.result?.error || 'MP4를 저장하지 못했습니다.');
      if (runMode==='fast' && groups) {
        note.hidden=false;
        note.textContent=save.result.fast?'고속 · MP4 조각 직접 연결':'호환 병합 사용';
      }
      await confirmLegacy(save.result.url,Number.isFinite(save.result.partialEnd));
      if (Number.isFinite(save.result.partialEnd)) {
        const end=save.result.partialEnd;
        progress.value=Math.min(99,Math.floor(100*end/result.duration));
        document.querySelector('#coverage').textContent=clock(end)+' / '+clock(result.duration);
        stage('partial','수집본 저장 요청 완료','마지막 약 '+Math.ceil(result.duration-end)+'초가 빠진 MP4입니다. 다운로드 목록에서 ‘수집본_’으로 시작하는 파일을 확인하세요.');
        break;
      }
      if (save.result.recovery) {
        await step('cancel').catch(() => {});
        await releaseTracks();
        await offerRecovery(save.result.recovery,result.duration);
        break;
      }
      document.querySelector('#coverage').textContent = clock(result.duration)+' / '+clock(result.duration);
      if (runMode==='fast' && confirmed) stage('done','MP4 저장 완료','Chrome에서 파일 저장을 확인했습니다.');
      else stage('done','다운로드 요청 완료','브라우저 다운로드 목록에서 파일 저장 결과를 확인하세요.');
      break;
    }
    if (!Number.isFinite(result.end)) throw Error('버퍼 위치를 확인할 수 없습니다.');
    // Dropping helpers discards their progress. Measure stalls against
    // the original player's position from this point onward.
    const fallback = previousHelpers > result.helpers;
    if (result.end < last || samples.at(-1)?.retries !== result.retries) { last=-1; lastChange=performance.now(); }
    metrics(result);
    previousHelpers = result.helpers;
    if (fallback || result.end > last) { last = result.end; lastChange = performance.now(); }
    const stalled=performance.now()-lastChange;
    saveTail.hidden=!result.canSaveTail;
    if (stalled>=(result.canSaveTail?tailDelay:45000)) {
      if (!result.canSaveTail || finishing) throw Error('45초 동안 다음 구간을 받지 못했습니다. 원본 탭의 재생 상태를 확인해 주세요.');
      tailRequested=true;
      continue;
    }
    const percent = Math.min(99,Math.floor(100*result.end/result.duration));
    progress.value = percent;
    document.querySelector('#coverage').textContent = clock(result.end)+' / '+clock(result.duration);
    document.querySelector('#mode').textContent = result.helpers ? (runMode==='fast'?'고속 · ':'')+(result.helpers+1)+'구간 병렬 수집' : '단일 구간 수집';
    if (document.body.dataset.state !== 'collect' || fallback)
      stage('collect','영상 수집 중',fallback ? (result.helpers ? '병렬 구간을 줄여 수집을 계속합니다.' : '단일 구간으로 전환했어요. 원본 탭을 열어 두세요.') : '원본 탭을 열어 두세요. 수집 중에는 재생이 일시정지됩니다.');
    if (result.canSaveTail && stalled>=3000 && status.dataset.tail!=='yes') {
      status.dataset.tail='yes';
      status.textContent='끝부분을 기다리고 있어요. '+tailDelay/1000+'초 동안 진행이 없으면 받은 부분만 자동 저장합니다.';
    } else if (status.dataset.tail==='yes' && (!result.canSaveTail || stalled<3000)) {
      delete status.dataset.tail;
      status.textContent='수집을 계속하고 있어요. 원본 탭을 열어 두세요.';
    }
    document.querySelector('#percent').textContent = percent+'%';
    await new Promise(resolve => setTimeout(resolve, runMode==='fast'?90:200));
  }
}
try {
  stage('queue','대기열에서 기다리는 중','앞선 작업이 끝나면 자동으로 시작합니다. 원본 탭을 열어 두세요.');
  await queue(params,controller.signal,execute);
  if (cancelled) stage('cancel','수집 취소','수집을 취소했습니다.');
} catch (error) {
  if (cancelled) stage('cancel','수집 취소','수집을 취소했습니다.');
  else { problem(error); stage('error','저장 중단',error.message); }
}
finally {
  if (cancelled && fallbackKey) await forget(fallbackKey).catch(()=>{});
  stopMetrics();
  clearInterval(timer);
  if (timer !== null) elapsed();
  cancel.hidden = true;
  const close = document.querySelector('#close');
  close.hidden = false;
  close.onclick = () => window.close();
  cancel.disabled = true;
  await learn().catch(()=>{});
  if (runMode==='fast') await chrome.scripting.executeScript({target,args:[token],func:async key=>{
    (await import(chrome.runtime.getURL('mse-fast.mjs'))).clearFast(key);
  }}).catch(()=>{});
  await step('cancel').catch(() => {});
  await releaseTracks();
}
async function releaseTracks() {
  if (tracks.length) await chrome.scripting.executeScript({target,world:'MAIN',args:[tracks.map(t=>t.url)],
    func:urls => globalThis.__videoCatcherMSE?.release(urls)}).catch(() => {});
  tracks = [];
}
