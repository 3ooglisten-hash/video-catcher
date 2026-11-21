import '../page-session.mjs';
import '../ui/page-chrome.mjs';
import {createPlayerKeyRequest} from '../player-key-request.mjs';
import {createPageFetch} from '../hls-page-fetch.mjs';
import {createHlsFetch} from '../hls-request.mjs';
import {createSaveUI} from '../save-ui.mjs';
import {progressStatus} from '../progress-ui.mjs';
import {hlsError, canRetryInOriginalPage} from '../hls-errors.mjs';
import {failedSegmentKeyContext} from '../player-key-request.mjs';
import {resolveSaveModes} from '../save-stage.mjs';
import {recentSaveHandle} from '../ui/save-memory.mjs';
import {$} from '../ui/dom.mjs';
import {buildReport, resetFailure, showFailure, showInspection} from './hls-diagnostics.mjs';
import {
  choose,
  inspect,
  checkPlaylistTargets,
  playlistTargets,
  finishSelection
} from './hls-playlist.mjs';
import {startHlsTransfer, recheckFailedPlayerKey, retryDelivery} from './hls-transfer.mjs';
import {saveHlsSubtitles} from './hls-subtitles.mjs';
import {slicePlaylist, sliceLike, parseClock, formatClock} from '../hls-plan.mjs';
import {peekSpool, discardSpool} from '../spool.mjs';
import {storageRoom} from '../save-flow.mjs';
import {loadSettings, saveSettings} from '../settings.mjs';
import {formatBytes} from '../media.mjs';
import {bindCompletionNotice} from '../ui/completion-notice.mjs';
import {bindSaveActions} from '../ui/save-actions.mjs';
import {bindPrivacy, updatePrivacyButton} from './hls-privacy.mjs';
import {loadHlsJob} from './hls-job.mjs';

export class HlsPage {
  constructor(jobId) {
    this.jobId = jobId;
    this.job = undefined;
    this.saveName = undefined;
    this.variants = [];
    this.selected = undefined;
    this.controller = undefined;
    this.loading = undefined;
    this.busy = false;
    this.failure = {};
    this.stage = 'context-setup';
    this.requestMode = 'extension';
    this.firstAttempt = null;
    this.sourceDiagnostics = {};
    this.keyDiagnostics = {};
    this.saveModes = resolveSaveModes();
    // Resolved ahead of the user's click so the 직접 저장 picker can keep the
    // click gesture and still open in the last saved folder.
    this.saveStartIn = recentSaveHandle();
    this.saveMode = this.saveModes.primary === 'tracked' ? 'hls-mp4-tracked'
      : this.saveModes.primary === 'direct' ? 'hls-mp4-to-file'
      : 'hls-mp4-buffer';
    this.trackInfo = {};
    this.playerCryptoKeys = new Map();
    this.inspection = {};
    this.retryTotal = 0;
    this.privacyAccepted = false;
    this.pageRetryAvailable = false;
    this.pendingOrigins = [];
    this.pendingVariantApproval = false;
    this.selectedAudio = null;
    this.selectedVariant = null;
    this.identity = null;
    this.spoolInfo = null;
    this.pendingDelivery = null;
    this.storageRoom = null;
    this.diskConfirmed = false;
    this.settings = {askLocation: true};
    this.settingsReady = loadSettings().then(settings => {
      this.settings = settings;
      if ($('ask-location')) $('ask-location').checked = settings.askLocation !== false;
    });

    this.ui = createSaveUI();
    this.ui.mode(this.saveModes);
    this.progressMessage = progressStatus(message => this.status(message));
    this.pageFetch = createPageFetch(jobId, {
      onSource: value => this.sourceDiagnostics = {...this.sourceDiagnostics, ...value}
    });
    this.playerKey = createPlayerKeyRequest(jobId, {
      onSource: value => this.sourceDiagnostics = {...this.sourceDiagnostics, ...value},
      onWait: value => {
        this.keyDiagnostics = {...this.keyDiagnostics, playerKeyWait: value.state};
        if (value.state === 'waiting') {
          const paused = value.sourcePlayingCount === 0
            ? ' 원본 영상이 정지 상태라면 키가 준비되지 않을 수 있습니다.'
            : '';
          this.status(
            `선택한 원본 플레이어의 메모리 캐시에서 이 구간의 AES 키를 기다립니다. 최대 ${Math.ceil(value.maxWaitMs / 1000)}초 동안 확인합니다. 원본 탭에서 해당 구간을 재생하면 키가 캐시에 들어올 수 있습니다. 확장은 키 주소로 별도 요청을 보내지 않습니다.${paused}`,
            false,
            'preparing'
          );
        }
      }
    });
    this.activeFetch = createHlsFetch({
      pageFetch: this.pageFetch,
      playerKey: this.playerKey,
      onKeyRecovery: value => this.keyDiagnostics = {...this.keyDiagnostics, ...value},
      getMode: () => this.requestMode,
      allowHttp: () => !!this.job?.httpAllowed,
      allowedOrigins: () => this.job?.allowedOrigins || [],
      onPageRequest: () => this.status(
        '사용자가 선택한 원본 페이지 경로로 요청하고 있습니다. 같은 출처의 로그인 쿠키가 사용될 수 있습니다.',
        false,
        'receiving'
      )
    });
  }

