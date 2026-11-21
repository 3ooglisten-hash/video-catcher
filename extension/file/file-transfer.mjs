import {transferFile, explainTransfer} from '../file-core.mjs';
import {createFileFetch} from '../file-request.mjs';
import {createPageFetch} from '../hls-page-fetch.mjs';
import {formatBytes} from '../media.mjs';
import {resolveSaveModes, openSavePicker} from '../save-stage.mjs';
import {rememberSave} from '../ui/save-memory.mjs';
import {openSpool, spoolSupported} from '../spool.mjs';
import {transferFileToSpool, fileIdentity, spoolFiles} from '../file-spool.mjs';
import {deliverDownload, canceledDownload, diskWarning, reportQueue} from '../save-flow.mjs';
import {$} from '../ui/dom.mjs';

const RETRYABLE = [
  'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_408', 'HTTP_429',
  'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  'NETWORK_FAILED', 'NETWORK_FETCH_FAILED', 'NOT_VIDEO', 'EMPTY_RESPONSE',
  'PAGE_TIMEOUT', 'PAGE_FETCH_FAILED', 'PAGE_STREAM_EXPIRED', 'INCOMPLETE_BODY'
];

function setPercent(page, percent) {
  const value = Math.max(0, Math.min(99, percent));
  $('progress').value = value;
  $('sticky-progress').value = value;
  page.ui.title?.progress(value);
}

