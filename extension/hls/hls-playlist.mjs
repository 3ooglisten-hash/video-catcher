import {loadPlaylist} from '../hls-core.mjs';
import {hlsError} from '../hls-errors.mjs';
import {assertRequestTarget} from '../network-security.mjs';
import {$, make} from '../ui/dom.mjs';
import {playlistIdentity} from '../hls-plan.mjs';
import {reportQueue} from '../save-flow.mjs';

function readPlaylist(page, url, signal) {
  return loadPlaylist(url, signal, page.activeFetch);
}

function renditionLabel(rendition, index) {
  return [rendition.name, rendition.language].filter(Boolean).join(' · ') || `음성 ${index + 1}`;
}

export function playlistTargets(playlist) {
  const targets = [];
  if (!playlist) return targets;
  for (const segment of playlist?.segments || []) {
    targets.push({url: segment.url});
    if (segment.init?.url) targets.push({url: segment.init.url});
    // parseEncryption() exposes the resolved key address as `url`.
    if (segment.encryption?.url) targets.push({url: segment.encryption.url, purpose: 'key'});
    if (segment.init?.encryption?.url) targets.push({url: segment.init.encryption.url, purpose: 'key'});
  }
  return targets;
}

export function showOriginApproval(page, origins, variantPending = false) {
  page.pendingOrigins = [...new Set(origins)].slice(0, 32);
  page.pendingVariantApproval = variantPending;
  $('origin-list').replaceChildren(...page.pendingOrigins.map(origin => make('li', '', new URL(origin).host)));
  $('origin-approval').hidden = false;
  void reportQueue(page, 'attention', {code: 'REQUEST_ORIGIN_NOT_APPROVED'});
  $('start').disabled = true;
  $('fallback').disabled = true;
  $('original').disabled = true;
  $('quality').disabled = true;
  page.status('새 영상 서버의 사용을 확인해 주세요.', false, 'reconnect');
}

export function checkPlaylistTargets(page, targets, variantPending = false) {
  const unknown = [];
  const rootOrigin = new URL(page.job.url).origin;

  for (const {url, purpose = 'media'} of targets) {
    const safe = assertRequestTarget(url, {
      allowHttp: !!page.job.httpAllowed,
      allowedOrigins: [new URL(url).origin],
      purpose
    });
    const parsed = new URL(safe);
    if (parsed.protocol === 'http:' && parsed.origin !== rootOrigin) {
      throw Object.assign(new Error('HTTP 하위 서버는 이 작업에서 허용하지 않습니다.'), {code: 'HTTP_NOT_ALLOWED'});
    }
    if (!page.job.allowedOrigins?.includes(parsed.origin)) {
      if (parsed.protocol !== 'https:') {
        throw Object.assign(new Error('새 서버는 HTTPS 연결만 허용할 수 있습니다.'), {code: 'HTTP_NOT_ALLOWED'});
      }
      unknown.push(parsed.origin);
    }
  }

  if (unknown.length) {
    showOriginApproval(page, unknown, variantPending);
    return false;
  }
  $('origin-approval').hidden = true;
  return true;
}

async function mediaPlaylist(page, url, signal, depth = 0) {
  if (depth > 4) throw hlsError('HLS_NESTING_LIMIT', '재생목록이 너무 깊게 연결되어 있습니다.');
  if (!checkPlaylistTargets(page, [{url, purpose: 'playlist'}], true)) return null;
  page.playlistCache ||= new Map();
  if (page.playlistCache.has(url)) return page.playlistCache.get(url);
  const playlist = await readPlaylist(page, url, signal);
  if (playlist.type === 'media') {
    playlist.url = url;
    page.playlistCache.set(url, playlist);
    return playlist;
  }
  const variant = playlist.variants.find(item => !item.separateAudio) || playlist.variants[0];
  if (!variant) throw hlsError('HLS_SEGMENTS_EMPTY', '저장할 화질을 찾지 못했습니다.');
  return mediaPlaylist(page, variant.url, signal, depth + 1);
}