  status(message, error = false, state, recovery = '') {
    this.progressMessage.cancel();
    this.ui.show(message, error, state, recovery);
  }

  report() {
    return buildReport(this);
  }

  showInspection(scope) {
    return showInspection(this, scope);
  }

  resetFailure() {
    return resetFailure(this);
  }

  showFailure(error) {
    return showFailure(this, error);
  }

  beginLoad() {
    this.playerKey.clearStagedKey();
    this.playerCryptoKeys.clear();
    this.loading?.abort();
    const own = this.loading = new AbortController();
    this.resetFailure();
    this.selected = undefined;
    this.selectedAudio = null;
    this.transferPlaylist = undefined;
    this.trackInfo = {};
    this.inspection = {};
    this.retryTotal = 0;
    $('inspection-result').hidden = true;
    this.ui.startLabel(this.saveModes.primary === 'buffer' ? '대체 저장' : '저장 시작');
    this.ui.result();
    this.status('재생목록과 저장 형식을 확인하고 있습니다.', false, 'preparing');
    this.saveName?.refresh();
    $('start').disabled = true;
    $('fallback').disabled = true;
    $('original').disabled = true;
    $('summary').textContent = '';
    $('retry').hidden = true;
    $('page-retry').hidden = true;
    $('page-retry-note').hidden = true;
    $('origin-approval').hidden = true;
    $('key-snapshot').hidden = true;
    return own;
  }

  availableSource() {
    return !!this.job?.sourceDocument || Number.isInteger(this.job?.sourceTabId);
  }

  offerPageRetry(error) {
    const encryptedPlayerKey = error?.code === 'HLS_PLAYER_KEY_NOT_READY' &&
      error?.keyResponseFormat === 'encrypted-envelope' &&
      error?.stage === 'key-fetch';
    const cacheCheckAvailable = encryptedPlayerKey && this.availableSource() &&
      !!failedSegmentKeyContext(this.transferPlaylist || this.selected, error?.segmentIndex);

    this.pageRetryAvailable = this.requestMode === 'extension' &&
      this.availableSource() &&
      canRetryInOriginalPage(error);
    $('retry').lastElementChild.textContent = cacheCheckAvailable ? '키 캐시 다시 확인' : '다시 확인';
    $('page-retry').textContent = this.selected
      ? '원본 페이지 경로로 이어서 저장'
      : '원본 페이지 경로로 다시 확인';
    $('page-retry-note').textContent = encryptedPlayerKey
      ? '사용자가 선택하면 HLS 요청을 처음부터 원본 페이지 경로로 다시 시작합니다. 같은 출처 키 요청에는 로그인 쿠키와 페이지 URL 경로·쿼리가 Referer로 포함될 수 있고, 다른 출처에는 출처만 전송됩니다. 이동 요청은 차단합니다. 플레이어 키 요청기를 실행하지 않으며, 키가 메모리에 준비되지 않았다면 다시 실패할 수 있습니다.'
      : '직접 요청이 실패했습니다. 이 경로를 선택하면 브라우저가 같은 출처의 로그인 쿠키를 사용할 수 있습니다. 영상 이동 요청은 목적지를 확인할 수 없어 중단합니다.';
    $('page-retry').hidden = !this.pageRetryAvailable;
    $('page-retry-note').hidden = !this.pageRetryAvailable;
  }

  choose() {
    return choose(this);
  }

  inspect(usePage = false) {
    return inspect(this, usePage);
  }

  start(saveOverride = '', original = false) {
    return startHlsTransfer(this, saveOverride, original);
  }

  recheckFailedPlayerKey() {
    return recheckFailedPlayerKey(this);
  }

  updatePrivacyButton() {
    return updatePrivacyButton(this);
  }

  durationLabel(seconds) {
    const value = Math.max(0, Math.round(seconds || 0));
    const h = Math.floor(value / 3600), m = Math.floor(value % 3600 / 60), s = value % 60;
    return h ? `${h}시간 ${m}분 ${s}초` : `${m}분 ${s}초`;
  }

