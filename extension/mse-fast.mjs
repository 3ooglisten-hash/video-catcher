// Fast path for clear, single-track AVC/AAC fMP4. Keep the original mdat
// Blobs, normalizing track ids, the common time origin and sequence numbers.
import {fragmentIndex,findJoin} from './mse-join.mjs';

function check(condition,code='box') {
  if (!condition) throw Error('FMP4_'+code);
}
const view=b=>new DataView(b.buffer,b.byteOffset,b.byteLength);
const read=(b,i)=>view(b).getUint32(i);
const put=(b,i,n)=>view(b).setUint32(i,n);
function boxes(b,offset=8) {
  const out=[];
  while (offset<b.length) {
    const size=read(b,offset);
    check(size>=8 && offset+size<=b.length);
    out.push({type:String.fromCharCode(...b.subarray(offset+4,offset+8)),data:b.subarray(offset,offset+size)});
    offset+=size;
  }
  return out;
}
function one(b,type,offset=8) {
  const list=boxes(b,offset).filter(x=>x.type===type);
  check(list.length===1,type);
  return list[0].data;
}
function box(name,...parts) {
  const b=new Uint8Array(8+parts.reduce((n,p)=>n+p.length,0));
  put(b,0,b.length);
  b.set([...name].map(c=>c.charCodeAt(0)),4);
  let at=8;
  for (const p of parts) { b.set(p,at); at+=p.length; }
  return b;
}
function metadata(init,video) {
  const copy=init.slice(),id=video?1:2;
  const moov=one(copy,'moov',0),trak=one(moov,'trak'),tkhd=one(trak,'tkhd');
  const mdia=one(trak,'mdia'),mdhd=one(mdia,'mdhd'),hdlr=one(mdia,'hdlr');
  const trex=one(one(moov,'mvex'),'trex'),mvhd=one(moov,'mvhd');
  check([tkhd,mdhd,mvhd].every(b=>b[8]<=1),'version');
  check(!boxes(trak).some(x=>x.type==='edts'),'edit');
  function clearDuration(b,at) {
    if (b[8]) view(b).setBigUint64(at+8,0n);
    else put(b,at,0);
  }
  const stsd=one(one(one(mdia,'minf'),'stbl'),'stsd');
  one(stsd,video?'avc1':'mp4a',16);
  check(String.fromCharCode(...hdlr.subarray(16,20))===(video?'vide':'soun'),'handler');
  const scale=read(mdhd,20+mdhd[8]*8),original=read(tkhd,20+tkhd[8]*8);
  check(scale && read(trex,12)===original,'track');
  put(tkhd,20+tkhd[8]*8,id); clearDuration(tkhd,28); clearDuration(mdhd,24); put(trex,12,id);
  clearDuration(mvhd,24); put(mvhd,mvhd.length-4,3);
  return {id,original,scale,trak,trex,mvhd,ftyp:one(copy,'ftyp',0)};
}
async function prepare(index,frag,meta) {
  const {blob}=index;
  const b=new Uint8Array(await blob.slice(frag.start,frag.start+frag.size).arrayBuffer());
  const traf=one(b,'traf'),tfhd=one(traf,'tfhd'),tfdt=one(traf,'tfdt'),trun=one(traf,'trun');
  check(boxes(traf).every(x=>['tfhd','tfdt','trun','sdtp'].includes(x.type)),'traf');
  const flags=read(tfhd,8),fields=read(trun,8)&0xffffff;
  check(!(flags & ~0x020038) && read(tfhd,12)===meta.original,'tfhd');
  check((fields&1) && !(fields&~0xf05) && read(trun,16)===frag.data-frag.start,'offset');
  check(frag.data===frag.start+frag.size+8,'mdat');
  let pos=16;
  const defDur=flags&8?read(tfhd,pos):read(meta.trex,20);
  if (flags&8) pos+=4;
  const defSize=flags&16?read(tfhd,pos):read(meta.trex,24);
  const count=read(trun,12);
  check(count>0 && count<100000,'count');
  let at=20+(fields&4?4:0),duration=0,bytes=0;
  for (let i=0;i<count;i++) {
    const d=fields&256?read(trun,at):defDur;
    if (fields&256) at+=4;
    const size=fields&512?read(trun,at):defSize;
    if (fields&512) at+=4;
    if (fields&1024) at+=4;
    if (fields&2048) at+=4;
    check(d && size,'sample');
    duration+=d;
    bytes+=size;
  }
  check(at===trun.length && bytes===frag.end-frag.data,'payload');
  check(tfdt[8]<=1 && tfdt.length===(tfdt[8]?20:16),'tfdt');
  const time=tfdt[8]===1?Number(view(tfdt).getBigUint64(12)):read(tfdt,12);
  check(Number.isSafeInteger(time+duration),'time');
  put(tfhd,12,meta.id);put(tfhd,8,flags|0x020000);
  const mfhd=one(b,'mfhd');
  return {time,duration,seconds:time/meta.scale,b,mfhd,tfdt,body:blob.slice(frag.start+frag.size,frag.end)};
}

