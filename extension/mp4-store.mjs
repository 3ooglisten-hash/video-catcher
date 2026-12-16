// Work is assigned in timeline order. A free player takes the next unclaimed
// interval. Positions are stable across restarts and concurrency changes.
export function plan(duration) {
  const count=Math.max(3,Math.round(duration/165));
  return Array.from({length:count},(_,i)=>{
    const from=duration*i/count, to=duration*(i+1)/count;
    return {i,from,to,start:Math.max(0,Math.floor(from)-8),stop:Math.min(duration,to+8)};
  });
}
export function initialWidth(count,profile,connection={}) {
  const slow=connection.saveData || ['slow-2g','2g','3g'].includes(connection.effectiveType);
  const learned=profile && profile.at>Date.now()-30*86400000 && Number.isInteger(profile.width);
  return Math.min(count,slow?3:learned?Math.max(3,Math.min(4,profile.width)):3);
}
export function tuneWidth(width,speed,previous,trial=false) {
  if (!(speed>0)) return Math.max(3,width-1);
  if (previous && speed<previous*(trial?1.05:0.78)) return Math.max(3,width-1);
  return Math.min(6,width+1);
}
// Keep comparable, confirmed runs only. Normalize by media duration.
export function recordRun(profile,mode,seconds,duration,width,success=true) {
  const now=Date.now();
  const runs=(profile?.runs||[]).filter(r=>r.at>now-30*86400000).slice(-11);
  runs.push({mode,cost:seconds/duration,success,at:now});
  return {runs,at:now,width:mode==='smart'?width:profile?.width||3};
}
export function preferredMode(profile) {
  const scores=new Map();
  for (const {mode,cost,at,success} of profile?.runs||[]) {
    if (success!==false && at>Date.now()-30*86400000 && cost>0)
      scores.set(mode,((scores.get(mode)??cost)+cost)/2);
  }
  const auto=scores.get('start');
  return auto && auto*1.1<scores.get('smart')?'start':'smart';
}
export function nextIndex(waiting,last) {
  if (last==null || !waiting.length) return 0;
  // Prefer a forward seek, leaving a gap beyond the last buffered segment.
  const i=waiting.findIndex(t=>t.start>last+20);
  return i<0?0:i;
}
export function diagnose(message) {
  if (/Quota|disk|공간|저장소/i.test(message)) return '저장 공간이 부족하거나 브라우저가 임시 저장을 제한했습니다. 보관분을 정리하거나 단일 구간을 선택하세요.';
  if (/탭|프레임|document|tab|context|수집할 수|페이지|재생 상태/i.test(message)) return '원본 연결이 끊겼거나 플레이어가 변경됐습니다. 원본을 새로고침하고 같은 영상을 재생한 뒤 다시 시도하세요.';
  if (/트랙|구간 경계|화질|빠진|코덱|MSE_|조각/.test(message)) return '영상 구간이 서로 맞지 않습니다. 화질을 고정한 뒤 단일 구간으로 다시 시도하세요.';
  if (/download|파일|디스크/i.test(message)) return '브라우저 다운로드 목록에서 중단 이유와 저장 위치를 확인하세요.';
  if (/보호|암호/.test(message)) return '보호된 콘텐츠는 저장할 수 없습니다.';
  return '수집이 지연됐습니다. 원본에서 같은 시점이 재생되는지 확인하고, 반복되면 단일 구간으로 시도하세요.';
}
export async function digest(value) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
}

// Only the extension origin owns the media database. No absolute URLs,
// titles, cookies, tab ids or player keys are part of a persisted record.
let opened;
function open() {
  return opened??=new Promise((resolve,reject)=>{
    const req=indexedDB.open('vc-mp4-v1',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('parts');
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>resolve(req.result);
  });
}
async function transaction(mode,work) {
  const db=await open();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('parts',mode);
    const request=work(tx.objectStore('parts'));
    tx.oncomplete=()=>resolve(request?.result);
    tx.onabort=()=>reject(tx.error || Error('임시 저장소 오류'));
  });
}
const range=key=>IDBKeyRange.bound([key,0],[key,Number.MAX_SAFE_INTEGER]);
export const restore=key=>transaction('readonly',s=>s.getAll(range(key)));
export const forget=key=>transaction('readwrite',s=>s.delete(range(key)));
export const checkpoint=(key,part)=>transaction('readwrite',s=>s.put({...part,at:Date.now()},[key,part.i]));
export async function inventory(clear=false) {
  const groups=new Map();
  await transaction('readwrite',store=>{
    const cursor=store.openCursor();
    cursor.onsuccess=()=>{
      const c=cursor.result;
      if (!c) return;
      if (clear || c.value.at<Date.now()-3*86400000) c.delete();
      else groups.set(c.key[0],(groups.get(c.key[0])||0)+1);
      c.continue();
    };
  });
  return groups;
}

export function siteMode(profile) {
  const recent=(profile?.runs||[]).filter(r=>r.at>Date.now()-30*86400000);
  const score=mode=>{
    const runs=recent.filter(r=>r.mode===mode);
    const ok=runs.filter(r=>r.success!==false && r.cost>0);
    if (!ok.length) return Infinity;
    const avg=ok.reduce((sum,r)=>sum+r.cost,0)/ok.length;
    return avg*runs.length/ok.length;
  };
  if (recent.filter(r=>r.mode==='fast').length<2) return 'fast';
  return score('classic')*1.1<score('fast')?'classic':'fast';
}