  // The playlists to save: the selection cut to the requested range.
  effectiveSelection() {
    const start = parseClock($('range-start')?.value), end = parseClock($('range-end')?.value);
    if (Number.isNaN(start) || Number.isNaN(end)) throw hlsError('HLS_RANGE_INVALID', '저장 범위는 0:30, 1:02:03처럼 분:초 또는 시:분:초로 입력해 주세요.');
    const video = slicePlaylist(this.selected, start, end);
    return {video, audio: sliceLike(this.selectedAudio, video)};
  }

  rangeSuffix() {
    try {
      const {video} = this.effectiveSelection();
      return video?.sliced ? ` (${formatClock(video.rangeStart).replace(/:/g, '-')}~${formatClock(video.rangeEnd).replace(/:/g, '-')})` : '';
    } catch { return ''; }
  }

  titleForSave() {
    return this.saveName.title();
  }

  updateRangeNote() {
    const note = $('range-note');
    if (!note || !this.selected) return;
    try {
      const {video} = this.effectiveSelection();
      note.classList.remove('error');
      note.textContent = video.sliced
        ? `${formatClock(video.rangeStart)} ~ ${formatClock(video.rangeEnd)} · ${video.segments.length}개 구간을 저장합니다. 구간 경계에 맞춰 앞뒤가 조금 넓어질 수 있습니다.`
        : `전체 ${formatClock(this.selected.duration)}을 저장합니다. 시작·끝을 입력하면 그 부분만 저장합니다.`;
      $('range-badge').hidden = !video.sliced;
    } catch (error) {
      note.classList.add('error');
      note.textContent = error.safeMessage || error.message;
    }
    this.diskConfirmed = false;
    this.saveName?.refresh();
  }

  // Approximate output size from the variant's declared bandwidth.
  estimateBytes() {
    try {
      const {video} = this.effectiveSelection();
      const bandwidth = this.selectedVariant?.bandwidth || 0;
      return bandwidth && video ? Math.round(bandwidth * video.duration / 8) : 0;
    } catch { return 0; }
  }

  renderTrackOptions(variant) {
    const audioField = $('audio-field'), audioSelect = $('audio-track');
    const options = variant?.audioOptions || [];
    if (audioField && audioSelect) {
      const previous = audioSelect.value;
      const signature = options.map(option => option.url).join('\n');
      if (audioSelect.dataset.signature !== signature) {
        audioSelect.dataset.signature = signature;
        audioSelect.replaceChildren(...options.map((option, index) => Object.assign(document.createElement('option'), {value: index, textContent: [option.name, option.language].filter(Boolean).join(' · ') || `음성 ${index + 1}`})));
        const fallback = Math.max(0, options.findIndex(option => option.default));
        audioSelect.value = String(options[Number(previous)] && previous !== '' ? previous : fallback);
      }
      audioField.hidden = !variant?.separateAudio;
      audioSelect.disabled = options.length < 2;
    }
    const subtitles = (variant?.subtitleOptions || []).filter(option => option.url);
    const field = $('subtitle-field'), select = $('subtitle-track');
    if (field && select) {
      select.replaceChildren(...subtitles.map((option, index) => Object.assign(document.createElement('option'), {value: index, textContent: [option.name, option.language].filter(Boolean).join(' · ') || `자막 ${index + 1}`})));
      const preferred = subtitles.findIndex(option => /^ko/i.test(option.language));
      select.value = String(preferred >= 0 ? preferred : Math.max(0, subtitles.findIndex(option => option.default)));
      field.hidden = !subtitles.length;
      $('subtitle-status').textContent = '';
    }
    this.subtitleOptions = subtitles;
  }

  async refreshSpool() {
    this.storageRoom = await storageRoom();
    this.spoolInfo = this.identity ? await peekSpool(this.identity) : null;
    this.updateSpoolNote();
  }

  updateSpoolNote() {
    const note = $('spool-note'), discard = $('discard-spool');
    if (!note || !discard) return;
    const info = this.spoolInfo;
    const show = !!info?.count && !this.pendingDelivery;
    note.hidden = !show;
    discard.hidden = !show || this.busy;
    if (show) note.textContent = `이전에 받은 ${info.count.toLocaleString()}개 구간(${formatBytes(info.bytes)})을 이 브라우저에 보관하고 있습니다. 저장을 시작하면 이어서 받습니다.`;
  }

  keepPendingDelivery(pending) {
    this.pendingDelivery = pending;
    $('resave').hidden = false;
    $('resave').focus();
    this.updateSpoolNote();
  }

  // Resolves once the spool lock is released, so a new transfer can reopen it
  // without hitting SPOOL_BUSY.
  async clearPendingDelivery() {
    const pending = this.pendingDelivery;
    if (!pending) return;
    this.pendingDelivery = null;
    $('resave').hidden = true;
    void pending.staged?.remove();
    await pending.spool?.close().catch(() => {});
  }

