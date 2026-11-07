// Encoded packet copy only. The library sees a generated, key-free local HLS
// manifest; all network, range, AES and source-page recovery stay in our code.
import {Input,Output,BufferSource,CustomPathedSource,HLS_FORMATS,MP4,MPEG_TS,ADTS,EncodedPacketSink,EncodedVideoPacketSource,EncodedAudioPacketSource,Mp4OutputFormat,StreamTarget} from './vendor/mediabunny-1.61.5.mjs';
import {planPieces,validatePiece,isPackedAudio} from './hls-plan.mjs';
import {request,MAX_BYTES} from './hls-core.mjs';
import {createHlsDecryptor,MAX_ENCRYPTED_SEGMENT_BYTES} from './hls-crypto.mjs';
import {hlsError,normalizeHlsError} from './hls-errors.mjs';
import {retrySegment} from './hls-retry.mjs';
import {packetRecord,recordPacket} from './mp4-inspection.mjs';

export const MAX_MP4_SEGMENT_BYTES=64*1024*1024;
const codecError=()=>hlsError('HLS_MP4_CODEC_UNSUPPORTED','이 영상의 코덱이나 트랙을 재인코딩 없이 MP4에 담을 수 없습니다. 아래 원본 형식 저장을 이용해 주세요.');
const changedError=()=>hlsError('HLS_MP4_CONFIG_CHANGED','중간에 코덱·해상도·음성 구성이 바뀝니다. 하나의 MP4로 안전하게 저장할 수 없어 중단했습니다. 아래 원본 형식 저장을 이용해 주세요.');
const configFields=['codec','codedWidth','codedHeight','displayAspectWidth','displayAspectHeight','sampleRate','numberOfChannels'];
function stableConfig(config){
  const result={};for(const key of configFields)if(config[key]!==undefined)result[key]=config[key];
  if(config.description){const d=config.description;result.description=Array.from(new Uint8Array(d.buffer || d,d.byteOffset || 0,d.byteLength));}
  if(config.colorSpace)result.colorSpace={primaries:config.colorSpace.primaries,transfer:config.colorSpace.transfer,matrix:config.colorSpace.matrix,fullRange:config.colorSpace.fullRange};
  return result;
}
async function inspectSegment(bytes,initBytes,format,signal,{audioOnly=false}={}){
  let combined=bytes;
  if(initBytes){combined=new Uint8Array(initBytes.length+bytes.length);combined.set(initBytes);combined.set(bytes,initBytes.length);}
  const input=new Input({source:new BufferSource(combined),formats:[format]});
  try{
    const tracks=await input.getTracks(),signature=[];
    if(!tracks.some(t=>t.type===(audioOnly?'audio':'video')) || tracks.length>8)throw codecError();
    // Earliest raw timestamp of the segment (all tracks): the HLS reader rebases
    // each rendition to start at 0, so separate renditions are re-aligned with it.
    let first=Infinity;
    for(const track of tracks){
      try{const packet=await new EncodedPacketSink(track).getFirstPacket();if(packet && Number.isFinite(packet.timestamp))first=Math.min(first,packet.timestamp);}catch{}
    }
    const allowed=new Mp4OutputFormat().getSupportedCodecs();
    for(const track of tracks){
      signal.throwIfAborted();
      if(audioOnly && track.type!=='audio')continue;
      const codec=await track.getCodec(),config=await track.getDecoderConfig();
      if(!['audio','video'].includes(track.type)||!allowed.includes(codec)||!config)throw codecError();
      signature.push({type:track.type,codec,...stableConfig(config)});
    }
    return {signature:JSON.stringify(signature),first:Number.isFinite(first)?first:null};
  }finally{input.dispose();}
}

