const params = new URLSearchParams(location.hash.slice(1));
const tabId = Number(params.get('tab')), id = Number(params.get('id'));
const target = {tabId, documentIds:[params.get('doc')]};
const token = crypto.randomUUID(), status = document.querySelector('#status'), cancel = document.querySelector('#cancel');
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
  let last = -1, lastChange = performance.now(), action = 'start';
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
      status.textContent = '영상·음성 구간을 검증하고 MP4로 합치는 중…';
      const [save] = await chrome.scripting.executeScript({target, args:[tracks,original.title,result.duration,groups ?? null],
        func:async (tracks,title,duration,groups) => {
          try { const mod = await import(chrome.runtime.getURL('mse-save.mjs'));
            if (groups) await mod.saveParallelCapture(groups,title,duration);
            else await mod.saveFullCapture(tracks,title,duration);
            return {ok:true}; }
          catch (error) { return {error:error.message}; }
        }});
      if (!save.result?.ok && groups) {
        await step('single');
        await chrome.scripting.executeScript({target,world:'MAIN',args:[tracks.map(t=>t.url)],func:urls=>globalThis.__videoCatcherMSE.release(urls)});
        tracks=[];
        lastChange=performance.now(); last=-1; cancel.disabled=false;
        continue;
      }
      if (!save.result?.ok) throw Error(save.result?.error || 'MP4를 저장하지 못했습니다.');
      document.querySelector('progress').value = 100;
      status.textContent = '전체 MP4 다운로드를 요청했습니다. 브라우저 다운로드 목록에서 확인하세요.';
      break;
    }
    if (!Number.isFinite(result.end)) throw Error('버퍼 위치를 확인할 수 없습니다.');
    if (result.end > last) { last = result.end; lastChange = performance.now(); }
    if (performance.now()-lastChange > 45000) throw Error('45초 동안 다음 구간을 받지 못했습니다. 원본 탭의 재생 상태를 확인해 주세요.');
    const percent = Math.min(99,Math.floor(100*result.end/result.duration));
    document.querySelector('progress').value = percent;
    status.textContent = '영상 수집 중 · ' + percent + '%' + (result.helpers ? ' · 다음 구간 병렬 로딩' : '');
    await new Promise(resolve => setTimeout(resolve, 350));
  }
  if (cancelled) status.textContent = '수집을 취소했습니다.';
} catch (error) { status.textContent = '저장 중단 · ' + error.message; }
finally {
  cancel.disabled = true;
  await step('cancel').catch(() => {});
  if (tracks.length) await chrome.scripting.executeScript({target,world:'MAIN',args:[tracks.map(t=>t.url)],
    func:urls => globalThis.__videoCatcherMSE?.release(urls)}).catch(() => {});
}
