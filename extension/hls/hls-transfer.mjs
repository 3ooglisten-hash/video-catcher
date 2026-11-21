import {assemble} from '../hls-core.mjs';
import {failedSegmentKeyContext} from '../player-key-request.mjs';
import {streamHls} from '../hls-stream.mjs';
import {streamHlsArchive, assembleHlsArchive} from '../hls-archive.mjs';
import {streamHlsMp4, assembleHlsMp4} from '../hls-mp4.mjs';
import {inspectMp4File} from '../mp4-inspection.mjs';
import {formatBytes, fileName} from '../media.mjs';
import {createStagedSave, resolveSaveModes, openSavePicker} from '../save-stage.mjs';
import {rememberSave} from '../ui/save-memory.mjs';
import {hlsError, failureDetails} from '../hls-errors.mjs';
import {openSpool, spoolSupported} from '../spool.mjs';
import {planPieces, fetchPiecesToSpool, verifySpoolReuse, DEFAULT_CONCURRENCY} from '../hls-plan.mjs';
import {deliverDownload, canceledDownload, diskWarning, reportQueue} from '../save-flow.mjs';
import {$} from '../ui/dom.mjs';
import {confirmKeySnapshot} from './hls-key-snapshot.mjs';
import {buildReport, showFailure, showInspection} from './hls-diagnostics.mjs';

function lockControls(page, busy) {
  $('start').disabled = busy || !page.selected;
  $('fallback').disabled = busy || !page.selected;
  $('original').disabled = busy || !page.selected || !!page.selectedAudio;
  $('quality').disabled = busy || page.variants.length < 2;
  if ($('audio-track')) $('audio-track').disabled = busy || ($('audio-track').options.length < 2);
  for (const id of ['range-start', 'range-end', 'ask-location', 'resave', 'discard-spool', 'subtitle-save']) {
    if ($(id)) $(id).disabled = busy;
  }
}

function setPercent(page, percent) {
  const value = Math.max(0, Math.min(99, percent));
  $('progress').value = value;
  $('sticky-progress').value = value;
  page.ui.title?.progress(value);
}

// Bytes the browser's private storage must hold for this save: the spool
// (minus what is already there) plus, for MP4/ZIP, the assembled output file.
function neededBytes(page, {original, archive, tracked}) {
  const estimate = page.estimateBytes?.() || 0;
  if (!estimate) return 0;
  const already = page.spoolInfo?.bytes || 0;
  const output = tracked && (!original || archive) ? estimate : 0;
  return Math.max(0, estimate - already) + output;
}