async function copyPackets(sources,output,signal,onTracks,{audioLimit=null}={}){
  const tracks=[],pumps=[],owners=new Map();
  for(const source of sources)for(const track of await source.input.getTracks())if(source.accept(track.type)){tracks.push(track);owners.set(track,source);}
  // Separate renditions: shift each one by its raw start relative to the first
  // (video) rendition so audio stays in sync, also for partial saves.
  const base=sources[0]?.first?.();
  for(const source of sources)source.shift=source===sources[0] || base==null || source.first?.()==null ? 0 : source.first()-base;
  for(const track of tracks){
    signal.throwIfAborted();
    const codec=await track.getCodec(),decoderConfig=await track.getDecoderConfig();
    const source=track.type==='video'?new EncodedVideoPacketSource(codec):new EncodedAudioPacketSource(codec);
    if(track.type==='video')output.addVideoTrack(source,{transformationMatrix:await track.getTransformationMatrix()});
    else output.addAudioTrack(source);
    const owner=owners.get(track);
    pumps.push({track,source,meta:{decoderConfig},iterator:new EncodedPacketSink(track).packets()[Symbol.asyncIterator](),next:null,end:null,count:0,record:packetRecord(track.type,codec,decoderConfig),
      shift:owner.shift || 0,limit:owner.audioOnly && audioLimit!=null ? audioLimit : null});
  }
  onTracks({videoTracks:tracks.filter(t=>t.type==='video').length,audioTracks:tracks.filter(t=>t.type==='audio').length});
  const advance=async pump=>{
    let packet;
    for(;;){
      signal.throwIfAborted();const item=await pump.iterator.next();
      if(item.done){pump.next=null;pump.source.close();return;}
      packet=item.value;
      if(pump.shift)packet=packet.clone({timestamp:packet.timestamp+pump.shift});
      // A separate rendition can begin before the video or run past a partial
      // save's end: drop only those out-of-span packets.
      if(pump.shift || pump.limit!==null){
        if(packet.timestamp<-0.0005)continue;
        if(pump.limit!==null && packet.timestamp>=pump.limit){pump.next=null;pump.source.close();return;}
      }
      break;
    }
    if(pump.track.type==='audio'&&pump.end!==null&&packet.timestamp<pump.end){
      // Preserve every compressed audio packet, including boundary padding.
      // A playlist reset can slightly overlap AAC frames. Continue at the
      // previous packet's end instead of silently dropping or zeroing frames.
      if(pump.end-packet.timestamp>0.25)throw hlsError('HLS_MP4_TIMELINE_UNSUPPORTED','음성 시간축의 겹침이 커서 MP4로 안전하게 묶을 수 없습니다. 원본 형식 저장을 이용해 주세요.');
      packet=packet.clone({timestamp:pump.end});
    }
    pump.next=packet;
  };
  await output.start();
  // One pending encoded packet per track keeps interleaving bounded. No
  // decoder, encoder, canvas or high-level auto-conversion path is involved.
  for(const pump of pumps)await advance(pump);
  while(pumps.some(p=>p.next)){
    signal.throwIfAborted();
    const pump=pumps.filter(p=>p.next).reduce((a,b)=>a.next.timestamp<=b.next.timestamp?a:b);
    const packet=pump.next;await pump.source.add(packet,pump.meta);
    recordPacket(pump.record,packet);pump.count++;pump.end=packet.timestamp+packet.duration;await advance(pump);
  }
  if(pumps.some(p=>!p.count))throw codecError();
  return pumps.map(p=>p.record);
}