export async function startFileTransfer(page, saveOverride = '', usePage = false) {
  if (!page.ready || page.busy || page.sourceBusy) return;

  const queued = !!page.job?.queued;
  const chosen = queued ? (page.saveModes.primary === 'buffer' ? 'buffer' : 'tracked')
    : ['tracked', 'direct', 'buffer'].includes(saveOverride) ? saveOverride
      : page.saveModes?.primary || resolveSaveModes().primary;
  const tracked = chosen === 'tracked';
  const direct = chosen === 'direct';
  const ask = queued ? false : page.settings?.askLocation !== false;
  const useSpool = (tracked || direct) && spoolSupported();

  if (useSpool && !queued && !page.diskConfirmed) {
    const size = page.job.size || 0;
    const needed = Math.max(0, size - (page.spoolInfo?.bytes || 0));
    const warning = diskWarning(needed, page.storageRoom);
    if (warning) {
      page.diskConfirmed = true;
      page.status(warning, false, 'ready');
      page.ui.startLabel('그래도 저장');
      return;
    }
  }

  await page.clearPendingDelivery();
  page.busy = true;
  $('cancel').disabled = false;
  page.errorCode = '';
  page.requestMode = usePage ? 'original-page' : 'extension';
  page.firstAttempt = null;
  page.failure = {};
  page.sourceDiagnostics = {};
  page.pageRetryAvailable = false;
  $('page-retry').hidden = true;
  $('page-retry-note').hidden = true;
  if ($('redirect-approval')) $('redirect-approval').hidden = true;
  page.controller = new AbortController();
  const signal = page.controller.signal;
  page.buttons();
  setPercent(page, 0);
  $('source-panel').hidden = true;

  page.saveMode = tracked ? 'stream-tracked' : direct ? 'stream-to-file' : 'buffer';
  const hasSource = !!page.job.sourceDocument || Number.isInteger(page.job.sourceTabId);

  let writable, savedFilename, downloadId = null, directHandle = null, spool = null;
  let deliverable = null, delivering = false, bytes = 0, resumedFrom = 0;
  const filename = savedFilename = page.saveName.get();

  try {
    if (direct) {
      page.status('저장 위치를 선택해 주세요.', false, 'preparing');
      // The picker needs the click's user activation: nothing slow before it.
      const startIn = page.saveStartIn instanceof Promise ? await page.saveStartIn : null;
      directHandle = await openSavePicker({suggestedName: filename, startIn: startIn || 'downloads', id: 'video-catcher'});
      signal.throwIfAborted();
      savedFilename = directHandle.name || filename;
    } else {
      page.status(tracked
        ? `영상을 브라우저 임시 공간으로 받습니다.${ask ? ' 완료 때 저장 위치를 묻습니다.' : ' 완료되면 다운로드/영상 담기 폴더에 저장합니다.'}`
        : '받은 뒤 브라우저에서 저장합니다.', false, 'preparing');
    }

    page.status(
      usePage
        ? '원본 페이지에서 받습니다. 같은 출처의 로그인 쿠키가 사용될 수 있습니다.'
        : '영상 서버에서 파일을 받고 있습니다.',
      false,
      'receiving'
    );

    const fetchImpl = createFileFetch({
      pageFetch: hasSource
        ? createPageFetch(page.jobId, {onSource: value => page.sourceDiagnostics = value})
        : undefined,
      getMode: () => page.requestMode,
      allowHttp: () => !!page.job.httpAllowed,
      allowedOrigins: () => page.job.allowedOrigins || []
    });
    const progress = ({bytes: received, total, phase, retryAttempt, retryLimit, retryDelayMs}) => {
      if (phase === 'commit') {
        $('cancel').disabled = true;
        page.status('파일 확정 중… 완료 표시가 나올 때까지 기다려 주세요.', false, 'committing');
        return;
      }
      if (phase === 'retry') {
        page.status(`연결이 끊겨 ${Math.ceil(retryDelayMs / 1000)}초 뒤 ${formatBytes(received)} 지점부터 이어 받습니다. 자동 이어받기 ${retryAttempt} / ${retryLimit}회`, false, 'retrying');
        return;
      }
      if (phase === 'restart') {
        page.status('서버가 이어받기를 지원하지 않거나 파일이 바뀌어 처음부터 다시 받습니다.', false, 'receiving');
        return;
      }
      if ($('task-state').dataset.state !== 'receiving') page.status('영상 서버에서 파일을 받고 있습니다.', false, 'receiving');
      if (total) setPercent(page, received / total * 100);
      else {
        $('progress').removeAttribute('value');
        $('sticky-progress').removeAttribute('value');
      }
      page.progressMessage(
        `${total ? Math.floor(Math.min(99, received / total * 100)) + '% · ' : ''}${formatBytes(received)}` +
        `${total ? ' / ' + formatBytes(total) : ' · 전체 크기 미확인'} 받음${resumedFrom ? ` · ${formatBytes(resumedFrom)}부터 이어받음` : ''}`
      );
    };

    if (useSpool) {
      spool = await openSpool(fileIdentity(page.job.url), {title: page.job.title, kind: 'file'});
      page.activeSpool = spool;
      const result = await transferFileToSpool(page.job.url, {spool, fetchImpl, signal, onProgress: info => {
        if (info.phase === 'fetch' && info.resumedFrom) resumedFrom = info.resumedFrom;
        progress(info);
      }});
      bytes = result.bytes;
      resumedFrom = result.resumedFrom;
      page.autoResumes = result.resumes;
      const files = await spoolFiles(spool);
      if (tracked) {
        deliverable = new Blob(files, {type: spool.meta?.mime || 'application/octet-stream'});
      } else {
        page.stage = 'file-write';
        writable = await directHandle.createWritable();
        let done = 0;
        for (const file of files) {
          signal.throwIfAborted();
          await writable.write(file);
          done += file.size;
          setPercent(page, done / bytes * 100);
          page.progressMessage(`파일에 기록하는 중 · ${formatBytes(done)} / ${formatBytes(bytes)}`);
        }
        progress({phase: 'commit'});
        await writable.close();
        writable = null;
      }
    } else {
      if (direct) writable = await directHandle.createWritable();
      const result = await transferFile(page.job.url, {signal, writable, fetchImpl, onProgress: progress});
      writable = null;
      bytes = result.bytes;
      deliverable = result.blob;
    }

    if (deliverable) {
      signal.throwIfAborted();
      delivering = true;
      page.status(ask ? '파일을 받았습니다. 브라우저에서 저장 위치를 선택해 주세요.' : '다운로드/영상 담기 폴더에 저장하고 있습니다.', false, 'committing');
      const saved = await deliverDownload(deliverable, filename, {ask, signal});
      delivering = false;
      downloadId = saved.id;
      page.namingFallback = saved.fallback || '';
      savedFilename = saved.name || savedFilename;
      await rememberSave({kind: 'download', id: downloadId, name: savedFilename});
    } else if (direct) {
      await rememberSave({kind: 'file', name: savedFilename, handle: directHandle});
    }

    await spool?.destroy();
    spool = null;
    page.spoolInfo = null;
    $('progress').value = 100;
    $('sticky-progress').value = 100;
    page.ui.complete(savedFilename, page.saveMode, {downloadId, handle: direct ? directHandle : null, fallback: page.namingFallback});
    const resumeNote = [resumedFrom ? `${formatBytes(resumedFrom)}는 이어받기로 재사용` : '', page.autoResumes ? `끊긴 연결을 ${page.autoResumes}회 자동으로 이어받음` : ''].filter(Boolean).join(' · ');
    page.autoResumes = 0;
    page.status(`저장 완료 · ${formatBytes(bytes)}${resumeNote ? ` · ${resumeNote}` : ''}. 이제 이 탭을 닫아도 됩니다.`, false, 'complete');
    await reportQueue(page, 'done', {name: savedFilename, downloadId});
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    if (delivering && deliverable && !signal.aborted) {
      page.keepPendingDelivery({source: deliverable, filename, spool, bytes, ask});
      spool = null;
      const canceled = canceledDownload(error);
      page.status(canceled
        ? '저장 위치 선택을 취소했습니다. 받은 파일은 그대로 있습니다. [저장 위치 다시 선택]을 누르세요.'
        : '브라우저 다운로드로 넘기지 못했습니다. 받은 파일은 그대로 있습니다. [저장 위치 다시 선택]을 누르세요.', !canceled, canceled ? 'canceled' : 'error');
      await reportQueue(page, 'failed', {code: error?.code || 'DOWNLOAD_INTERRUPTED'});
    } else {
      page.errorCode = error.code ||
        (error instanceof TypeError ? 'NETWORK_FETCH_FAILED' : error.name === 'TimeoutError' ? 'TIMEOUT' : error.name) ||
        'UNKNOWN';
      page.failure = {
        reason: error.safeMessage || (error instanceof TypeError ? '영상 서버에 연결하지 못했습니다.' : null),
        stage: error.stage || null,
        httpStatus: error.httpStatus || null,
        responseType: error.responseType || '',
        bytesReceived: error.bytesReceived || 0
      };
      const canceled = error.name === 'AbortError' || error.code === 'USER_CANCELED';
      page.status(
        explainTransfer(error),
        !canceled,
        canceled ? 'canceled' : /^SOURCE_/.test(page.errorCode) ? 'reconnect' : 'error'
      );
      page.pageRetryAvailable = !usePage && hasSource &&
        (error instanceof TypeError || RETRYABLE.includes(page.errorCode));
      $('page-retry').hidden = !page.pageRetryAvailable;
      $('page-retry-note').hidden = !page.pageRetryAvailable;
      await reportQueue(page, 'failed', {code: page.errorCode});
    }
  } finally {
    if (spool) {
      page.spoolInfo = spool.count ? {count: spool.count, bytes: spool.bytes} : null;
      await spool.close();
    }
    page.activeSpool = null;
    page.busy = false;
    page.buttons();
    page.updateSpoolNote();
  }

  if (['SOURCE_NOT_FOUND', 'SOURCE_FRAME_GONE', 'SOURCE_AMBIGUOUS'].includes(page.errorCode)) {
    await page.refreshSources();
  }
  if (page.errorCode === 'REQUEST_REDIRECT_BLOCKED' && !usePage) {
    await page.offerRedirect(saveOverride);
  }
}