export function finishSelection(page, playlist) {
  page.selected = playlist;
  page.diskConfirmed = false;
  page.identity = playlistIdentity(playlist, page.selectedAudio || null);
  page.saveName.refresh();
  const audio = page.selectedAudio;
  $('summary').textContent = `${page.durationLabel(playlist.duration)} · ${playlist.segments.length}개 구간 · ${audio ? '별도 음성 합침' : '오디오 미확인'}${playlist.encrypted ? ' · AES-128' : ''}${playlist.archive ? ' · 구간 전환 ' + playlist.discontinuityCount + '개' : ''}`;
  $('format-note').textContent = audio
    ? '기본 저장은 영상 재생목록과 선택한 별도 음성 재생목록을 재인코딩 없이 MP4 한 파일에 담습니다. 중간에 코덱·해상도·음성 구성이 바뀌면 중단합니다. 개별 구간 한도는 64 MiB입니다.'
    : '기본 저장은 영상·음성 패킷을 재인코딩 없이 MP4 한 파일에 담습니다. 선택한 재생목록에 포함된 트랙만 저장합니다. 중간에 코덱·해상도·음성 구성이 바뀌면 중단합니다. MP4 저장의 개별 구간 한도는 64 MiB입니다.';
  if (playlist.encrypted) {
    $('format-note').textContent += ' AES-128 구간은 복호화하여 저장하며 키는 파일에 포함하지 않습니다. 전용 키 응답을 사용하는 영상은 원본 페이지에서 영상 화면이 나온 뒤 저장해 주세요. 개별 암호화 구간은 최대 64 MiB입니다.';
  }
  page.ui.result('mp4', {remux: true});
  const bufferPrimary = page.saveModes?.primary === 'buffer' || typeof window.showSaveFilePicker !== 'function';
  page.ui.startLabel('MP4' + (bufferPrimary ? ' 대체 저장' : ' 저장'));
  $('original-label').textContent = (playlist.archive ? '원본 HLS ZIP' : `원본 ${playlist.extension.toUpperCase()}`) +
    (bufferPrimary ? ' 대체 저장 · 최대 512 MiB' : ' 저장');
  $('original-note').textContent = audio
    ? '영상과 음성이 분리된 HLS는 MP4 저장만 지원합니다. 원본 형식 저장은 음성이 빠지므로 제공하지 않습니다.'
    : playlist.archive
      ? 'MP4로 묶을 수 없는 영상은 재생목록과 구간을 ZIP으로 보관할 수 있습니다. 모두 압축 해제한 뒤 playlist.m3u8을 여세요. 플레이어에 따라 구간마다 끊길 수 있습니다.'
      : 'MP4로 묶지 않고 원본 구간 형식 그대로 저장합니다. 별도 변환 과정이 없는 보조 저장 방식입니다.';
  $('quality').disabled = page.variants.length < 2;
  $('start').disabled = false;
  $('fallback').disabled = false;
  $('original').disabled = !!audio;
  page.updateRangeNote?.();
  page.status('제목과 화질을 확인한 뒤 MP4로 저장하세요. 코덱은 저장을 시작하면 확인합니다.', false, 'ready');
  void page.refreshSpool?.();
  if (page.job?.queued && !page.autoStarted) {
    page.autoStarted = true;
    void reportQueue(page, 'running');
    void page.start();
  }
}