// Remux one or two HLS renditions (video, plus an optional separate audio
// group) into a single MP4 without re-encoding. Pieces come from `readPiece`
// (the resumable spool) or, when it is absent, straight from the network.
export async function streamHlsMp4(playlist,{writable,signal,fetchImpl=fetch,keyCache,onProgress=()=>{},onTracks=()=>{},onExpected=()=>{},maxSegmentBytes=MAX_MP4_SEGMENT_BYTES,retryWait,readPiece,audio=null}={}){
  if(!writable)throw hlsError('HLS_WRITER_REQUIRED','저장할 파일을 먼저 선택해 주세요.');
  const own=new AbortController();
  const inputs=[];
  let output,committing=false,stage='mp4-prepare',lastIndex=0,received=0,written=0;
  let queue=Promise.resolve(),writeFailure;
  const finished=new Set();
  const abort=()=>{
    if(committing)return;
    own.abort(signal?.reason || new DOMException('취소','AbortError'));
    for(const input of inputs)input.dispose();void writable.abort().catch(()=>{});
  };
  if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
  const decrypt=createHlsDecryptor({signal:own.signal,takeKey:fetchImpl.takePlayerKey,keyCache,readKey:async(url,context)=>(await request(url,null,16,own.signal,fetchImpl,'key',context)).bytes});
  const total=(playlist?.segments?.length || 0)+(audio?.segments?.length || 0);
  const progress=()=>onProgress({completed:finished.size,count:total,bytes:received,writtenBytes:written,phase:'remux'});
  const networkPiece=async piece=>{
    const cap=piece.encryption?Math.min(maxSegmentBytes,MAX_ENCRYPTED_SEGMENT_BYTES):maxSegmentBytes;
    const result=await retrySegment(()=>request(piece.url,piece.range,cap,own.signal,fetchImpl,piece.encryption?'encrypted':piece.isInit?'init':'segment',null,n=>{received+=n;progress();}),{signal:own.signal,wait:retryWait,onRetry:info=>onProgress({completed:finished.size,count:total,bytes:received,phase:'retry',segmentIndex:piece.segmentNumber,...info})});
    const bytes=await decrypt(piece,result.bytes);
    own.signal.throwIfAborted();
    validatePiece(bytes,piece);
    return bytes;
  };
  const loadPiece=async piece=>{
    own.signal.throwIfAborted();lastIndex=piece.segmentNumber;stage=piece.isInit?'init-fetch':'segment-fetch';
    try{
      const bytes=readPiece?await readPiece(piece):await networkPiece(piece);
      own.signal.throwIfAborted();
      if(readPiece)received+=bytes.length;
      return bytes;
    }catch(error){
      if(error.code==='HLS_SIZE_LIMIT')throw hlsError('HLS_MP4_SEGMENT_LIMIT','MP4 저장은 개별 영상 구간을 최대 64 MiB까지 처리합니다. 아래 원본 형식 저장을 이용해 주세요.',{stage,segmentIndex:lastIndex});
      throw normalizeHlsError(error,{stage:error.stage || stage,segmentIndex:lastIndex});
    }
  };
  // One generated, key-free local manifest per rendition.
  const makeInput=(list,prefix,audioOnly)=>{
    const plan=planPieces(list,prefix,{audioOnly}),pieces=new Map(),initCache=new Map();
    // A discontinuity can mark a key/ad boundary without resetting the media
    // clock. Re-anchoring every such marker can overlap AAC frames. The HLS
    // reader instead reconciles actual segment timestamps against EXTINF and
    // offsets clocks that reset. Keep initialization changes and all packets.
    const manifest=new TextEncoder().encode(new TextDecoder().decode(plan.playlist).replace(/^#EXT-X-DISCONTINUITY(?:-SEQUENCE:\d+)?\r?\n/gm,''));
    let initName=null;
    for(const piece of plan.pieces){
      if(piece.isInit)initName=piece.name;
      pieces.set(piece.name,{...piece,initName:piece.isInit?null:initName});
    }
    let signature,firstRaw;
    const loadInit=async name=>{
      if(!initCache.has(name)){const bytes=await loadPiece(pieces.get(name));initCache.clear();initCache.set(name,bytes);}
      return initCache.get(name);
    };
    const source=new CustomPathedSource('playlist.m3u8',({path})=>{
      if(path==='playlist.m3u8')return new BufferSource(manifest);
      const piece=pieces.get(path);
      if(!piece)throw hlsError('HLS_MP4_SOURCE_INVALID','MP4 구성에 없는 영상 구간을 요청해 저장을 중단했습니다.');
      // Serialize reads and key-cache mutations. No library network calls.
      const pending=queue.then(async()=>{
        own.signal.throwIfAborted();
        if(piece.isInit)return new BufferSource(await loadInit(piece.name));
        const initBytes=piece.initName?await loadInit(piece.initName):null;
        const bytes=await loadPiece(piece);stage='mp4-remux';
        const format=piece.mp4?MP4:audioOnly && isPackedAudio(bytes)?ADTS:MPEG_TS;
        const inspected=await inspectSegment(bytes,initBytes,format,own.signal,{audioOnly});
        if(signature!==undefined && inspected.signature!==signature)throw changedError();
        signature=inspected.signature;
        if(firstRaw===undefined || piece.segmentNumber===1)firstRaw=firstRaw===undefined || piece.segmentNumber===1 ? inspected.first : firstRaw;
        finished.add(prefix+piece.segmentNumber);progress();
        return new BufferSource(bytes);
      });
      queue=pending.catch(()=>{});return pending;
    });
    const input=new Input({source,formats:HLS_FORMATS,formatOptions:{hls:{offsetTimestampsByDateTime:false}}});
    inputs.push(input);
    return {input,audioOnly,first:()=>firstRaw ?? null,accept:audio?(audioOnly?type=>type==='audio':type=>type==='video'):()=>true,clear:()=>initCache.clear()};
  };
  try{
    if(playlist?.type!=='media'||!playlist.segments.length)throw hlsError('HLS_NOT_READY','먼저 화질을 선택해 주세요.');
    if(audio && (audio.type!=='media' || !audio.segments.length))throw hlsError('HLS_AUDIO_NOT_READY','별도 음성 재생목록을 읽지 못했습니다.');
    const sources=[makeInput(playlist,'v',false),...(audio?[makeInput(audio,'a',true)]:[])];
    const target=new StreamTarget(new WritableStream({
      async write(chunk){
        own.signal.throwIfAborted();
        try{await writable.write({type:'write',position:chunk.position,data:chunk.data});written=Math.max(written,chunk.position+chunk.data.length);}
        catch(error){writeFailure=error?.code==='HLS_SIZE_LIMIT'?error:hlsError('HLS_FILE_WRITE','파일에 기록하지 못했습니다. 저장 공간과 폴더 권한을 확인해 주세요.',{stage:'file-write'});throw writeFailure;}
      },
      // Output.finalize/cancel can close this adapter. Only our transaction
      // below may close (commit) the actual user-selected file.
      close(){},abort(){}
    }),{chunked:true,chunkSize:1024*1024});
    output=new Output({target,format:new Mp4OutputFormat({fastStart:false})});
    output.setMetadataTags({});
    stage='mp4-remux';const expected=await copyPackets(sources,output,own.signal,onTracks,{audioLimit:audio && playlist.sliced ? playlist.duration+0.05 : null});
    own.signal.throwIfAborted();
    if(finished.size!==total)throw hlsError('HLS_MP4_INCOMPLETE','일부 영상 구간을 MP4에 넣지 못했습니다. 불완전한 파일은 저장하지 않았습니다. 원본 형식 저장을 이용해 주세요.');
    // Container finalization is still cancellable; close() below is the commit.
    await output.finalize();own.signal.throwIfAborted();
    if(writeFailure)throw writeFailure;
    stage='file-commit';onProgress({completed:finished.size,count:total,bytes:received,writtenBytes:written,phase:'commit'});
    own.signal.throwIfAborted();committing=true;await writable.close();
    onExpected(expected);
    return {bytes:written,receivedBytes:received,expected};
  }catch(error){
    const cause=own.signal.aborted?own.signal.reason:writeFailure || error;
    own.abort();for(const input of inputs)input.dispose();
    await output?.cancel().catch(()=>{});await writable.abort().catch(()=>{});
    const safe=cause?.safeMessage || ['AbortError','TimeoutError'].includes(cause?.name)?cause:hlsError(stage==='file-commit'?'HLS_FILE_WRITE':'HLS_MP4_REMUX_FAILED',stage==='file-commit'?'파일을 확정하지 못했습니다. 저장 공간과 폴더 권한을 확인해 주세요.':'MP4로 묶을 수 없는 영상 구간입니다. 아래 원본 형식 저장을 이용해 주세요.');
    throw normalizeHlsError(safe,{stage:safe.stage || stage,segmentIndex:safe.segmentIndex || lastIndex || null,segmentCount:total || null,bytesReceived:received});
  }finally{
    signal?.removeEventListener('abort',abort);for(const input of inputs)input.dispose();
  }
}

export async function assembleHlsMp4(playlist,{maxBytes=MAX_BYTES,...options}={}){
  const pageSize=1024*1024,pages=[];let size=0,closed=false;
  const writable={
    async write({position,data}){
      if(position+data.length>maxBytes)throw hlsError('HLS_SIZE_LIMIT','대체 저장의 512 MiB 용량 제한을 초과했습니다. 기본 MP4 저장을 이용해 주세요.');
      for(let offset=0;offset<data.length;){
        const index=Math.floor((position+offset)/pageSize),start=(position+offset)%pageSize;
        pages[index]??=new Uint8Array(pageSize);
        const n=Math.min(pageSize-start,data.length-offset);pages[index].set(data.subarray(offset,offset+n),start);offset+=n;
      }
      size=Math.max(size,position+data.length);
    },
    async close(){closed=true;},async abort(){pages.length=0;}
  };
  await streamHlsMp4(playlist,{...options,writable});
  if(!closed)throw hlsError('HLS_MP4_INCOMPLETE','MP4 파일을 완료하지 못했습니다.');
  return new Blob(pages.map((p,i)=>p.subarray(0,Math.min(pageSize,size-i*pageSize))),{type:'video/mp4'});
}
