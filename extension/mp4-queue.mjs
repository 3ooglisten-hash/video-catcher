import {inventory} from './mp4-store.mjs';

const prefix='mp4-task:';
export async function tasks() {
  const rows=Object.entries(await chrome.storage.session.get(null)).filter(([key])=>key.startsWith(prefix));
  const tabs=await chrome.tabs.query({});
  const live=[];
  for (const [key,row] of rows) {
    const tab=tabs.find(t=>t.id===row.tab);
    if (!tab || !tab.url?.startsWith(chrome.runtime.getURL('fast-mse.html#'))) {
      await chrome.storage.session.remove(key);
    } else live.push(row);
  }
  return live.sort((a,b)=>a.time-b.time);
}
export async function queue(params,signal,begin) {
  const tab=await chrome.tabs.getCurrent();
  const key=prefix+tab.id;
  const source=params.get('doc')+'-'+params.get('id');
  const title=(await chrome.tabs.get(Number(params.get('tab')))).title?.slice(0,100);
  const row={tab:tab.id,time:Date.now(),title,source,state:'대기 중'};
  await chrome.storage.session.set({[key]:row});
  try {
    return await navigator.locks.request('vc-mp4-queue',{signal},async()=>{
      await chrome.storage.session.set({[key]:{...row,state:'진행 중'}});
      await begin();
    });
  } finally { await chrome.storage.session.remove(key); }
}
export async function showJobs() {
  const list=document.querySelector('#mp4-pending');
  if (!list) return;
  const rows=await tasks();
  const stored=await inventory().catch(()=>new Map());
  document.querySelector('#mp4-jobs').hidden=!rows.length&&!stored.size;
  list.replaceChildren();
  for (const job of rows) {
    const item=document.createElement('li');
    const label=document.createElement('span');
    label.className='queue-name';
    label.textContent=job.title || 'MP4 작업 '+job.tab;
    const show=document.createElement('button');
    show.className='text-button';
    show.textContent=job.state+' · 보기';
    show.onclick=async()=>{const tab=await chrome.tabs.update(job.tab,{active:true});await chrome.windows.update(tab.windowId,{focused:true});};
    item.append(label,show);
    list.append(item);
  }
  document.querySelector('#mp4-restore').textContent=stored.size?
    '임시 보관 '+stored.size+'건 · 같은 원본에서 스마트 다운로드를 누르면 확인된 구간부터 이어받습니다.':'작업 탭과 원본 탭은 열어 두세요.';
  const clear=document.querySelector('#mp4-clear');
  clear.hidden=!stored.size || !!rows.length;
  clear.onclick=async()=>{
    if (!confirm('보관된 MP4 구간을 모두 삭제할까요?')) return;
    await navigator.locks.request('vc-mp4-queue',{ifAvailable:true},async lock=>{if(lock) await inventory(true);});
    await showJobs();
  };
}
