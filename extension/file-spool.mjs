// Resumable ordinary-file transfer. The body is written into fixed-size spool
// chunks; each chunk is committed when full. After an interruption the next
// request asks for `Range: bytes=<committed>-<last>` and continues only when
// the server answers with the exact range of the same file (total size and,
// when available, ETag/Last-Modified must match). Otherwise it starts over.
import {transferError} from './file-core.mjs';
import {PREFIX_LIMIT, validateFilePrefix, responseLength} from './response-check.mjs';
import {retryAfterMilliseconds, retryDelay} from './hls-retry.mjs';

export const FILE_CHUNK_BYTES = 16 * 1024 * 1024;
export const FILE_AUTO_RESUMES = 5;
const chunkName = index => `c${String(index).padStart(6, '0')}`;

export function fileIdentity(url) {
  // The full address: ordinary files are often identified by their query.
  return {kind: 'file', url: String(url)};
}

export function committedChunks(spool) {
  const names = [];
  let bytes = 0;
  for (let index = 0; spool.has(chunkName(index)); index++) {
    names.push(chunkName(index));
    bytes += spool.size(chunkName(index));
  }
  return {names, bytes};
}

export async function spoolFiles(spool) {
  const {names} = committedChunks(spool);
  const files = [];
  for (const name of names) files.push(await spool.file(name));
  return files;
}

const TRANSIENT = new Set(['HTTP_408', 'HTTP_429', 'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504', 'TIMEOUT', 'NETWORK_FETCH_FAILED',
  'PAGE_TIMEOUT', 'PAGE_FETCH_FAILED', 'PAGE_STREAM_EXPIRED', 'INCOMPLETE_BODY']);
function transient(error) {
  return error instanceof TypeError || error?.name === 'TimeoutError' || TRANSIENT.has(error?.code);
}

function contentRange(response) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') || '');
  if (!match) return null;
  const [start, end, total] = match.slice(1).map(Number);
  return [start, end, total].every(Number.isSafeInteger) ? {start, end, total} : null;
}

const strongValidator = value => typeof value === 'string' && /^"[^"\r\n]*"$/.test(value);
const validatorOf = response => {
  const etag = response.headers.get('etag');
  return strongValidator(etag) ? etag : '';
};

