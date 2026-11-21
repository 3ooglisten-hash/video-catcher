import {checkedKeyResponse} from './hls-key-response.mjs';
import {parseEncryption,segmentEncryption,createHlsDecryptor,MAX_ENCRYPTED_SEGMENT_BYTES} from './hls-crypto.mjs';
import {httpURL} from './media.mjs';
import {hlsError, normalizeHlsError} from './hls-errors.mjs';
import {idleNetwork,responseLength} from './response-check.mjs';
import {retryAfterMilliseconds} from './hls-retry.mjs';

export const MAX_BYTES = 512 * 1024 * 1024;
export function attributes(value) {
  const result = {};
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  for (const match of value.matchAll(pattern)) result[match[1]] = match[2].replace(/^"|"$/g, '');
  return result;
}
function resolve(value, base) {
  const result = httpURL(value, base);
  if (!result || value.includes('{$')) throw hlsError('HLS_URL_UNSUPPORTED', '지원하지 않는 재생목록 주소 형식입니다.');
  return result;
}
// Compare init sections by content, not by the per-tag KEY id: playlists that
// repeat an identical #EXT-X-KEY/#EXT-X-MAP before every segment are unchanged.
function initSignature(init) {
  if (!init) return '';
  const {url, range, encryption} = init;
  return JSON.stringify([url, range?.start ?? null, range?.end ?? null, encryption?.url ?? null, encryption?.iv ?? null]);
}

function range(value, url, previous) {
  if (!value) return null;
  const match = value.match(/^(\d+)(?:@(\d+))?$/);
  if (!match) throw hlsError('HLS_RANGE_INVALID', '잘못된 바이트 범위입니다.');
  const length = Number(match[1]);
  const offset = match[2] === undefined ? (previous?.url === url && previous.range ? previous.range.end + 1 : NaN) : Number(match[2]);
  if (!Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + length)) throw hlsError('HLS_RANGE_OFFSET', '바이트 범위의 시작 위치를 확인할 수 없습니다.');
  return {start: offset, end: offset + length - 1};
}

