import {plan,initialWidth,tuneWidth,digest,restore,forget,checkpoint,inventory} from './mp4-store.mjs';
import {poolStep,blobSlice} from './mp4-bridge.mjs';
import {fragmentIndex,findJoin} from './mse-join.mjs';
import {saveFullCapture} from './mse-save.mjs';
import {fileName} from './media.mjs';
import {startDownload,waitForDownload} from './download-utils.mjs';

const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function smart(ctx) {
  const {target,id,token,original}=ctx;
  const call=async(op,part=null)=>{
    const [response]=await chrome.scripting.executeScript({target,world:'MAIN',func:poolStep,args:[id,token,op,part]});
    if (response.error) throw Error(response.error.message);
    if (response.result?.poolError) throw Error(response.result.poolError);
    return response.result;
  };
  if (!original.url) return false;
  const store=!original.incognito;
  const site='mp4-site:'+await digest(new URL(original.url).origin);
  const profile=store?(await chrome.storage.local.get(site))[site]:null;
  if (profile?.classic && profile.at>Date.now()-86400000) {
    ctx.fallback(null,false);
    return false;
  }
  const info=await call('probe').catch(()=>null);
  if (!info) return false;
  const {duration,hashes,connection}=info;
  if (!Number.isFinite(duration) || duration<180 || duration>86400 || !Array.isArray(hashes)) throw Error('영상 길이 오류');
  const key=await digest(JSON.stringify([original.url,duration,hashes]));
  const tasks=plan(duration);
  const pieces=new Map(), running=new Map(), waiting=[];
  let width=initialWidth(tasks.length,profile,{effectiveType:connection});
  let best=width,bestSpeed=0,retries=0,resumed=0,rootStarted=false,delivering=false;
  let bytes=0,partial=false,stopped=false;
  const assembled=new Map();
  let next=0;
  // Index each piece once and splice completed prefixes while the remaining
  // players are still downloading. Keep slices, not decoded frame buffers.
  const repaired=new Set();
  async function appendReady() {
    try { await joinPrefix(); }
    catch (error) {
      if (!next || repaired.has(next)) throw error;
      repaired.add(next);
      bytes=Math.max(0,bytes-pieces.get(next).tracks.reduce((size,t)=>size+t.blob.size,0));
      pieces.delete(next);
      waiting.unshift({...tasks[next],retried:true});
      retries++;
      sample=null;
    }
  }
  async function joinPrefix() {
    while (pieces.has(next)) {
      const {tracks}=pieces.get(next);
      if (new Set(tracks.map(t=>t.mime)).size!==tracks.length || (next && tracks.length!==assembled.size))
        throw Error('트랙 구성 변경');
      const additions=[];
      for (const {mime,blob} of tracks) {
        const index=await fragmentIndex(blob);
        const prev=assembled.get(mime);
        if (next && !prev) throw Error('트랙 화질 변경');
        const [left,right]=prev?await findJoin(prev.index,index):[0,0];
        if (prev && left<=prev.start) throw Error('구간 경계 오류');
        additions.push({mime,index,prev,left,right});
      }
      for (const {mime,index,prev,left,right} of additions) {
        const slices=prev?.slices||[];
        if (prev) slices.push(prev.index.blob.slice(prev.start,left));
        assembled.set(mime,{slices,index,start:right});
      }
      next++;
    }
  }
  async function copy(track) {
    if (typeof track.url!=='string' || !track.url.startsWith('blob:') || !Number.isSafeInteger(track.size) ||
        track.size<1 || track.size>2**31 || !/^(video|audio)\/mp4/i.test(track.mime)) throw Error('트랙 크기 또는 형식 오류');
    const parts=[];
    for (let offset=0;offset<track.size;offset+=2**21) {
      if (stopped || ctx.cancelled()) throw Error('취소');
      const size=Math.min(2**21,track.size-offset);
      const [data]=await chrome.scripting.executeScript({target,func:blobSlice,args:[track.url,offset,size]});
      if (typeof data.result!=='string') throw Error('영상 조각을 가져올 수 없습니다.');
      parts.push(Uint8Array.fromBase64(data.result));
    }
    return {mime:track.mime,blob:new Blob(parts)};
  }
  let sample,previous=0,trial=false,peak=width;
  const inflight=new Set();
  async function transfer(slot) {
    const task=slot.task;
    if (slot.ready) return;
    const result=await call(slot.finish?'tail':'poll',task);
    if (result?.tracks) {
      if (!Array.isArray(result.tracks) || !result.tracks.length || result.tracks.length>2) throw Error('트랙 구성 오류');
      const tracks=[];
      for (const t of result.tracks) tracks.push(await copy(t));
      const part={i:task.i,tracks};
      if (store && !Number.isFinite(result.partialEnd)) await checkpoint(key,part);
      await call('release',task);
      if (Number.isFinite(result.partialEnd)) partial=true;
      bytes+=tracks.reduce((sum,t)=>sum+t.blob.size,0);
      slot.ready=part;
      return;
    }
    if (result && Number.isFinite(result.end) && result.end>slot.end) {
      slot.end=Math.min(result.end,task.stop);
      slot.changed=performance.now();
      slot.bytes=Number.isFinite(result.bytes)?result.bytes:0;
    }
    const elapsed=performance.now()-slot.changed;
    const tail=task.i===tasks.length-1 && result?.canSaveTail && slot.end>=duration*.99;
    if (slot.finish && elapsed>ctx.tailDelay+5000) throw Error("마지막 구간 응답 지연");
    if (tail && pieces.size===tasks.length-1 && (elapsed>=ctx.tailDelay || ctx.finish())) slot.finish=true;
    if (!tail && elapsed>20000) throw Error('보조 구간 응답 지연');
  }
  function run(slot) {
    const promise=transfer(slot).catch(error=>{slot.error=error;}).finally(()=>{
      slot.busy=false;
      inflight.delete(promise);
    });
    slot.busy=true;
    inflight.add(promise);
  }
  try {
    if (store) {
      await inventory();
      for (const part of await restore(key)) if (tasks[part.i]) pieces.set(part.i,part);
    }
    resumed=pieces.size;
    waiting.push(...tasks.filter(t=>!pieces.has(t.i)));
    await appendReady();
    while (pieces.size<tasks.length) {
      if (ctx.cancelled()) return true;
      if (ctx.legacy()) throw Error('기존 방식 선택');
      if (ctx.paused()) {
        await call('pause');
        while (ctx.paused() && !ctx.cancelled()) { await delay(1000); await call('pause'); }
        await call('resume');
        for (const slot of running.values()) slot.changed=performance.now();
        sample=null;
        continue;
      }
      for (const [i,slot] of running) {
        if (slot.busy) continue;
        if (slot.error) {
          if (!i || slot.task.retried || slot.error.name==='QuotaExceededError') throw slot.error;
          await call('release',slot.task);
          running.delete(i);
          waiting.unshift({...slot.task,retried:true});
          retries++; width=Math.max(3,width-1); sample=null;
        } else if (slot.ready) {
          pieces.set(i,slot.ready);
          running.delete(i);
          await appendReady();
        }
      }
      while (waiting.length && running.size<width) {
        const task=waiting.shift();
        if (!task.i) rootStarted=true;
        running.set(task.i,{task,end:task.start,bytes:0,changed:performance.now()});
      }
      for (const slot of running.values()) if (!slot.busy) run(slot);
      const now=performance.now();
      let end=0,received=bytes;
      for (const i of pieces.keys()) end+=tasks[i].to-tasks[i].from;
      for (const slot of running.values()) {
        end+=Math.max(0,Math.min(slot.task.to,slot.end)-slot.task.from);
        if (!slot.ready) received+=slot.bytes;
      }
      if (!sample) sample={now,end};
      if (now-sample.now>=2600 && running.size===width && waiting.length) {
        const speed=(end-sample.end)*1000/(now-sample.now);
        if (speed>bestSpeed) { best=width; bestSpeed=speed; }
        const desired=tuneWidth(width,speed,previous,trial);
        trial=desired>width;
        previous=speed;
        width=desired;
        peak=Math.max(peak,width);
        sample={now,end};
      }
      const tail=running.get(tasks.length-1);
      ctx.report({duration,end:Math.min(duration,end),bytes:received,helpers:width-1,active:running.size,
        retries,adaptive:true,canSaveTail:!!tail && tail.end>=duration*.99 && pieces.size===tasks.length-1},
        {resumed,total:tasks.length,done:pieces.size,joined:next,store,learned:profile?.at>Date.now()-30*86400000});
      if (running.size) await delay(160);
    }
    if (ctx.cancelled()) return true;
    ctx.merge();
    if (!assembled.size || next!==tasks.length) throw Error('빠진 구간이 있습니다.');
    const tracks=Array.from(assembled,([mime,{slices,index,start}])=>({mime,blob:new Blob([...slices,index.blob.slice(start)])}));
    const output=await saveFullCapture(tracks,original.title,duration,false,partial,true);
    const filename=(output.partialEnd?'수집본_':'')+fileName(original.title,'','','mp4');
    const url=URL.createObjectURL(output.blob);
    delivering=true;
    try {
      const downloadId=await startDownload({url,filename,saveAs:false,conflictAction:'uniquify'});
      await waitForDownload(downloadId);
    } finally { URL.revokeObjectURL(url); }
    if (store) {
      await forget(key).catch(()=>{});
      await chrome.storage.local.set({[site]:{width:retries?3:best,at:Date.now()}}).catch(()=>{});
    }
    ctx.success(output.partialEnd,duration,peak);
    return true;
  } catch (error) {
    if (delivering) throw error;
    if (ctx.cancelled()) return true;
    stopped=true;
    await Promise.allSettled(inflight);
    await call('close').catch(()=>{});
    if (store && /경계|화질|트랙|빠진/.test(error.message)) await forget(key).catch(()=>{});
    if (store && !ctx.legacy() && /보조|경계|트랙|화질/.test(error.message)) {
      await chrome.storage.local.set({[site]:{width:3,at:Date.now(),classic:true}}).catch(()=>{});
    }
    ctx.fallback(error,rootStarted,key);
    return false;
  } finally {
    stopped=true;
    await Promise.allSettled(inflight);
    await call('close').catch(()=>{});
    if (ctx.cancelled() && store) await forget(key).catch(()=>{});
  }
}