export async function transferFileToSpool(url, {
  spool, fetchImpl = fetch, signal, onProgress = () => {}, maxResumes = FILE_AUTO_RESUMES, wait = retryDelay, idleMs = 45000
} = {}) {
  let resumes = 0;
  let resumedFrom = committedChunks(spool).bytes;
  for (;;) {
    signal?.throwIfAborted();
    let {names, bytes: offset} = committedChunks(spool);
    const meta = spool.meta || {};
    // Every chunk is already committed (e.g. the delivery step was canceled
    // after a complete download): reuse it instead of fetching again.
    if (offset > 0 && Number.isSafeInteger(meta.total) && meta.total === offset) {
      await spool.flush();
      onProgress({bytes: offset, total: meta.total, resumedFrom: offset, phase: 'fetch'});
      return {bytes: offset, total: meta.total, resumedFrom: offset, resumes, integrity: 'length-verified'};
    }
    if (offset > 0 && (!(Number.isSafeInteger(meta.total) && meta.total > offset) || !strongValidator(meta.validator))) {
      await spool.reset({});
      ({names, bytes: offset} = committedChunks(spool));
      resumedFrom = 0;
    }
    const resuming = offset > 0;
    let chunk = null, reader, timer, received = 0, response;
    const controller = new AbortController();
    const abort = () => { controller.abort(signal.reason); void reader?.cancel(signal.reason).catch(() => {}); };
    signal?.addEventListener('abort', abort, {once: true});
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { controller.abort(new DOMException('응답 시간 초과', 'TimeoutError')); void reader?.cancel().catch(() => {}); }, idleMs);
    };
    let stage = 'file-fetch', restart = false;
    try {
      arm();
      response = await fetchImpl(url, {
        credentials: 'omit', signal: controller.signal, mediaPartial: resuming,
        headers: resuming ? {Range: `bytes=${offset}-${meta.total - 1}`, 'If-Range': meta.validator} : {}
      });
      clearTimeout(timer);
      if (!response.ok) {
        // 416/412 on a resume means the stored range no longer fits the
        // server's file (it shrank or changed): start over instead of failing.
        if (resuming && (response.status === 416 || response.status === 412)) {
          restart = true;
          throw transferError('RESUME_REJECTED', '서버의 파일이 바뀌어 처음부터 다시 받습니다.');
        }
        const retryAfter = retryAfterMilliseconds(response.headers.get('retry-after'));
        const hint = response.status === 401 || response.status === 403 ? '원본 페이지를 새로고침하고 재생한 뒤 확장에서 다시 선택해 주세요.' : '잠시 후 다시 시도해 주세요.';
        throw Object.assign(transferError(`HTTP_${response.status}`, `영상 서버가 요청을 거부했습니다. ${hint}`), {retryAfterMs: retryAfter, httpStatus: response.status});
      }
      const mime = (response.headers.get('content-type') || '').toLowerCase();
      if (/mpegurl|dash\+xml/.test(mime)) throw transferError('PLAYLIST_AS_FILE', '일반 파일이 아닌 스트리밍 재생목록입니다. 원본 페이지를 새로고침하고 HLS 항목으로 선택해 주세요.');
      let expected;
      if (resuming) {
        const range = response.status === 206 ? contentRange(response) : null;
        const validator = validatorOf(response);
        const encoded = (response.headers.get('content-encoding') || 'identity').toLowerCase() !== 'identity';
        if (!range || encoded || range.start !== offset || range.end !== meta.total - 1 || range.total !== meta.total ||
            !validator || validator !== meta.validator) {
          // The server ignored the range or the file changed: start over.
          restart = true;
          throw transferError('RESUME_REJECTED', '서버가 이어받기 요청을 받지 않아 처음부터 다시 받습니다.');
        }
        expected = meta.total - offset;
      } else {
        expected = responseLength(response, {wholeFile: true});
        spool.meta = {total: expected, validator: validatorOf(response), mime: mime.split(';')[0].trim().slice(0, 80)};
        await spool.flush();
      }
      const total = spool.meta.total ?? null;
      if (!response.body) throw transferError('EMPTY_RESPONSE', '서버 응답에 영상 데이터가 없습니다.');
      reader = response.body.getReader();
      const prefix = resuming ? null : new Uint8Array(PREFIX_LIMIT);
      let prefixLength = 0, validated = resuming;
      let chunkIndex = names.length;
      const report = () => onProgress({bytes: offset + received, total, resumedFrom, phase: 'fetch'});
      const put = async bytes => {
        let at = 0;
        while (at < bytes.length) {
          controller.signal.throwIfAborted();
          if (!chunk) { stage = 'file-write'; chunk = await spool.writer(chunkName(chunkIndex)); }
          const room = FILE_CHUNK_BYTES - chunk.size;
          const part = bytes.subarray(at, at + room);
          stage = 'file-write';
          await chunk.write(part);
          at += part.length;
          if (chunk.size >= FILE_CHUNK_BYTES) { await chunk.commit(); chunk = null; chunkIndex++; }
        }
        stage = 'file-read';
      };
      stage = 'file-read';
      report();
      for (;;) {
        controller.signal.throwIfAborted();
        arm();
        const result = await reader.read();
        clearTimeout(timer);
        if (result.done) break;
        received += result.value.byteLength;
        if (expected !== null && received > expected) throw transferError('SIZE_MISMATCH', '파일의 수신량이 서버가 알린 크기를 초과했습니다.');
        if (!validated) {
          const count = Math.min(prefix.length - prefixLength, result.value.length);
          prefix.set(result.value.subarray(0, count), prefixLength);
          prefixLength += count;
          if (prefixLength === prefix.length) {
            validateFilePrefix(prefix, mime);
            validated = true;
            await put(prefix);
            await put(result.value.subarray(count));
          }
        } else await put(result.value);
        report();
      }
      controller.signal.throwIfAborted();
      if (!validated) {
        if (!prefixLength) throw transferError('EMPTY_RESPONSE', '영상 파일이 비어 있습니다.');
        validateFilePrefix(prefix.subarray(0, prefixLength), mime);
        await put(prefix.subarray(0, prefixLength));
      }
      if (expected !== null && received !== expected) {
        throw transferError('INCOMPLETE_BODY', '파일을 끝까지 받지 못했습니다.');
      }
      if (chunk) { await chunk.commit(); chunk = null; }
      await spool.flush();
      const done = committedChunks(spool);
      if (total !== null && done.bytes !== total) throw transferError('SIZE_MISMATCH', '받은 파일 크기가 서버가 알린 크기와 다릅니다. 다시 시도해 주세요.');
      return {bytes: done.bytes, total, resumedFrom, resumes, integrity: total === null ? 'transport-only' : 'length-verified'};
    } catch (error) {
      clearTimeout(timer);
      await chunk?.abort();
      chunk = null;
      if (reader) await reader.cancel().catch(() => {}); else await response?.body?.cancel().catch(() => {});
      await spool.flush().catch(() => {});
      if (signal?.aborted) throw signal.reason;
      const failure = controller.signal.aborted && controller.signal.reason?.name === 'TimeoutError' ? controller.signal.reason : error;
      if (restart && resumes < maxResumes) {
        resumes++;
        await spool.reset({});
        resumedFrom = 0;
        onProgress({bytes: 0, total: null, phase: 'restart'});
        continue;
      }
      const canResume = Number.isSafeInteger(spool.meta?.total) && committedChunks(spool).bytes < spool.meta.total;
      if (canResume && transient(failure) && resumes < maxResumes && !(failure.retryAfterMs > 30000)) {
        resumes++;
        const delay = Math.max([1000, 2500, 5000, 10000, 20000][resumes - 1] || 20000, failure.retryAfterMs || 0);
        onProgress({bytes: committedChunks(spool).bytes, total: spool.meta.total, phase: 'retry', retryAttempt: resumes, retryLimit: maxResumes, retryDelayMs: delay});
        await wait(delay, signal);
        continue;
      }
      throw Object.assign(failure, {stage: failure.stage || stage, httpStatus: failure.httpStatus || response?.status || null, bytesReceived: offset + received});
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      try { reader?.releaseLock(); } catch {}
    }
  }
}
