// Serialized in MAIN. Never pass URLs from a caller into an iframe. A helper
// can only load the very same supported item as the top-level source.
export async function poolStep(id,token,op,task) {
  try {
    const api=globalThis.__videoCatcherMSE;
    const key='__vcPool_'+token;
    const pool=globalThis[key];
    if (op==='probe') {
      if (window!==top || !['https://yasyadong04.tv','https://yasyadong05.tv'].includes(location.origin) ||
        location.pathname!=='/' || new URLSearchParams(location.search).get('_Action')!=='items' ||
        navigator.connection?.saveData || document.querySelectorAll('video').length!==1) return null;
      const v=document.querySelector('video');
      if (!v || v.mediaKeys || !v.currentSrc || api?.recordableUrl(id)!==v.currentSrc ||
          !Number.isFinite(v.duration) || v.duration<180 || v.duration>86400) return null;
      const captured=api.export(id);
      if (!captured?.tracks?.length || captured.rawOnly) {
        api.release(captured?.tracks?.map(t=>t.url));
        return null;
      }
      try {
        const hashes=[];
        for (const track of captured.tracks) {
          if (!/^(audio|video)\/mp4/i.test(track.mime)) return null;
          const url=new URL(track.url);
          if (url.protocol!=='blob:' || url.origin!==location.origin) return null;
          const response=await fetch(url,{headers:{Range:'bytes=0-65535'}});
          if (response.status!==206) return null;
          const bytes=await response.arrayBuffer();
          if (bytes.byteLength<4096) return null;
          hashes.push([...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].join('.'));
        }
        v.pause();
        globalThis[key]={slots:new Map(),idle:[],duration:v.duration,source:v.currentSrc};
        return {duration:v.duration,hashes:hashes.sort(),connection:navigator.connection?.effectiveType};
      } finally { api.release(captured.tracks.map(t=>t.url)); }
    }
    if (!pool) throw Error('원본 페이지가 변경되었습니다.');
    const slots=pool.slots;
    function release(slot) {
      if (!slot) return;
      try {
        slot.api?.release(slot.urls||[]);
        if (slot.frame && slot.id) slot.api?.readAhead(slot.id,token,'cancel');
      } catch {}
      slot.frame?.remove();
      slots.delete(slot.i);
    }
    clearTimeout(pool.timer);
    function close() {
      for (const slot of slots.values()) release(slot);
      for (const slot of pool.idle) slot.frame.remove();
      delete globalThis[key];
    }
    if (op==='close') { close(); return; }
    pool.timer=setTimeout(close,180000);
    if (op==='park') {
      const slot=slots.get(task.i);
      if (slot?.frame?.isConnected && slot.urls) {
        slot.api.release(slot.urls);
        slots.delete(slot.i);
        pool.idle.push({frame:slot.frame,api:slot.api,id:slot.id});
      } else release(slot);
      return;
    }
    if (op==='release') { release(slots.get(task.i)); return; }
    if (api.recordableUrl(id)!==pool.source) throw Error('원본 영상 변경');
    if (op==='pause' || op==='resume') {
      for (const slot of slots.values()) if (slot.id && !slot.urls) slot.api.readAhead(slot.id,token,op);
      if (pool.head) api.readAhead(id,token,op);
      return;
    }
    if (pool.head && !slots.has(0) && performance.now()-(pool.keepAlive||0)>60000) {
      api.readAhead(id,token,'pause');
      pool.keepAlive=performance.now();
    }
    let slot=slots.get(task.i);
    if (!slot) {
      slot={i:task.i};
      if (!task.i) { slot.api=api; slot.id=id; pool.head=true; }
      else if (task.root) {
        api.readAhead(id,token,'cancel');
        pool.head=false;
        slot.api=api;
        slot.id=id;
      } else if (pool.idle.length && !task.fresh) {
        const index=pool.idle.findIndex(item=>{
          const v=item.frame.contentDocument?.querySelector('video');
          if (!v || v.error) return false;
          for (let j=0;j<v.buffered.length;j++)
            if (v.buffered.start(j)<task.stop && v.buffered.end(j)>task.start) return false;
          return true;
        });
        if (index<0) {
          pool.idle.shift().frame.remove();
          throw Error('보조 구간 버퍼 겹침');
        }
        Object.assign(slot,pool.idle.splice(index,1)[0]);
      } else {
        if (slots.size+pool.idle.length>=6 && pool.idle.length) pool.idle.shift().frame.remove();
        if (slots.size+pool.idle.length>=6) throw Error('동시 수집 한도');
        const frame=document.createElement('iframe');
        frame.hidden=true;
        frame.setAttribute('sandbox','allow-scripts allow-same-origin');
        frame.allow="autoplay 'none'";
        frame.src=location.href;
        slot.frame=frame;
        document.body.append(frame);
      }
      slots.set(task.i,slot);
    }
    if (slot.frame) {
      const doc=slot.frame.contentDocument;
      if (!slot.frame.isConnected || (doc && doc.URL!=='about:blank' && doc.URL!==location.href)) throw Error('보조 프레임 변경');
      const player=doc?.querySelector('video');
      if (player?.error) throw Error('보조 플레이어 재생 오류');
      if (!player?.buffered.length || !Number.isFinite(player.duration)) return null;
      if (player.mediaKeys || Math.abs(player.duration-pool.duration)>0.25 || doc.querySelectorAll('video').length!==1)
        throw Error('트랙 구성이 다릅니다.');
      if (!slot.id) {
        slot.api=slot.frame.contentWindow.__videoCatcherMSE;
        slot.id=slot.api?.list().find(c=>slot.api.recordableUrl(c.id)===player.currentSrc)?.id;
        if (!slot.id) return null;
      }
    }
    const action=!slot.started?'start':op==='tail'?'tail':'poll';
    const result=slot.api.readAhead(slot.id,token,action,{start:task.start,stop:task.stop,retain:!task.i,reuse:task.i>0});
    slot.started=true;
    if (result.tracks) slot.urls=result.tracks.map(t=>t.url);
    return result;
  } catch (error) { return {poolError:String(error.message).slice(0,150)}; }
}

// Serialized in the isolated source world. Only read bounded same-origin
// blob slices. Never let a page turn this bridge into a network request.
export async function blobSlice(url,offset,size) {
  const u=new URL(url);
  if (u.protocol!=='blob:' || u.origin!==location.origin || size>2**21) throw Error('트랙 출처 오류');
  const response=await fetch(url,{headers:{Range:'bytes='+offset+'-'+(offset+size-1)}});
  if (response.status!==206) throw Error('트랙 범위 오류');
  const part=new Uint8Array(await response.arrayBuffer());
  if (part.length!==size) throw Error('트랙 크기 오류');
  return part.toBase64();
}