const sessions=new Map();
export function clearFast(key) {
  const state=sessions.get(key);
  if (state) clearTimeout(state.timer);
  sessions.delete(key);
}
async function localBlob(track) {
  const url=new URL(track.url);
  check(url.protocol==='blob:' && url.origin===location.origin,'origin');
  const res=await fetch(url);
  check(res.ok,'read');
  const blob=await res.blob();
  check(blob.size===track.size,'length');
  return blob;
}
// Only previously sealed batches can be reused. Index offsets are translated
// back to the immutable full track for the byte-for-byte boundary check.
async function extend(state,track,blob) {
  const video=track.mime.startsWith('video/');
  const old=state.get(track.uid);
  if (old && old.size===blob.size) return old;
  const offset=old?.size||0;
  const prefix=old?.init.length||0;
  const delta=old?new Blob([old.init,blob.slice(offset)]):blob;
  const index=await fragmentIndex(delta);
  const meta=old?.meta||metadata(index.init,video);
  const fragments=await Promise.all(index.fragments.map(async f=>({
    ...f,start:f.start+offset-prefix,data:f.data+offset-prefix,end:f.end+offset-prefix,
    prepared:await prepare(index,f,meta)
  })));
  const record={meta,init:index.init,blob,fragments:[...(old?.fragments||[]),...fragments],size:blob.size};
  state.set(track.uid,record);
  return record;
}
export async function warmFast(key,tracks) {
  if (!sessions.has(key)) sessions.set(key,{cache:new Map()});
  const s=sessions.get(key);
  clearTimeout(s.timer);
  s.timer=setTimeout(()=>clearFast(key),180000);
  await Promise.all(tracks.map(async track=>{
    if (!track.uid || s.cache.size>16) return;
    await extend(s.cache,track,await localBlob(track));
  }));
}
async function join(indexes) {
  const meta=indexes[0].meta;
  const list=[];
  let start=0;
  for (const [i,item] of indexes.entries()) {
    const [end,next]=i+1<indexes.length?await findJoin(item,indexes[i+1]):[item.size,0];
    check(end>start,'boundary');
    for (const f of item.fragments) if (f.start>=start && f.start<end) list.push(f.prepared);
    start=next;
  }
  check(list.length,'empty');
  let cursor=list[0].time;
  for (const f of list) {
    check(Math.abs(f.time-cursor)/meta.scale<0.05,'gap');
    cursor=f.time+f.duration;
  }
  return {meta,list,end:cursor/meta.scale};
}
async function combine(indexes,duration) {
  const [video,audio]=await Promise.all(indexes.map(l=>join(l)));
  const v=video.meta,a=audio.meta;
  check(v.id===1 && a.id===2,'layout');
  // HLS timelines can start above zero. Move both tracks by one common
  // offset, retaining the original audio/video skew and composition offsets.
  const base=Math.min(video.list[0].seconds,audio.list[0].seconds);
  for (const track of [video,audio]) {
    check(track.list[0].seconds-base<=0.2,'skew');
    check(Math.abs(track.end-base-duration)<=0.25,'duration');
    const shift=Math.round(base*track.meta.scale);
    for (const frag of track.list) {
      const start=frag.time-shift;
      check(start>=0,'negative');
      if (frag.tfdt[8]===1) view(frag.tfdt).setBigUint64(12,BigInt(start));
      else put(frag.tfdt,12,start);
    }
  }
  const parts=[v.ftyp,box('moov',v.mvhd,v.trak,a.trak,box('mvex',v.trex,a.trex))];
  let seq=0;
  for (const f of [...video.list,...audio.list].sort((a,b)=>a.seconds-b.seconds)) {
    put(f.mfhd,12,++seq);
    parts.push(f.b,f.body);
  }
  return new Blob(parts,{type:'video/mp4'});
}
export async function assembleFast(key,groups,duration) {
  check(groups.length===3 && groups.every(g=>g.length===2),'groups');
  const state=sessions.get(key)?.cache||new Map();
  const indexes=await Promise.all(['video/','audio/'].map(prefix=>Promise.all(groups.map(async group=>{
    const track=group.find(t=>t.mime.startsWith(prefix));
    check(track?.uid,'mime');
    return extend(state,track,await localBlob(track));
  }))));
  return combine(indexes,duration);
}
