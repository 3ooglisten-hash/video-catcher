// [자막 저장]: download the selected WebVTT rendition and save it as .srt next
// to the video (same naming, same download folder rules).
import {loadPlaylist, request} from '../hls-core.mjs';
import {hlsError, normalizeHlsError} from '../hls-errors.mjs';
import {mergeVttSegments, cuesToSrt} from '../subtitles.mjs';
import {deliverDownload, canceledDownload} from '../save-flow.mjs';
import {fileName} from '../media.mjs';
import {$} from '../ui/dom.mjs';
import {checkPlaylistTargets, playlistTargets} from './hls-playlist.mjs';

export async function saveHlsSubtitles(page) {
  const option = page.subtitleOptions?.[Number($('subtitle-track').value) || 0];
  const status = $('subtitle-status');
  if (!option || page.subtitleBusy || !page.privacyAccepted) return;
  page.subtitleBusy = true;
  $('subtitle-save').disabled = true;
  status.classList.remove('error');
  status.textContent = '자막을 받고 있습니다.';
  const controller = new AbortController();
  try {
    if (!checkPlaylistTargets(page, [{url: option.url, purpose: 'playlist'}])) throw hlsError('REQUEST_ORIGIN_NOT_APPROVED', '자막 서버를 먼저 허용해 주세요.');
    const playlist = await loadPlaylist(option.url, controller.signal, page.activeFetch);
    if (playlist.type !== 'media') throw hlsError('HLS_SUBTITLE_INVALID', '자막 재생목록 형식이 올바르지 않습니다.');
    if (playlist.segments.length > 5000) throw hlsError('HLS_SEGMENT_LIMIT', '자막 구간이 너무 많습니다.');
    if (!checkPlaylistTargets(page, playlistTargets(playlist))) throw hlsError('REQUEST_ORIGIN_NOT_APPROVED', '자막 서버를 먼저 허용해 주세요.');
    const texts = [];
    const decoder = new TextDecoder();
    for (let index = 0; index < playlist.segments.length; index++) {
      const segment = playlist.segments[index];
      if (segment.encryption) throw hlsError('HLS_SUBTITLE_ENCRYPTED', '암호화된 자막은 저장할 수 없습니다.');
      const result = await request(segment.url, segment.range, 4 * 1024 * 1024, controller.signal, page.activeFetch, 'segment');
      texts.push(decoder.decode(result.bytes));
      status.textContent = `자막을 받고 있습니다 · ${index + 1} / ${playlist.segments.length}`;
    }
    let range = {rangeStart: 0};
    try { range = page.effectiveSelection().video; } catch {}
    const cues = mergeVttSegments(texts, {offset: -(range.rangeStart || 0)})
      .filter(cue => !range.sliced || cue.start < range.rangeEnd - range.rangeStart);
    if (!cues.length) throw hlsError('HLS_SUBTITLE_EMPTY', '저장할 자막 문장이 없습니다.');
    const stem = page.saveName.get().replace(/\.[^.]+$/, '');
    const language = String(option.language || option.name || 'sub').replace(/[^A-Za-z0-9가-힣-]/g, '').slice(0, 20) || 'sub';
    const name = fileName(`${stem}.${language}`, page.job.url, '', 'srt');
    const blob = new Blob(['﻿' + cuesToSrt(cues)], {type: 'application/x-subrip'});
    const saved = await deliverDownload(blob, name, {ask: page.settings?.askLocation !== false, signal: controller.signal});
    status.textContent = `자막 ${cues.length.toLocaleString()}개 문장을 저장했습니다 · ${saved.name || name}`;
  } catch (error) {
    const normalized = normalizeHlsError(error);
    status.classList.toggle('error', !canceledDownload(error));
    status.textContent = canceledDownload(error) ? '자막 저장을 취소했습니다.' : `${normalized.safeMessage} (${normalized.code})`;
  } finally {
    page.subtitleBusy = false;
    $('subtitle-save').disabled = false;
  }
}