export async function startHlsTransfer(page, saveOverride = '', original = false) {
  if (!page.selected || page.busy || !page.privacyAccepted) return;
  let video, audio;
  try {
    ({video, audio} = page.effectiveSelection());
  } catch (error) {
    showFailure(page, error);
    return;
  }
  if (original && audio) return;

  const queued = !!page.job?.queued;
  const chosen = queued ? (page.saveModes.primary === 'buffer' ? 'buffer' : 'tracked')
    : ['tracked', 'direct', 'buffer'].includes(saveOverride) ? saveOverride
      : page.saveModes?.primary || resolveSaveModes().primary;
  const tracked = chosen === 'tracked';
  const direct = chosen === 'direct';
  const archive = original && !!video.archive;
  const ask = queued ? false : page.settings?.askLocation !== false;
  const useSpool = (tracked || direct) && spoolSupported();

  // Disk space: warn once per selection, the next click proceeds.
  if (useSpool && !queued && !page.diskConfirmed) {
    const warning = diskWarning(neededBytes(page, {original, archive, tracked}), page.storageRoom);
    if (warning) {
      page.diskConfirmed = true;
      page.status(warning, false, 'ready');
      page.ui.startLabel('그래도 저장');
      return;
    }
  }

  const usePage = page.requestMode === 'original-page';
  if (page.pageRetryAvailable && usePage) {
    page.firstAttempt = {
      errorCode: page.failure.errorCode || 'NETWORK_FAILED',
      httpStatus: page.failure.httpStatus || null,
      stage: page.failure.stage || 'segment-fetch',
      requestMode: 'extension'
    };
  }
  await page.clearPendingDelivery?.();
  page.pageRetryAvailable = false;
  $('page-retry').hidden = true;
  $('page-retry-note').hidden = true;
  $('origin-approval').hidden = true;
  $('key-snapshot').hidden = true;
  page.resetFailure();
  page.keyDiagnostics = {};
  page.trackInfo = {};
  page.inspection = {};
  page.retryTotal = 0;
  page.transferPlaylist = video;
  $('inspection-result').hidden = true;
  page.stage = 'file-picker';
  page.busy = true;
  $('cancel').disabled = false;
  page.controller = new AbortController();
  const signal = page.controller.signal;
  signal.addEventListener('abort', () => {
    page.playerKey.clearStagedKey();
    page.playerCryptoKeys.clear();
  }, {once: true});

  page.saveMode = original
    ? (archive
      ? (tracked ? 'hls-archive-tracked' : direct ? 'hls-archive-to-file' : 'hls-archive-buffer')
      : (tracked ? 'hls-stream-tracked' : direct ? 'hls-stream-to-file' : 'hls-buffer'))
    : (tracked ? 'hls-mp4-tracked' : direct ? 'hls-mp4-to-file' : 'hls-mp4-buffer');
  const extension = original ? (archive ? 'zip' : video.extension) : 'mp4';
  const filename = original
    ? fileName(page.titleForSave(), page.job.url, page.job.mime || '', extension)
    : page.saveName.get();
  let savedFilename = filename;
  page.saveName.setBusy(true);
  page.ui.result(extension, {archive, remux: !original});
  page.status(direct
    ? '저장 위치를 선택해 주세요.'
    : tracked
      ? `영상을 브라우저 임시 공간으로 받습니다.${ask ? ' 완료 때 저장 위치를 묻습니다.' : ' 완료되면 다운로드/영상 담기 폴더에 저장합니다.'}`
      : '받은 뒤 브라우저에서 저장합니다.',
    false,
    'preparing');
  lockControls(page, true);
  $('cancel').hidden = false;
  $('retry').hidden = true;
  setPercent(page, 0);

  let writable, handle, staged = null, spool = null, downloadId = null, expected, bytes = 0;
  let deliverable = null, delivering = false;
  const check = async source => {
    page.stage = 'mp4-verify';
    $('cancel').disabled = false;
    page.status('MP4 구조와 영상·음성 데이터를 다시 읽어 확인하고 있습니다.', false, 'verifying');
    const blob = typeof source === 'function' ? await source() : source;
    signal.throwIfAborted();
    page.inspection = await inspectMp4File(blob, {
      expected,
      playlistDuration: video.duration,
      signal,
      onProgress: ({completed, count}) => {
        $('progress').setAttribute('aria-valuetext', `파일 검사 ${completed} / ${count}개 패킷`);
        page.progressMessage(`파일 검사 중 · ${completed.toLocaleString()} / ${count.toLocaleString()}개 패킷`);
      }
    });
  };
  const checkSafely = async source => {
    try { await check(source); }
    catch (error) {
      if (signal.aborted && error?.name === 'AbortError' && !writable) throw error;
      page.inspection = {status: signal.aborted ? 'canceled' : 'failed'};
      page.failure = failureDetails(hlsError(
        page.inspection.status === 'canceled' ? 'MP4_CHECK_CANCELED' : 'MP4_CHECK_FAILED',
        '파일은 저장되었지만 검사를 완료하지 못했습니다. 저장된 파일의 재생 상태를 확인해 주세요.',
        {stage: 'mp4-verify'}
      ));
    }
  };
  const onTracks = info => {
    page.trackInfo = info;
    $('summary').textContent = `${page.durationLabel(video.duration)} · ${video.segments.length}개 구간 · 영상 ${info.videoTracks}개 · ${info.audioTracks ? '음성 ' + info.audioTracks + '개 포함' : '음성 트랙 없음'}${audio ? ' (별도 음성 합침)' : ''}`;
  };
  const retryMessage = ({segmentIndex, retryAttempt, retryLimit, retryDelayMs}) => {
    page.retryTotal++;
    page.status(`${segmentIndex}번 구간을 ${Math.ceil(retryDelayMs / 1000)}초 뒤 다시 받습니다. 자동 재시도 ${retryAttempt} / ${retryLimit}회 · 받은 구간은 유지합니다.`, false, 'retrying');
  };

  try {
    if (direct) {
      // The picker needs the click's user activation: nothing slow before it.
      handle = await openSavePicker({
        suggestedName: filename,
        startIn: (page.saveStartIn instanceof Promise ? await page.saveStartIn : null) || 'downloads',
        id: 'video-catcher-hls'
      });
      signal.throwIfAborted();
      savedFilename = handle.name || filename;
    }

    // The key-cache pre-check reads the source player; without one (source tab
    // gone, queued job) keys are requested from the server as usual.
    if (!queued && page.availableSource()) await confirmKeySnapshot(page, signal);

    if (useSpool) {
      // ---- 1. Network: fill the resumable spool (parallel, retried). ----
      page.stage = 'segment-fetch';
      page.status('받은 구간을 확인하고 있습니다.', false, 'receiving');
      spool = await openSpool(page.identity, {title: page.job.title, kind: 'hls'});
      page.activeSpool = spool;
      const videoPlan = planPieces(video, 'v');
      const audioPlan = audio ? planPieces(audio, 'a', {audioOnly: true}) : null;
      const pieces = [...videoPlan.pieces, ...(audioPlan?.pieces || [])];
      if (spool.count) {
        const verified = await verifySpoolReuse(pieces, {spool, fetchImpl: page.activeFetch, signal});
        if (verified.reset) page.status('보관한 구간이 현재 영상과 달라 처음부터 받습니다.', false, 'receiving');
      }
      const unit = '개 구간';
      const fetched = await fetchPiecesToSpool(pieces, {
        spool,
        fetchImpl: page.activeFetch,
        signal,
        keyCache: page.playerCryptoKeys,
        concurrency: page.requestMode === 'original-page' ? 1 : DEFAULT_CONCURRENCY,
        onProgress: info => {
          if (info.phase === 'retry') { retryMessage(info); return; }
          if ($('task-state').dataset.state !== 'receiving') page.status('영상 구간을 받고 있습니다.', false, 'receiving');
          const percent = info.count ? info.completed / info.count * 100 : 0;
          setPercent(page, percent);
          $('progress').setAttribute('aria-valuetext', `${info.completed} / ${info.count}${unit}`);
          page.progressMessage(`${Math.floor(percent)}% · ${info.completed} / ${info.count}${unit} · ${formatBytes(info.bytes)} 받음${info.reused ? ` · 이어받기 ${info.reused}개` : ''}`);
        }
      });
      bytes = spool.bytes;
      page.spoolInfo = {count: spool.count, bytes: spool.bytes};
      if (fetched.reused) page.resumedPieces = fetched.reused;

      // ---- 2. Assemble locally (no network). ----
      const readPiece = piece => spool.read(piece.spoolName);
      setPercent(page, 0);
      if (!original) {
        page.stage = 'mp4-remux';
        page.status('받은 구간을 MP4 하나로 묶고 있습니다.', false, 'receiving');
        if (tracked) { staged = await createStagedSave(filename); writable = staged.writable; handle = staged.handle; }
        else writable = await handle.createWritable();
        const result = await streamHlsMp4(video, {
          writable, signal, readPiece, audio, keyCache: page.playerCryptoKeys,
          onExpected: value => expected = value,
          onTracks,
          onProgress: ({completed, count, phase}) => {
            if (phase === 'commit') { $('cancel').disabled = true; page.status('파일 확정 중… 완료 표시가 나올 때까지 기다려 주세요.', false, 'committing'); return; }
            const percent = count ? completed / count * 100 : 0;
            setPercent(page, percent);
            page.progressMessage(`MP4로 묶는 중 · ${completed} / ${count}${unit}`);
          }
        });
        bytes = result.bytes;
        writable = null;
        await checkSafely(() => handle.getFile());
        if (tracked) deliverable = await staged.file();
      } else if (archive) {
        page.stage = 'file-write';
        page.status('받은 구간을 ZIP으로 묶고 있습니다.', false, 'receiving');
        if (tracked) { staged = await createStagedSave(filename); writable = staged.writable; }
        else writable = await handle.createWritable();
        const plan = planPieces({...video, archive: true}, 'v');
        const result = await streamHlsArchive({...video, archive: true}, {
          writable, signal, readPiece, pieces: plan.pieces,
          onProgress: ({completed, count}) => { setPercent(page, completed / count * 100); page.progressMessage(`ZIP으로 묶는 중 · ${completed} / ${count}개 파일`); }
        });
        bytes = result.archiveBytes ?? result.bytes;
        writable = null;
        if (tracked) deliverable = await staged.file();
      } else {
        // Plain TS / fMP4: the file is the spool pieces back to back. Tracked
        // saves hand the browser a Blob of the stored files (no extra copy).
        const files = [];
        for (const piece of videoPlan.pieces) files.push(await spool.file(piece.spoolName));
        bytes = files.reduce((sum, file) => sum + file.size, 0);
        if (tracked) deliverable = new Blob(files, {type: video.init ? 'video/mp4' : 'video/mp2t'});
        else {
          page.stage = 'file-write';
          writable = await handle.createWritable();
          let done = 0;
          for (const file of files) {
            signal.throwIfAborted();
            await writable.write(file);
            done++;
            setPercent(page, done / files.length * 100);
            page.progressMessage(`파일에 기록하는 중 · ${done} / ${files.length}${unit}`);
          }
          $('cancel').disabled = true;
          page.status('파일 확정 중… 완료 표시가 나올 때까지 기다려 주세요.', false, 'committing');
          await writable.close();
          writable = null;
        }
      }
    } else if (direct) {
      // No private storage: stream straight into the picked file (no resume).
      writable = await handle.createWritable();
      page.stage = 'segment-fetch';
      page.status('영상 구간을 다운로드하고 있습니다.', false, 'receiving');
      const options = {
        signal, fetchImpl: page.activeFetch, keyCache: page.playerCryptoKeys, audio,
        onExpected: value => expected = value, onTracks,
        onProgress: ({completed, count, bytes: received, phase, ...info}) => {
          if (phase === 'commit') { $('cancel').disabled = true; page.status('파일 확정 중… 완료 표시가 나올 때까지 기다려 주세요.', false, 'committing'); return; }
          if (phase === 'retry') { retryMessage(info); return; }
          setPercent(page, completed / count * 100);
          page.progressMessage(`${Math.floor(completed / count * 100)}% · ${completed} / ${count}개 구간 · ${formatBytes(received)} 받음`);
        }
      };
      const result = await (original ? (archive ? streamHlsArchive : streamHls) : streamHlsMp4)(video, {...options, writable});
      bytes = result.archiveBytes ?? result.bytes;
      writable = null;
      if (!original) await checkSafely(() => handle.getFile());
    } else {
      page.stage = 'segment-fetch';
      page.status('영상 구간을 다운로드하고 있습니다.', false, 'receiving');
      const blob = await (original ? (archive ? assembleHlsArchive : assemble) : assembleHlsMp4)(video, {
        signal, fetchImpl: page.activeFetch, keyCache: page.playerCryptoKeys, audio,
        onExpected: value => expected = value, onTracks,
        onProgress: ({completed, count, bytes: received, phase, ...info}) => {
          if (phase === 'retry') { retryMessage(info); return; }
          if (phase === 'commit') return;
          setPercent(page, completed / count * 100);
          page.progressMessage(`${Math.floor(completed / count * 100)}% · ${completed} / ${count}개 구간 · ${formatBytes(received)} 받음`);
        }
      });
      bytes = blob.size;
      if (!original) await check(blob);
      deliverable = blob;
    }

    // ---- 3. Hand the file to the browser download manager. ----
    if (deliverable) {
      signal.throwIfAborted();
      page.stage = 'file-save';
      delivering = true;
      page.status(ask ? '파일을 저장하고 있습니다. 브라우저에서 저장 위치를 선택해 주세요.' : '다운로드/영상 담기 폴더에 저장하고 있습니다.', false, 'committing');
      const saved = await deliverDownload(deliverable, filename, {ask, signal, cleanup: staged ? () => staged.remove() : undefined});
      delivering = false;
      downloadId = saved.id;
      page.namingFallback = saved.fallback || '';
      savedFilename = saved.name || savedFilename;
      staged = null;
      await rememberSave({kind: 'download', id: downloadId, name: savedFilename});
    } else if (direct) {
      await rememberSave({kind: 'file', name: savedFilename, handle});
    }

    await spool?.destroy();
    spool = null;
    page.activeSpool = null;
    page.spoolInfo = null;
    page.updateSpoolNote?.();
    $('progress').value = 100;
    $('sticky-progress').value = 100;
    page.playerKey.clearStagedKey();
    page.playerCryptoKeys.clear();
    page.ui.complete(savedFilename, page.saveMode, {downloadId, handle: direct ? handle : null, fallback: page.namingFallback});
    if (!original) showInspection(page, direct || tracked ? '저장된 파일을 다시 읽어 검사' : '브라우저에 전달한 MP4 데이터 검사');
    const needsCheck = !original && page.inspection.status !== 'passed';
    const resumed = page.resumedPieces ? ` · 이어받기로 ${page.resumedPieces}개 구간 재사용` : '';
    page.resumedPieces = 0;
    page.status(
      needsCheck
        ? `파일은 저장됐습니다 · ${formatBytes(bytes)}${resumed}. 아래 파일 검사 결과를 확인해 주세요.`
        : `저장 완료 · ${formatBytes(bytes)}${resumed}.${archive ? ' ZIP을 모두 풀고 playlist.m3u8을 여세요.' : !original ? ' 파일 검사 완료. 저장한 MP4 파일 하나를 플레이어에서 여세요.' : ' 이제 이 탭을 닫아도 됩니다.'}`,
      false,
      needsCheck ? 'warning' : 'complete'
    );
    if (needsCheck) {
      $('diagnostic-detail').hidden = false;
      $('diagnostic-text').textContent = buildReport(page);
    }
    await reportQueue(page, needsCheck ? 'warning' : 'done', {name: savedFilename, downloadId});
    if (!queued && $('subtitle-with-video')?.checked && !$('subtitle-field').hidden) void page.saveSubtitles?.();
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    if (delivering && deliverable && !signal.aborted) {
      // The video is complete; only the browser save step failed or the
      // location dialog was closed. Keep it for [저장 위치 다시 선택].
      page.keepPendingDelivery({source: deliverable, filename, staged, spool, bytes, ask});
      staged = null;
      spool = null;
      const canceled = canceledDownload(error);
      page.status(canceled
        ? '저장 위치 선택을 취소했습니다. 받은 영상은 그대로 있습니다. [저장 위치 다시 선택]을 누르세요.'
        : '브라우저 다운로드로 넘기지 못했습니다. 받은 영상은 그대로 있습니다. [저장 위치 다시 선택]을 누르세요.', !canceled, canceled ? 'canceled' : 'error');
      await reportQueue(page, 'failed', {code: error?.code || 'DOWNLOAD_INTERRUPTED'});
    } else {
      if (staged) { await staged.remove(); staged = null; }
      showFailure(page, error);
      $('retry').hidden = false;
      page.offerPageRetry(error);
      if (/^HLS_MP4_/.test(page.failure.errorCode)) $('save-method').open = true;
      await reportQueue(page, 'failed', {code: page.failure.errorCode || 'UNKNOWN'});
    }
  } finally {
    if (spool) {
      page.spoolInfo = spool.count ? {count: spool.count, bytes: spool.bytes} : null;
      await spool.close();
      page.activeSpool = null;
    }
    page.updateSpoolNote?.();
    const cancelFocused = document.activeElement === $('cancel');
    page.busy = false;
    lockControls(page, false);
    $('cancel').hidden = true;
    $('key-snapshot').hidden = true;
    page.saveName.setBusy(false);
    if (cancelFocused && page.selected) $('start').focus();
  }
}
// [저장 위치 다시 선택]: hand the already finished file to the browser again.
export async function retryDelivery(page) {
  const pending = page.pendingDelivery;
  if (!pending || page.busy) return;
  page.busy = true;
  page.controller = new AbortController();
  lockControls(page, true);
  $('cancel').hidden = false;
  $('cancel').disabled = false;
  try {
    page.stage = 'file-save';
    page.status(pending.ask ? '브라우저에서 저장 위치를 선택해 주세요.' : '다운로드/영상 담기 폴더에 저장하고 있습니다.', false, 'committing');
    const saved = await deliverDownload(pending.source, pending.filename, {ask: pending.ask, signal: page.controller.signal});
    const name = saved.name || pending.filename;
    await rememberSave({kind: 'download', id: saved.id, name});
    await pending.staged?.remove();
    await pending.spool?.destroy();
    page.pendingDelivery = null;
    page.spoolInfo = null;
    $('resave').hidden = true;
    page.ui.complete(name, page.saveMode, {downloadId: saved.id, fallback: saved.fallback});
    page.status(`저장 완료 · ${formatBytes(pending.bytes || 0)}.`, false, 'complete');
    await reportQueue(page, 'done', {name, downloadId: saved.id});
  } catch (error) {
    const canceled = canceledDownload(error) || page.controller.signal.aborted;
    page.status(canceled ? '저장 위치 선택을 취소했습니다. 받은 영상은 그대로 있습니다.' : '브라우저 다운로드로 넘기지 못했습니다. 다시 시도해 주세요.', !canceled, canceled ? 'canceled' : 'error');
  } finally {
    page.busy = false;
    lockControls(page, false);
    $('cancel').hidden = true;
    page.updateSpoolNote?.();
  }
}