  bind() {
    $('start').addEventListener('click', () => this.start());
    $('fallback').addEventListener('click', () => this.start(this.saveModes.secondary || 'buffer'));
    $('original').addEventListener('click', () => this.start('', true));
    $('cancel').addEventListener('click', () => this.controller?.abort());
    $('quality').addEventListener('change', () => this.choose());
    $('audio-track')?.addEventListener('change', () => this.choose());
    $('resave')?.addEventListener('click', () => retryDelivery(this));
    $('subtitle-save')?.addEventListener('click', () => saveHlsSubtitles(this));
    this.saveSubtitles = () => saveHlsSubtitles(this);
    for (const id of ['range-start', 'range-end']) $(id)?.addEventListener('input', () => this.updateRangeNote());
    $('ask-location')?.addEventListener('change', async () => {
      this.settings = await saveSettings({askLocation: $('ask-location').checked});
    });
    $('discard-spool')?.addEventListener('click', async () => {
      if (this.busy || !this.identity) return;
      $('discard-spool').disabled = true;
      const removed = await discardSpool(this.identity);
      $('discard-spool').disabled = false;
      if (removed) this.spoolInfo = null;
      this.updateSpoolNote();
      this.status(removed ? '보관한 구간을 지웠습니다. 다음 저장은 처음부터 받습니다.' : '다른 탭이 이 영상을 받고 있어 지우지 못했습니다.', !removed, removed ? 'ready' : 'error');
    });
    bindCompletionNotice();
    bindSaveActions(this);
    $('retry').addEventListener('click', () => {
      if (this.failure.errorCode === 'HLS_PLAYER_KEY_NOT_READY' &&
          this.failure.stage === 'key-fetch' &&
          this.failure.keyResponseFormat === 'encrypted-envelope' &&
          this.selected) {
        void this.recheckFailedPlayerKey();
      } else {
        void this.inspect();
      }
    });
    $('page-retry').addEventListener('click', async () => {
      if (!this.pageRetryAvailable) return;
      this.firstAttempt = {
        errorCode: this.failure.errorCode || 'NETWORK_FAILED',
        httpStatus: this.failure.httpStatus || null,
        stage: this.failure.stage || 'playlist-fetch',
        requestMode: 'extension'
      };
      this.requestMode = 'original-page';
      this.pageRetryAvailable = false;
      if (this.selected) await this.start();
      else await this.inspect(true);
    });
    $('approve-origins').addEventListener('click', async () => {
      if (!this.pendingOrigins.length) return;
      $('approve-origins').disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({
          type: 'APPROVE_TARGET_ORIGINS',
          jobId: this.jobId,
          origins: this.pendingOrigins
        });
        if (!result?.ok) throw hlsError(result?.code || 'REQUEST_ORIGIN_NOT_APPROVED', '영상 서버를 허용하지 못했습니다.');
        this.job.allowedOrigins = result.allowedOrigins;
        const resumeVariant = this.pendingVariantApproval;
        this.pendingOrigins = [];
        this.pendingVariantApproval = false;
        $('origin-approval').hidden = true;
        if (resumeVariant) await this.choose();
        else if (this.selected && checkPlaylistTargets(this, playlistTargets(this.selected))) {
          finishSelection(this, this.selected);
        }
      } catch (error) {
        this.showFailure(error);
        this.offerPageRetry(error);
      } finally {
        $('approve-origins').disabled = false;
      }
    });
    $('diagnostic').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.report());
        $('copy-status').textContent = '오류 원인과 실패 단계를 복사했습니다. 주소·토큰·페이지 제목은 포함하지 않습니다.';
      } catch {
        $('diagnostic-detail').hidden = false;
        $('diagnostic-detail').open = true;
        $('diagnostic-text').textContent = this.report();
        $('copy-status').textContent = '아래 진단 내용을 선택해 복사해 주세요.';
        $('diagnostic-text').focus();
      }
    });
    bindPrivacy(this);

    window.addEventListener('pagehide', () => {
      void this.activeSpool?.close();
      void this.pendingDelivery?.spool?.close();
      this.playerKey.clearStagedKey();
      this.playerCryptoKeys.clear();
      this.controller?.abort();
      this.loading?.abort();
    });
    window.addEventListener('beforeunload', event => {
      if (this.busy || this.pendingDelivery) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
  }

  async init() {
    try {
      await loadHlsJob(this);
    } catch (error) {
      this.showFailure(error);
    }
  }
}

export function startHlsPage(jobId) {
  const page = new HlsPage(jobId);
  page.bind();
  page.init();
  return page;
}