export async function retryFileDelivery(page) {
  const pending = page.pendingDelivery;
  if (!pending || page.busy) return;
  page.busy = true;
  page.controller = new AbortController();
  page.buttons();
  try {
    page.status(pending.ask ? '브라우저에서 저장 위치를 선택해 주세요.' : '다운로드/영상 담기 폴더에 저장하고 있습니다.', false, 'committing');
    const saved = await deliverDownload(pending.source, pending.filename, {ask: pending.ask, signal: page.controller.signal});
    const name = saved.name || pending.filename;
    await rememberSave({kind: 'download', id: saved.id, name});
    await pending.spool?.destroy();
    page.pendingDelivery = null;
    page.spoolInfo = null;
    $('resave').hidden = true;
    page.ui.complete(name, page.saveMode, {downloadId: saved.id, fallback: saved.fallback});
    page.status(`저장 완료 · ${formatBytes(pending.bytes || 0)}. 이제 이 탭을 닫아도 됩니다.`, false, 'complete');
    await reportQueue(page, 'done', {name, downloadId: saved.id});
  } catch (error) {
    const canceled = canceledDownload(error) || page.controller.signal.aborted;
    page.status(canceled ? '저장 위치 선택을 취소했습니다. 받은 파일은 그대로 있습니다.' : '브라우저 다운로드로 넘기지 못했습니다. 다시 시도해 주세요.', !canceled, canceled ? 'canceled' : 'error');
  } finally {
    page.busy = false;
    page.buttons();
    page.updateSpoolNote();
  }
}