export async function recheckFailedPlayerKey(page) {
  const previous = {...page.failure};
  const target = failedSegmentKeyContext(page.transferPlaylist || page.selected, previous.segmentIndex);
  if (!target) {
    await page.inspect();
    return;
  }

  page.keyDiagnostics = {};
  page.busy = true;
  page.controller = new AbortController();
  lockControls(page, true);
  $('cancel').hidden = false;
  $('cancel').disabled = false;
  $('retry').disabled = true;
  page.status(
    `원본 플레이어 메모리에서 ${previous.segmentIndex}번 구간의 AES 키를 확인합니다. 서버에 키 주소 요청을 보내지 않습니다.`,
    false,
    'preparing'
  );

  let bytes;
  try {
    bytes = await page.playerKey(target.keyURL, {
      signal: page.controller.signal,
      keyContext: target.keyContext
    });
    page.controller.signal.throwIfAborted();
    if (!await page.playerKey.stageVerifiedKey(target.keyURL, target.keyId, target.keyContext, bytes)) {
      throw hlsError(
        'HLS_CRYPTO_UNAVAILABLE',
        '확인한 키를 저장 탭 메모리에 안전하게 준비하지 못했습니다. 저장을 다시 확인해 주세요.',
        {stage: 'key-fetch'}
      );
    }
    page.controller.signal.throwIfAborted();
    bytes?.fill(0);
    bytes = null;
    page.keyDiagnostics = {...page.keyDiagnostics, playerKeyWait: 'ready'};
    page.failure = {};
    page.pageRetryAvailable = false;
    $('page-retry').hidden = true;
    $('page-retry-note').hidden = true;
    $('diagnostic-detail').hidden = true;
    $('retry').hidden = true;
    page.status(
      `원본 플레이어 캐시에서 ${previous.segmentIndex}번 구간의 키를 확인해 저장 탭 메모리에 준비했습니다. 저장을 다시 시작하면 이미 받은 구간은 건너뛰고 이 구간부터 이어 받습니다. 키는 같은 HLS 키 선언에만 사용하며 10분 뒤 만료됩니다.`,
      false,
      'ready'
    );
  } catch (error) {
    bytes?.fill(0);
    page.playerKey.clearStagedKey();
    if (page.controller.signal.aborted || error?.name === 'AbortError') {
      page.status('키 캐시 확인을 취소했습니다. 영상 데이터는 받지 않았습니다.', false, 'canceled');
      return;
    }
    Object.assign(error, {
      stage: error.stage || 'key-fetch',
      keyResponseFormat: 'encrypted-envelope',
      segmentIndex: previous.segmentIndex,
      segmentCount: previous.segmentCount,
      bytesReceived: previous.bytesReceived
    });
    showFailure(page, error);
    $('retry').hidden = false;
    page.offerPageRetry(error);
  } finally {
    page.busy = false;
    lockControls(page, false);
    $('cancel').hidden = true;
    $('retry').disabled = false;
  }
}