export async function choose(page) {
  const own = page.beginLoad();
  page.stage = 'playlist-fetch';
  page.status('선택한 화질을 확인하고 있습니다.');

  try {
    const variant = page.variants[Number($('quality').value)];
    if (!variant) throw hlsError('HLS_NOT_READY', '먼저 화질을 선택해 주세요.');
    page.selectedVariant = variant;
    page.renderTrackOptions?.(variant);
    if (!checkPlaylistTargets(page, [{url: variant.url, purpose: 'playlist'}], true)) return;
    const playlist = variant.playlist || await mediaPlaylist(page, variant.url, own.signal);
    if (!playlist) return;
    if (own.signal.aborted) return;
    let audio = null;
    if (variant.separateAudio) {
      const rendition = variant.audioOptions[Number($('audio-track').value) || 0] || variant.audioOptions[0];
      audio = await mediaPlaylist(page, rendition.url, own.signal);
      if (!audio) return;
      if (own.signal.aborted) return;
    }
    page.selected = playlist;
    page.selectedAudio = audio;
    if (!checkPlaylistTargets(page, [...playlistTargets(playlist), ...playlistTargets(audio)])) return;
    finishSelection(page, playlist);
  } catch (error) {
    if (own.signal.aborted) return;
    page.showFailure(error);
    $('retry').hidden = false;
    page.offerPageRetry(error);
    if (!page.selected) {
      $('quality').replaceChildren(Object.assign(document.createElement('option'), {textContent: '화질 확인 실패 · 아래 [다시 확인]'}));
      $('quality').disabled = true;
    }
    void reportQueue(page, 'failed', {code: error?.code || 'UNKNOWN'});
  }
}

export async function inspect(page, usePage = false) {
  if (!page.privacyAccepted) return;
  const previous = page.variants[Number($('quality').value)];
  const own = page.beginLoad();
  page.stage = 'context-setup';
  page.requestMode = usePage ? 'original-page' : 'extension';
  if (!usePage) page.firstAttempt = null;
  page.sourceDiagnostics = {};
  page.keyDiagnostics = {};
  $('page-retry').hidden = true;
  $('page-retry-note').hidden = true;
  $('quality').disabled = true;
  page.status('원본 페이지의 재생 요청 정보를 확인하고 있습니다.');

  try {
    const setup = await chrome.runtime.sendMessage({type: 'SETUP_JOB', jobId: page.jobId});
    if (own.signal.aborted) return;
    if (!setup?.ok) {
      throw hlsError('JOB_SETUP_FAILED', '저장 요청을 준비하지 못했습니다. 원본 영상 페이지에서 저장 화면을 다시 열어 주세요.');
    }
    page.job = setup.job || page.job;
    page.stage = 'playlist-fetch';
    page.status(page.requestMode === 'original-page' ? '원본 페이지에서 재생목록을 읽고 있습니다.' : '재생목록을 확인하고 있습니다.');
    page.playlistCache = new Map();
    const playlist = await readPlaylist(page, page.job.url, own.signal);
    if (own.signal.aborted) return;
    if (playlist.type === 'media') playlist.url = page.job.url;

    page.variants = playlist.type === 'master'
      ? playlist.variants
      : [{url: page.job.url, resolution: '원본 화질', playlist}];
    $('quality').replaceChildren(...page.variants.map((variant, index) => {
      const option = document.createElement('option');
      option.value = index;
      option.textContent = [
        variant.resolution || '해상도 미표시',
        variant.bandwidth ? `${(variant.bandwidth / 1000000).toFixed(1)} Mbps` : '',
        variant.separateAudio ? '별도 음성 합침' : ''
      ].filter(Boolean).join(' · ');
      return option;
    }));

    const first = 0;
    const preserved = previous
      ? page.variants.findIndex(variant => (
        variant.url === previous.url ||
        (variant.resolution === previous.resolution && variant.bandwidth === previous.bandwidth)
      ))
      : -1;
    $('quality').value = String(preserved >= 0 ? preserved : first);
    $('quality').disabled = page.variants.length < 2;
    await choose(page);
  } catch (error) {
    if (own.signal.aborted) return;
    page.showFailure(error);
    $('retry').hidden = false;
    page.offerPageRetry(error);
    if (!page.selected) {
      $('quality').replaceChildren(Object.assign(document.createElement('option'), {textContent: '화질 확인 실패 · 아래 [다시 확인]'}));
      $('quality').disabled = true;
    }
    void reportQueue(page, 'failed', {code: error?.code || 'UNKNOWN'});
  }
}
