import {Input,BlobSource,MP4,EncodedPacketSink} from './vendor/mediabunny-1.61.5.mjs';
import {hlsError} from './hls-errors.mjs';

const table=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);return n>>>0;});
const bad=()=>hlsError('MP4_CHECK_FAILED','MP4 구조 또는 영상 데이터가 저장 중 확인한 내용과 다릅니다. 파일 검사 내용을 확인해 주세요.',{stage:'mp4-verify'});
export function packetRecord(type,codec,config={}){
  const d=config.description?new Uint8Array(config.description.buffer || config.description,config.description.byteOffset || 0,config.description.byteLength):null;
  return {type,codec,count:0,bytes:0,crc:0xffffffff,start:Infinity,end:-Infinity,nalLength:['avc','hevc'].includes(codec)&&d?((d[codec==='avc'?4:21]&3)+1):0,adts:codec==='aac'&&!d};
}
function* payloads(record,data){
  if(['avc','hevc'].includes(record.codec)){
    if(record.nalLength){
      for(let offset=0;offset<data.length;){
        if(offset+record.nalLength>data.length)throw bad();
        let size=0;for(let j=0;j<record.nalLength;j++)size=size*256+data[offset++];
        if(!size||offset+size>data.length)throw bad();yield data.subarray(offset,offset+size);offset+=size;
      }
    }else{
      // Annex B framing becomes length-prefixed in MP4. Hash only NAL payloads.
      let start=-1,zeros=0;
      for(let i=0;i<data.length;i++){
        if(data[i]===1&&zeros>=2){if(start>=0&&i-zeros>start)yield data.subarray(start,i-zeros);start=i+1;}
        zeros=data[i]===0?zeros+1:0;
      }
      if(start<0||start>=data.length-zeros)throw bad();yield data.subarray(start,data.length-zeros);
    }
  }else if(record.adts){
    if(data.length<7||data[0]!==255||(data[1]&0xf6)!==0xf0)throw bad();
    const size=((data[3]&3)<<11)|(data[4]<<3)|(data[5]>>5),header=(data[1]&1)?7:9;
    if(size!==data.length||size<=header)throw bad();yield data.subarray(header);
  }else yield data;
}
export function recordPacket(record,packet){
  if(!Number.isFinite(packet.timestamp)||!Number.isFinite(packet.duration)||packet.duration<0||!packet.data.length)throw bad();
  record.count++;
  record.start=Math.min(record.start,packet.timestamp);record.end=Math.max(record.end,packet.timestamp+packet.duration);
  let crc=record.crc;
  for(const data of payloads(record,packet.data)){
    record.bytes+=data.length;
    // Include payload boundaries, so differently split NAL units do not match.
    for(let shift=0;shift<32;shift+=8)crc=(crc>>>8)^table[(crc^(data.length>>>shift))&255];
    for(let i=0;i<data.length;i++)crc=(crc>>>8)^table[(crc^data[i])&255];
  }
  record.crc=crc>>>0;
}

// B frames arrive in decode order. Sort a bounded presentation window rather
// than incorrectly rejecting a valid PTS regression. Extreme reorder is a
// warning, never a fabricated pass or a deletion of the saved file.
export function timelineInspector(){
  const pending=[];let end=null,maxGap=0,late=false;
  const flush=count=>{
    pending.sort((a,b)=>a[0]-b[0]);
    for(const [start,stop] of pending.splice(0,count)){
      if(end!==null){if(stop<end-.25)late=true;maxGap=Math.max(maxGap,start-end);}
      end=Math.max(end??stop,stop);
    }
  };
  return {add(packet){pending.push([packet.timestamp,packet.timestamp+packet.duration]);if(pending.length>=1024)flush(512);},finish(){flush(pending.length);return {maxGap,late};}};
}