export function parsePlaylist(text, base) {
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map(v => v.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw hlsError('HLS_NOT_PLAYLIST', 'HLS 재생목록이 아닙니다. 로그인이 만료되었거나 서버가 다운로드를 제한할 수 있습니다.');
  const variants = [], segments = [], audio = [], subtitles = [];
  let key=null,keyId=0,mediaSequence=0n,mediaSequenceSeen=false,mediaKeySeen=false;
  let pendingVariant, pendingDuration, pendingRange, init = null, ended = false;
  let discontinuityCount = 0, pendingDiscontinuities = 0, discontinuitySequence = 0, sequenceSeen = false;
  for (const line of lines.slice(1)) {
    if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const session=line.startsWith('#EXT-X-SESSION-KEY:');
      const next=parseEncryption(attributes(line.slice(line.indexOf(':')+1)),base,++keyId,{session});
      if(!session){key=next;mediaKeySeen=true;}
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const value=line.slice(22);
      if(mediaSequenceSeen || segments.length || !/^\d{1,20}$/.test(value) || BigInt(value)>0xffffffffffffffffn)throw hlsError('HLS_SEQUENCE_INVALID','영상 순서 번호가 올바르지 않습니다.');
      mediaSequence=BigInt(value);mediaSequenceSeen=true;
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuityCount++; pendingDiscontinuities++;
      if (discontinuityCount > 10000) throw hlsError('HLS_SEGMENT_LIMIT','구간 전환 표시가 너무 많습니다. 최대 10,000개까지 지원합니다.');
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      const value=line.slice(30);
      if (sequenceSeen || segments.length || discontinuityCount || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw hlsError('HLS_SEQUENCE_INVALID','구간 전환 순서 번호가 올바르지 않습니다.');
      discontinuitySequence=Number(value); sequenceSeen=true;
    } else if (/^#EXT-X-GAP(?::|$)/.test(line)) {
      throw hlsError('HLS_GAP_UNSUPPORTED','서버가 누락된 영상 구간을 표시했습니다. 빠진 영상을 복원할 수 없어 저장을 중단했습니다.');
    } else if (line.startsWith('#EXT-X-SKIP:')) {
      throw hlsError('HLS_SKIP_UNSUPPORTED','일부 구간이 생략된 갱신용 재생목록입니다. 전체 구간이 포함된 VOD 재생목록이 필요합니다.');
    } else if (line === '#EXT-X-I-FRAMES-ONLY') {
      throw hlsError('HLS_IFRAMES_UNSUPPORTED','미리보기용 프레임 재생목록입니다. 일반 영상 화질을 선택해 주세요.');
    } else if (line.startsWith('#EXT-X-DEFINE:')) {
      throw hlsError('HLS_VARIABLES_UNSUPPORTED','주소 변수를 사용하는 재생목록은 아직 지원하지 않습니다. 변수가 없는 다른 화질을 선택해 주세요.');
    } else if (line.startsWith('#EXT-X-DISCONTINUITY:')) {
      throw hlsError('HLS_SEQUENCE_INVALID','구간 전환 표시 형식이 올바르지 않습니다.');
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const entry = attributes(line.slice(13));
      if (entry.URI) { try { entry.url = resolve(entry.URI, base); } catch { entry.url = ''; } }
      if (entry.TYPE === 'AUDIO') audio.push(entry);
      else if (entry.TYPE === 'SUBTITLES' && entry.url) subtitles.push(entry);
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      if (pendingVariant) throw hlsError('HLS_VARIANT_MISSING', '화질 주소가 누락된 재생목록입니다.');
      pendingVariant = attributes(line.slice(18));
    } else if (line.startsWith('#EXTINF:')) {
      pendingDuration = Number(line.slice(8).split(',')[0]);
      if (!Number.isFinite(pendingDuration) || pendingDuration < 0 || pendingDuration>Number.MAX_SAFE_INTEGER) throw hlsError('HLS_DURATION_INVALID', '잘못된 재생 시간입니다.');
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = line.slice(17);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const entry = attributes(line.slice(11));
      if (!entry.URI) throw hlsError('HLS_INIT_MISSING', '초기화 파일 주소가 없습니다.');
      const url = resolve(entry.URI, base);
      const next = {url, sequence:'initSegment', range: range(entry.BYTERANGE, url, init), encryption:segmentEncryption(key,0n,{init:true})};
      if (segments.length && !pendingDiscontinuities && initSignature(init) !== initSignature(next)) throw hlsError('HLS_INIT_CHANGED', '구간 전환 표시 없이 초기화 파일이 바뀌었습니다. 안전하게 저장할 수 없습니다.');
      init = next;
    } else if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (!line.startsWith('#')) {
      const url = resolve(line, base);
      if (pendingVariant) {
        variants.push({url, bandwidth: Number(pendingVariant.BANDWIDTH) || 0, resolution: pendingVariant.RESOLUTION || '', audioGroup: pendingVariant.AUDIO || '', subtitleGroup: pendingVariant.SUBTITLES || '', codecs: pendingVariant.CODECS || ''});
        pendingVariant = undefined;
      } else {
        if (pendingDuration === undefined) throw hlsError('HLS_SEGMENT_INFO_MISSING', '영상 구간 정보가 누락되었습니다.');
        const sequence=mediaSequence+BigInt(segments.length);
        if(sequence>0xffffffffffffffffn)throw hlsError('HLS_SEQUENCE_INVALID','영상 순서 번호가 너무 큽니다.');
        segments.push({url, sequence:sequence.toString(), duration: pendingDuration, range: range(pendingRange, url, segments.at(-1)), init, encryption:segmentEncryption(key,sequence), discontinuitiesBefore:pendingDiscontinuities});
        pendingDiscontinuities=0;
        pendingDuration = undefined;
        pendingRange = undefined;
      }
    }
  }
  if (pendingVariant || pendingDuration !== undefined || pendingRange !== undefined) throw hlsError('HLS_PLAYLIST_INCOMPLETE', '재생목록이 완전하지 않습니다.');
  if (variants.length && (segments.length || discontinuityCount || sequenceSeen || mediaSequenceSeen || mediaKeySeen || init)) throw hlsError('HLS_PLAYLIST_MIXED', '화질 목록과 영상 구간 정보가 혼합되어 있습니다.');
  if (variants.length) {
    const rendition = entry => ({group: entry['GROUP-ID'] || '', name: (entry.NAME || '').slice(0, 80), language: (entry.LANGUAGE || '').slice(0, 35),
      default: entry.DEFAULT === 'YES', autoselect: entry.AUTOSELECT === 'YES', forced: entry.FORCED === 'YES', url: entry.url || ''});
    const audioRenditions = audio.map(rendition), subtitleRenditions = subtitles.map(rendition);
    return {type: 'master', audio: audioRenditions, subtitles: subtitleRenditions,
      variants: variants.map(v => ({...v,
        separateAudio: audioRenditions.some(a => a.group === v.audioGroup && a.url),
        audioOptions: audioRenditions.filter(a => a.group === v.audioGroup && a.url),
        subtitleOptions: subtitleRenditions.filter(s => s.group === v.subtitleGroup)
      })).sort((a, b) => b.bandwidth - a.bandwidth)};
  }
  if (!ended) throw hlsError('HLS_LIVE_UNSUPPORTED', '현재 진행 중인 라이브 스트리밍은 지원하지 않습니다. 종료된 VOD만 저장할 수 있습니다.');
  if (!segments.length) throw hlsError('HLS_SEGMENTS_EMPTY', '저장할 영상 구간을 찾지 못했습니다.');
  if (segments.length > 10000) throw hlsError('HLS_SEGMENT_LIMIT', '영상 구간이 너무 많습니다. 최대 10,000개까지 지원합니다.');
  if (!Number.isSafeInteger(discontinuitySequence+discontinuityCount)) throw hlsError('HLS_SEQUENCE_INVALID','구간 전환 순서 번호가 너무 큽니다.');
  return {type: 'media', segments, init, encrypted:segments.some(s=>s.encryption || s.init?.encryption), duration: segments.reduce((sum, v) => sum + v.duration, 0), extension: discontinuityCount ? 'zip' : init ? 'mp4' : 'ts', archive:discontinuityCount>0, discontinuityCount, discontinuitySequence, trailingDiscontinuities:pendingDiscontinuities};
}

async function readLimited(response, limit, network, purpose, expected, onBytes) {
  const signal=network.signal;
  const sizeError=()=>purpose==='key' ? hlsError('HLS_KEY_SIZE','서버가 올바른 16바이트 HLS 키를 반환하지 않았습니다.') : purpose==='encrypted' ? hlsError('HLS_ENCRYPTED_SEGMENT_SIZE_LIMIT','암호화된 개별 구간이 64 MiB를 초과했습니다. 더 작은 구간을 사용하는 다른 화질을 선택해 주세요.') : purpose==='playlist' ? hlsError('HLS_PLAYLIST_SIZE_LIMIT','재생목록 크기가 2 MiB 제한을 초과했습니다.') : hlsError('HLS_SIZE_LIMIT','대체 저장의 512 MiB 용량 제한을 초과했습니다. 기본 영상 저장 버튼으로 디스크에 직접 저장해 주세요.');
  if (expected!==null && expected > limit) { await response.body?.cancel(); throw sizeError(); }
  if (!response.body) throw hlsError('HLS_RESPONSE_EMPTY', '서버 응답이 비어 있습니다.');
  const reader = response.body.getReader();
  const abort=()=>{void reader.cancel(signal.reason).catch(()=>{});};signal.addEventListener('abort',abort,{once:true});
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const {done, value} = await network.wait(()=>reader.read());signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw sizeError();
      if(expected!==null && size>expected)throw hlsError('HLS_SIZE_MISMATCH','수신한 구간 크기가 서버가 알린 크기를 초과했습니다.');
      chunks.push(value);
      onBytes?.(value.byteLength);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { signal.removeEventListener('abort',abort);reader.releaseLock(); }
  if(expected!==null && size!==expected)throw hlsError('HLS_SIZE_MISMATCH','영상 구간을 끝까지 받지 못했습니다.',{incompleteBody:true});
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export function responseBodyKind(value) {
  const text = (typeof value === 'string' ? value.slice(0,8192) : new TextDecoder().decode(value.subarray(0,8192))).replace(/^\uFEFF/, '').trimStart();
  if (!text.length) return 'empty';
  if (/^#EXTM3U(?:\r?\n|$)/.test(text)) return 'hls';
  if (/^(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html\b|html\b|head\b|body\b|script\b|meta\b|form\b)/i.test(text)) return 'html';
  return 'other';
}

export function validateHlsResponse(response, byteRange) {
  if (!response.ok) {
    throw hlsError('HTTP_' + response.status, `서버 응답 ${response.status}. 원본 페이지에서 재생한 뒤 다시 시도해 주세요.`);
  }
  if (byteRange) {
    const match = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i);
    if (response.status !== 206 || !match || Number(match[1]) !== byteRange.start || Number(match[2]) !== byteRange.end) {
      throw hlsError('HLS_RANGE_RESPONSE', '서버가 요청한 바이트 범위를 제공하지 않았습니다.');
    }
  } else if (response.status === 206) {
    throw hlsError('HLS_PARTIAL_RESPONSE', '서버가 전체 구간 대신 일부 데이터만 반환했습니다.');
  }
}

export function validateHlsSegment(prefix, {mp4, isInit, byteLength} = {}) {
  if (byteLength===0) throw hlsError('HLS_SEGMENT_EMPTY', '비어 있는 영상 구간입니다.');
  if (mp4) {
    const box = new TextDecoder().decode(prefix.slice(4,8));
    const allowed = isInit ? ['ftyp','moov'] : ['styp','moof','sidx','emsg','prft'];
    if (!allowed.includes(box)) throw hlsError('HLS_MP4_FORMAT', '지원되지 않거나 손상된 MP4 구간입니다.');
  } else if (prefix[0]!==0x47 || (prefix.length>188 && prefix[188]!==0x47) || (byteLength!==undefined && byteLength%188!==0)) {
    throw hlsError('HLS_TS_FORMAT', '이 재생목록은 지원되는 MPEG-TS 영상 형식이 아닙니다.');
  }
}

export async function request(url, byteRange, limit, signal, fetchImpl = fetch, purpose = 'segment', keyContext = null, onBytes) {
  let meta = {};
  const network=idleNetwork(signal);
  try {
  if (!httpURL(url)) throw hlsError('HLS_URL_INVALID', '올바르지 않은 영상 주소입니다.');
  const options={credentials:'omit',...(purpose==='key'?{cache:'no-store',keyContext}:{}),signal:network.signal,mediaStage:purpose==='playlist'?'playlist-fetch':purpose==='key'?'key-fetch':purpose==='init'?'init-fetch':'segment-fetch',mediaEncrypted:purpose==='encrypted',headers:byteRange?{Range:`bytes=${byteRange.start}-${byteRange.end}`}:{}};
  let response = await (fetchImpl.managesTimeout?fetchImpl(url,options):network.wait(()=>fetchImpl(url,options)));
  if(purpose==='key')response=await checkedKeyResponse(response,{signal:network.signal});
  const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  meta = {httpStatus:response.status, responseType: /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(rawMime) ? rawMime : ''};
  try { validateHlsResponse(response,byteRange); }
  catch(error) { error.retryAfterMs=retryAfterMilliseconds(response.headers.get('retry-after'));await response.body?.cancel().catch(()=>{}); throw error; }
  let expected;
  try {expected=responseLength(response,{range:byteRange});}catch {await response.body?.cancel().catch(()=>{});throw hlsError('HLS_SIZE_MISMATCH','구간의 크기나 바이트 범위가 올바르지 않습니다.');}
  const bytes = await readLimited(response, limit, network, purpose,expected,onBytes);
  // Some servers label valid HLS/TS/MP4 as text/html. Inspect the actual bytes
  // before rejecting; HTML is data here and must never be executed.
  meta.bodyKind = responseBodyKind(bytes);
  if (meta.bodyKind === 'html' && purpose!=='encrypted' && !(purpose==='key' && bytes.length===16)) throw hlsError('HLS_HTML_RESPONSE', '서버가 영상 대신 HTML 문서를 반환했습니다. 원본 페이지에서 영상이 재생되는지 확인해 주세요.');
  if (byteRange && bytes.byteLength !== byteRange.end - byteRange.start + 1) throw hlsError('HLS_SIZE_MISMATCH', '영상 구간의 크기가 올바르지 않습니다.');
  return {bytes, url: response.url || url, ...meta};
  } catch (error) { throw normalizeHlsError(error, meta); } finally {network.dispose();}
}

export function parsePlaylistResponse(result) {
  const bodyKind = responseBodyKind(result.text || '');
  try {
    if (bodyKind === 'html') throw hlsError('HLS_HTML_RESPONSE', '서버가 재생목록 대신 HTML 문서를 반환했습니다. 원본 페이지에서 다시 재생해 주세요.');
    if (!result.text?.trim()) throw hlsError('HLS_RESPONSE_EMPTY', '서버 응답이 비어 있습니다.');
    return parsePlaylist(result.text, result.url);
  } catch (error) { throw normalizeHlsError(error, {stage:'playlist-parse', httpStatus:result.httpStatus, responseType:result.responseType,bodyKind}); }
}

export async function loadPlaylist(url, signal, fetchImpl = fetch) {
  let result;
  try { result = await request(url, null, 2 * 1024 * 1024, signal, fetchImpl, 'playlist'); }
  catch (error) { throw normalizeHlsError(error, {stage:'playlist-fetch'}); }
  return parsePlaylistResponse({...result, text:new TextDecoder().decode(result.bytes)});
}

export async function assemble(playlist, {signal, onProgress = () => {}, maxBytes = MAX_BYTES, fetchImpl = fetch} = {}) {
  if (playlist.type !== 'media') throw hlsError('HLS_NOT_READY', '먼저 화질을 선택해 주세요.');
  if (playlist.archive) throw hlsError('HLS_ARCHIVE_REQUIRED','구간 전환이 있는 영상은 원본 HLS ZIP으로 저장해 주세요.');
  const pieces = playlist.init ? [playlist.init, ...playlist.segments] : playlist.segments;
  let total = 0;
  const chunks = [];
  const decrypt=createHlsDecryptor({signal,takeKey:fetchImpl.takePlayerKey,readKey:async (url,context)=>(await request(url,null,16,signal,fetchImpl,'key',context)).bytes});
  for (let index = 0; index < pieces.length; index++) {
    let meta = {};
    try {
    signal?.throwIfAborted();
    const piece=pieces[index];
    const result = await request(piece.url, piece.range, piece.encryption?MAX_ENCRYPTED_SEGMENT_BYTES:maxBytes-total, signal, fetchImpl,piece.encryption?'encrypted':playlist.init && index===0?'init':'segment');
    const bytes = await decrypt(piece,result.bytes);
    if(total+bytes.length>maxBytes)throw hlsError('HLS_SIZE_LIMIT','대체 저장의 512 MiB 용량 제한을 초과했습니다. 기본 영상 저장을 이용해 주세요.');
    meta = {httpStatus:result.httpStatus, responseType:result.responseType,bodyKind:result.bodyKind};
    validateHlsSegment(bytes,{mp4:!!playlist.init,isInit:index===0,byteLength:bytes.length});
    chunks.push(bytes);
    total += bytes.byteLength;
    onProgress({completed: index + 1, count: pieces.length, bytes: total});
    } catch (error) { throw normalizeHlsError(error, {...meta, stage:error.stage || (playlist.init && index === 0 ? 'init-fetch' : 'segment-fetch'), segmentIndex:index + 1, segmentCount:pieces.length}); }
  }
  return new Blob(chunks, {type: playlist.init ? 'video/mp4' : 'video/mp2t'});
}
