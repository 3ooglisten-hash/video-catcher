import {MAX_BYTES} from './hls-core.mjs';
import {streamHlsPieces} from './hls-stream.mjs';
import {ZipWriter} from './zip-stream.mjs';
import {hlsError,normalizeHlsError} from './hls-errors.mjs';
const encode=value=>new TextEncoder().encode(value);
const readme=encode('영상 담기 · 로컬 HLS 묶음\r\n\r\nZIP 전체를 같은 폴더에 풀고, 로컬 HLS를 지원하는 플레이어에서 playlist.m3u8을 여세요. media 폴더도 재생목록 옆에 있어야 합니다. 하나의 MP4로 변환한 파일이 아닙니다.\r\n\r\n비암호화 영상 구간 바이트는 그대로 저장합니다. AES-128 구간은 복호화한 영상 바이트를 저장하며 키는 포함하지 않습니다. 재생목록의 주소는 로컬 상대 경로로 바꾸며 구간 전환·재생 시간·초기화 파일 변경을 유지합니다. 바이트 범위 요청은 잘라 받은 파일로 저장하므로 로컬 목록에는 BYTERANGE가 필요 없습니다. 원격 주소·토큰·헤더·페이지 제목은 목록에 넣지 않습니다.\r\n선택한 재생목록에 들어 있는 트랙만 포함합니다. 모든 플레이어·코덱·오디오 재생을 검증한 것은 아닙니다.\r\n\r\nVideo Catcher - Local HLS archive\r\n\r\nExtract the entire ZIP into one folder. Open playlist.m3u8 in a player that supports local HLS (including discontinuities and fragmented MP4). This is a media archive, not a converted MP4. Keep the media folder beside the playlist.\r\n\r\nAll referenced media bytes are included. AES-128 media is decrypted before storage; keys are never included. Original media URLs, signed tokens, headers and page titles are not included in the playlist. The playlist is regenerated using local relative paths; discontinuities, segment durations and initialization changes are preserved. Byte-range requests are stored as standalone files, so no byte-range tags are required.\r\n\r\nOnly tracks present in the selected playlist are included. Audio playback and compatibility with every player are not guaranteed.\r\n');
export function archivePlan(playlist){
  if(playlist?.type!=='media'||!playlist.archive||!playlist.segments.length)throw hlsError('HLS_NOT_READY','ZIP으로 저장할 재생목록을 먼저 선택해 주세요.');
  const pieces=[],lines=['#EXTM3U','#EXT-X-VERSION:6',`#EXT-X-TARGETDURATION:${Math.max(1,Math.ceil(Math.max(...playlist.segments.map(s=>s.duration))))}`,'#EXT-X-PLAYLIST-TYPE:VOD',`#EXT-X-DISCONTINUITY-SEQUENCE:${playlist.discontinuitySequence}`];
  let currentMap=null,mapIndex=0;
  for(let index=0;index<playlist.segments.length;index++){
    const segment=playlist.segments[index];
    for(let j=0;j<segment.discontinuitiesBefore;j++)lines.push('#EXT-X-DISCONTINUITY');
    // Re-fetch/re-store the initialization at every boundary: an unchanged URL
    // can have different bytes in a new period. Never guess a CDN URL.
    if(segment.init && (!currentMap || segment.discontinuitiesBefore || JSON.stringify(segment.init)!==JSON.stringify(currentMap))){
      const name=`media/init-${String(++mapIndex).padStart(5,'0')}.mp4`;pieces.push({...segment.init,mp4:true,isInit:true,name});lines.push(`#EXT-X-MAP:URI="${name}"`);currentMap=segment.init;
    }
    const name=`media/segment-${String(index+1).padStart(5,'0')}.${segment.init?'m4s':'ts'}`;
    pieces.push({...segment,mp4:!!segment.init,isInit:false,name});lines.push(`#EXTINF:${segment.duration},`,name);
  }
  for(let j=0;j<playlist.trailingDiscontinuities;j++)lines.push('#EXT-X-DISCONTINUITY');
  lines.push('#EXT-X-ENDLIST');return {pieces,playlist:encode(lines.join('\n')+'\n')};
}
export async function streamHlsArchive(playlist,{writable,signal,fetchImpl=fetch,onProgress=()=>{},readPiece,pieces:planned}={}){
  const zip=new ZipWriter(writable,{signal});
  const abortPreamble=()=>{void zip.abort().catch(()=>{});};
  try{
    const plan=archivePlan(playlist);
    signal?.addEventListener('abort',abortPreamble,{once:true});
    try{await zip.add('README.txt',readme);await zip.add('playlist.m3u8',plan.playlist);}
    finally{signal?.removeEventListener('abort',abortPreamble);}
    const result=await streamHlsPieces(planned || plan.pieces,{writable:zip,signal,fetchImpl,onProgress,readPiece,onPieceStart:piece=>zip.start(piece.name),onPieceEnd:()=>zip.end()});
    return {...result,archiveBytes:Number(zip.position),entryCount:zip.entries.length};
  }catch(error){await zip.abort().catch(()=>{});throw normalizeHlsError(error,{...(error.stage?{}:{stage:'file-write'})});}
}
export async function assembleHlsArchive(playlist,{maxBytes=MAX_BYTES,...options}={}){
  let size=0,closed=false;const chunks=[];
  const writable={async write(bytes){if(size+bytes.length>maxBytes)throw hlsError('HLS_SIZE_LIMIT','대체 저장의 512 MiB 용량 제한을 초과했습니다. 기본 ZIP 저장을 이용해 주세요.');chunks.push(bytes.slice());size+=bytes.length;},async close(){closed=true;},async abort(){chunks.length=0;}};
  await streamHlsArchive(playlist,{...options,writable});
  if(!closed)throw hlsError('HLS_UNEXPECTED','ZIP 파일을 완료하지 못했습니다.');
  return new Blob(chunks,{type:'application/zip'});
}
