// Build a transient, bounded per-declaration view of the selected media
// playlist. URLs and fragment contexts stay in memory and are never rendered
// or logged. Over-limit declarations remain visible as unavailable.
const MAX_SNAPSHOT_GROUPS=256;
const MAX_SNAPSHOT_CONTEXTS=10_000;
const MAX_SNAPSHOT_CONTEXT_CHARS=1_500_000;

export function buildPlayerKeySnapshotGroups(playlist) {
  if (playlist?.type !== 'media' || !playlist.encrypted) return {groups:[],duration:0};
  const groups=new Map(),seenContexts=new Map();
  let contextCount=0,contextChars=0,elapsed=0;
  const add=(encryption,piece,position)=>{
    if(!encryption||!piece||!Number.isSafeInteger(encryption.id)||encryption.id<1||typeof encryption.url!=='string'||typeof piece.url!=='string')return;
    let keyURL,mediaURL;
    try{keyURL=new URL(encryption.url);mediaURL=new URL(piece.url);}catch{return;}
    if(!['http:','https:'].includes(keyURL.protocol)||keyURL.username||keyURL.password||!['http:','https:'].includes(mediaURL.protocol)||mediaURL.username||mediaURL.password)return;
    const context={url:mediaURL.href,sequence:String(piece.sequence),range:piece.range||null,iv:encryption.iv};
    if(typeof context.iv!=='string'||!/^[0-9a-f]{32}$/.test(context.iv)||!/^(?:initSegment|\d{1,20})$/.test(context.sequence))return;
    const normalizedRange=context.range?{start:context.range.start,end:context.range.end}:null;
    if(normalizedRange&&(!Number.isSafeInteger(normalizedRange.start)||!Number.isSafeInteger(normalizedRange.end)||normalizedRange.start<0||normalizedRange.end<normalizedRange.start))return;
    context.range=normalizedRange;
    let group=groups.get(encryption.id);
    if(!group){
      const supported=keyURL.protocol==='https:'&&groups.size<MAX_SNAPSHOT_GROUPS&&contextChars+keyURL.href.length<=MAX_SNAPSHOT_CONTEXT_CHARS;
      group={id:encryption.id,keyURL:keyURL.href,startSeconds:position,contexts:[],supported,truncated:!supported};groups.set(encryption.id,group);seenContexts.set(encryption.id,new Set());
      if(supported)contextChars+=keyURL.href.length;
    }
    if(group.keyURL!==keyURL.href){group.supported=false;group.truncated=true;return;}
    group.startSeconds=Math.min(group.startSeconds,position);
    const contextKey=JSON.stringify([context.url,context.sequence,context.range?.start??null,context.range?.end??null,context.iv]);
    const seen=seenContexts.get(encryption.id);
    if(seen.has(contextKey))return;
    seen.add(contextKey);
    if(!group.supported)return;
    const cost=contextKey.length+128;
    if(contextCount>=MAX_SNAPSHOT_CONTEXTS||contextChars+cost>MAX_SNAPSHOT_CONTEXT_CHARS){group.truncated=true;return;}
    contextCount++;contextChars+=cost;
    group.contexts.push(context);
  };
  for(const segment of playlist.segments||[]){
    // One EXT-X-KEY declaration may span many media fragments. Keep one
    // result per declaration while retaining its distinct fragment contexts.
    if(segment.init)add(segment.init.encryption,segment.init,elapsed);
    add(segment.encryption,segment,elapsed);
    elapsed+=Number.isFinite(segment.duration)&&segment.duration>0?segment.duration:0;
  }
  if(playlist.init&&!playlist.segments?.some(segment=>segment.init?.url===playlist.init.url))add(playlist.init.encryption,playlist.init,0);
  const groupsList=[...groups.values()].sort((a,b)=>a.startSeconds-b.startSeconds||a.id-b.id);
  return {groups:groupsList,duration:Number.isFinite(playlist.duration)?playlist.duration:elapsed};
}

export function playerKeySnapshotPosition(seconds,duration){
  if(!Number.isFinite(seconds)||seconds<0||!Number.isFinite(duration)||duration<=0)return '';
  const total=Math.floor(seconds),hours=Math.floor(total/3600),minutes=Math.floor(total%3600/60),secs=total%60;
  const time=hours?`${hours}시간 ${minutes}분`:`${minutes}분 ${String(secs).padStart(2,'0')}초`;
  const percent=Math.max(0,Math.min(100,Math.round(seconds/duration*100)));
  return `약 ${percent}% · ${time} 지점 (재생목록 시간 기준)`;
}

export function summarizePlayerKeySnapshot(groups,result){
  const states=new Map((Array.isArray(result?.states)?result.states:[]).map(item=>[item.id,item.state]));
  let confirmed=0,unconfirmed=0,unavailable=0,firstUnconfirmed=null,firstNotConfirmed=null;
  for(const group of groups||[]){
    const state=['confirmed','unconfirmed','unavailable'].includes(states.get(group.id))?states.get(group.id):'unavailable';
    if(state==='confirmed')confirmed++;
    else {if(!firstNotConfirmed||group.startSeconds<firstNotConfirmed.startSeconds)firstNotConfirmed=group;
      if(state==='unconfirmed'){unconfirmed++;if(!firstUnconfirmed||group.startSeconds<firstUnconfirmed.startSeconds)firstUnconfirmed=group;}
      else unavailable++;}
  }
  return {total:(groups||[]).length,confirmed,unconfirmed,unavailable,firstUnconfirmed,firstNotConfirmed};
}