// Validate the top-level box bounds independently of the demuxer. A truncated
// tail, absent movie metadata, or an mdat that extends beyond EOF is not a pass.
async function checkBoxes(blob,signal){
  let position=0,count=0,moov=0,ftyp=0,mediaBytes=0;
  while(position<blob.size){
    signal?.throwIfAborted();if(++count>100000)throw bad();
    const bytes=new Uint8Array(await blob.slice(position,position+16).arrayBuffer());
    if(bytes.length<8)throw bad();
    const view=new DataView(bytes.buffer),type=String.fromCharCode(...bytes.subarray(4,8));
    let size=view.getUint32(0),header=8;
    if(size===1){if(bytes.length<16)throw bad();size=Number(view.getBigUint64(8));header=16;}
    else if(size===0)size=blob.size-position;
    if(!Number.isSafeInteger(size)||size<header||position+size>blob.size)throw bad();
    if(type==='moov')moov++;if(type==='ftyp')ftyp++;if(type==='mdat')mediaBytes+=size-header;
    position+=size;
  }
  if(position!==blob.size||moov!==1||ftyp!==1||mediaBytes<=0)throw bad();
}

// Reads actual local bytes in bounded chunks. No decoder, encoder, network,
// helper process, or whole-file arrayBuffer. CRC is an accidental-corruption
// check, not a cryptographic authenticity or decoded-picture guarantee.
export async function inspectMp4File(blob,{expected,playlistDuration,signal,onProgress=()=>{}}={}){
  let input;
  const abort=()=>input?.dispose();
  try{
    signal?.throwIfAborted();
    if(!(blob instanceof Blob)||blob.size<24||!expected?.length)throw bad();
    await checkBoxes(blob,signal);
    input=new Input({source:new BlobSource(blob,{maxCacheSize:4*1024*1024,useStreamReader:false}),formats:[MP4]});
    signal?.addEventListener('abort',abort,{once:true});signal?.throwIfAborted();
    const tracks=await input.getTracks(),records=[],warnings=new Set();
    if(tracks.length!==expected.length || !tracks.some(t=>t.type==='video'))throw bad();
    const total=expected.reduce((n,t)=>n+t.count,0);let completed=0,lastYield=performance.now(),maxGap=0;
    for(let i=0;i<tracks.length;i++){
      const track=tracks[i],config=await track.getDecoderConfig(),record=packetRecord(track.type,await track.getCodec(),config || {}),want=expected[i],timeline=timelineInspector();
      if(record.type!==want.type||record.codec!==want.codec||!config)throw bad();
      for await(const packet of new EncodedPacketSink(track).packets()){
        signal?.throwIfAborted();recordPacket(record,packet);timeline.add(packet);completed++;
        if(record.count>want.count || record.bytes>want.bytes)throw bad();
        if(performance.now()-lastYield>40){onProgress({completed,count:total});await new Promise(r=>setTimeout(r,0));lastYield=performance.now();}
      }
      if(!record.count||record.count!==want.count||record.bytes!==want.bytes||record.crc!==want.crc||Math.abs(record.start-want.start)>.005||Math.abs(record.end-want.end)>.005)throw bad();
      const timelineResult=timeline.finish();maxGap=Math.max(maxGap,timelineResult.maxGap);
      if(timelineResult.late)warnings.add('TIMELINE_REORDER');
      if(timelineResult.maxGap>.25)warnings.add('TIMELINE_GAP');
      if(record.start>.5)warnings.add('LATE_TRACK_START');
      records.push(record);
    }
    signal?.throwIfAborted();
    const duration=Math.max(...records.map(t=>t.end))-Math.min(...records.map(t=>t.start));
    if(Number.isFinite(playlistDuration)&&Math.abs(duration-playlistDuration)>Math.max(1,playlistDuration*.02))warnings.add('DURATION_DIFFERENCE');
    if(records.some(t=>t.type==='audio')&&Math.max(...records.map(t=>t.end))-Math.min(...records.map(t=>t.end))>.5)warnings.add('TRACK_END_DIFFERENCE');
    onProgress({completed:total,count:total});
    signal?.throwIfAborted();
    return {status:warnings.size?'warning':'passed',warningCodes:[...warnings],videoTracks:records.filter(t=>t.type==='video').length,audioTracks:records.filter(t=>t.type==='audio').length,checkedPackets:completed,durationMs:Math.round(duration*1000),maxGapMs:Math.round(maxGap*1000),fileBytes:blob.size};
  }catch(error){
    signal?.throwIfAborted();
    if(error?.code==='MP4_CHECK_FAILED')throw error;
    throw bad();
  }finally{signal?.removeEventListener('abort',abort);input?.dispose();}
}
