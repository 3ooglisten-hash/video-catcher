import {test} from 'node:test';
import assert from 'node:assert/strict';
import {assembleFast,clearFast,warmFast} from '../extension/mse-fast.mjs';

function ints(...nums) {
  const buf=Buffer.alloc(nums.length*4);
  nums.forEach((n,i)=>buf.writeUInt32BE(n,i*4));
  return buf;
}
function box(name,...data) {
  return Buffer.concat([ints(8+data.reduce((sum,b)=>sum+b.length,0)),Buffer.from(name),...data]);
}
function init(video,v) {
  const times=ints(v<<24,0,0,...(v?[0,0]:[]));
  const head=box('mvhd',times,ints(1000),Buffer.alloc(92));
  const track=box('tkhd',times,ints(1),Buffer.alloc(80));
  const header=box('mdhd',times,ints(1000),Buffer.alloc(16));
  const handler=box('hdlr',ints(0,0),Buffer.from(video?'vide':'soun'));
  const codec=box('stsd',ints(0,1),box(video?'avc1':'mp4a'));
  const media=box('mdia',header,handler,box('minf',box('stbl',codec)));
  return Buffer.concat([box('ftyp',Buffer.from('isom')),box('moov',head,box('trak',track,media),
    box('mvex',box('trex',ints(0,1,1,0,0,0))))]);
}
function fragment(t) {
  const header=box('tfhd',ints(0,1));
  const time=box('tfdt',ints(0,1403+t*1000));
  const moof=offset=>box('moof',box('mfhd',ints(0,t)),box('traf',header,time,box('trun',ints(0x301,1,offset,1000,4))));
  return Buffer.concat([moof(moof(0).length+8),box('mdat',ints(t))]);
}
test('parallel fMP4 joins the overlapping payloads once, rejects gaps and wrong duration',async()=>{
  const urls=[];
  const prev=globalThis.location;
  globalThis.location={origin:'null'};
  function group(start,end) {
    return [true,false].map(video=>{
      const blob=new Blob([init(video,+video),fragment(start),fragment(end)]);
      const url=URL.createObjectURL(blob);
      urls.push(url);
      return {url,size:blob.size,mime:video?'video/mp4':'audio/mp4',uid:crypto.randomUUID()};
    });
  }
  try {
    const groups=[group(0,1),group(1,2),group(2,3)];
    await warmFast('test',groups[0]);
    const mp4=await assembleFast('test',groups,4);
    const bytes=Buffer.from(await mp4.arrayBuffer()).toString('latin1');
    assert.equal(bytes.match(/mdat/g).length,8);
    assert.equal(bytes.match(/trak/g).length,2);
    assert.equal(Buffer.from(bytes,'latin1').readUInt32BE(bytes.indexOf('tfdt')+8),0);
    await assert.rejects(assembleFast('test',groups,5),/duration/);
    await assert.rejects(assembleFast('test',[groups[0],groups[1],group(2,4)],5),/gap/);
  } finally {
    clearFast('test');
    for (const url of urls) URL.revokeObjectURL(url);
    if (prev) globalThis.location=prev;
    else delete globalThis.location;
  }
});
