import '../page-session.mjs';
import '../ui/page-chrome.mjs';
import {progressStatus} from '../progress-ui.mjs';
import {createSaveUI} from '../save-ui.mjs';
import {explainTransfer} from '../file-core.mjs';
import {resolveSaveModes} from '../save-stage.mjs';
import {recentSaveHandle} from '../ui/save-memory.mjs';
import {$} from '../ui/dom.mjs';
import {loadFileJob} from './file-job.mjs';
import {refreshSources, selectSource} from './file-sources.mjs';
import {startFileTransfer, retryFileDelivery} from './file-transfer.mjs';
import {peekSpool, discardSpool} from '../spool.mjs';
import {fileIdentity} from '../file-spool.mjs';
import {storageRoom} from '../save-flow.mjs';
import {loadSettings, saveSettings} from '../settings.mjs';
import {formatBytes} from '../media.mjs';
import {bindCompletionNotice} from '../ui/completion-notice.mjs';
import {bindSaveActions} from '../ui/save-actions.mjs';
import {copyFileDiagnostic} from './file-diagnostics.mjs';
import {bindPrivacy, updatePrivacyButton} from './file-privacy.mjs';

export class FilePage {
  constructor(jobId) {
    this.jobId = jobId;
    this.job = undefined;
    this.saveName = undefined;
    this.busy = false;
    this.controller = undefined;
    this.errorCode = '';
    this.saveMode = '';
    this.ready = false;
    this.requestMode = 'extension';
    this.firstAttempt = null;
    this.failure = {};
    this.sourceDiagnostics = {};
    this.sourceBusy = false;
    this.privacyAccepted = false;
    this.pageRetryAvailable = false;
    this.spoolInfo = null;
    this.pendingDelivery = null;
    this.storageRoom = null;
    this.diskConfirmed = false;
    this.settings = {askLocation: true};
    this.settingsReady = loadSettings().then(settings => {
      this.settings = settings;
      if ($('ask-location')) $('ask-location').checked = settings.askLocation !== false;
    });

    this.saveModes = resolveSaveModes();
    this.saveMode = this.saveModes.primary === 'tracked' ? 'stream-tracked'
      : this.saveModes.primary === 'direct' ? 'stream-to-file'
      : 'buffer';
    // Resolved ahead of the user's click so the 직접 저장 picker can keep the
    // click gesture and still open in the last saved folder.
    this.saveStartIn = recentSaveHandle();

    this.ui = createSaveUI();
    this.ui.mode(this.saveModes);
    this.progressMessage = progressStatus(message => this.status(message));
  }

  status(text, error = false, state) {
    this.progressMessage.cancel();
    this.ui.show(text, error, state);
  }

  buttons() {
    for (const id of ['start', 'fallback', 'find-source']) {
      $(id).disabled = this.busy || this.sourceBusy || !this.ready || !this.privacyAccepted;
    }
    for (const button of $('source-candidates').querySelectorAll('button')) {
      button.disabled = this.busy || this.sourceBusy;
    }
    for (const id of ['resave', 'discard-spool', 'ask-location']) if ($(id)) $(id).disabled = this.busy;
    const cancelFocused = document.activeElement === $('cancel');
    $('cancel').hidden = !this.busy;
    this.saveName?.setBusy(this.busy || this.sourceBusy);
    if (cancelFocused && !this.busy && this.ready) $('start').focus();
  }

  refreshSources() {
    return refreshSources(this);
  }

  selectSource(candidateId) {
    return selectSource(this, candidateId);
  }

  start(saveOverride = '', usePage = false) {
    return startFileTransfer(this, saveOverride, usePage);
  }

  updatePrivacyButton() {
    return updatePrivacyButton(this);
  }

  async refreshSpool() {
    this.storageRoom = await storageRoom();
    this.spoolInfo = this.job ? await peekSpool(fileIdentity(this.job.url)) : null;
    this.updateSpoolNote();
  }

  updateSpoolNote() {
    const note = $('spool-note'), discard = $('discard-spool');
    if (!note || !discard) return;
    const info = this.spoolInfo;
    const show = !!info?.bytes && !this.pendingDelivery;
    note.hidden = !show;
    discard.hidden = !show || this.busy;
    if (show) note.textContent = `이전에 받은 ${formatBytes(info.bytes)}${info.meta?.total ? ` / ${formatBytes(info.meta.total)}` : ''}를 이 브라우저에 보관하고 있습니다. 저장을 시작하면 이어서 받습니다(서버가 지원하는 경우).`;
  }

  // REQUEST_REDIRECT_BLOCKED: the worker saw where the server wanted to send
  // our own request. Same server -> continue (tracked saves restart on their
  // own); another server -> show its host and wait for the person.
  async offerRedirect(saveOverride = '') {
    let target;
    try { target = await chrome.runtime.sendMessage({type: 'REDIRECT_TARGET', jobId: this.jobId}); } catch { return; }
    if (!target?.ok) return;
    if (target.approved && this.saveMode !== 'stream-to-file') {
      await this.followRedirect(false, saveOverride);
      return;
    }
    $('redirect-host').textContent = target.host;
    $('redirect-approval').hidden = false;
    this.pendingRedirect = {saveOverride, approved: !target.sameOrigin};
    $('redirect-follow').focus();
  }

  async followRedirect(approved, saveOverride = '') {
    const reply = await chrome.runtime.sendMessage({type: 'FOLLOW_REDIRECT', jobId: this.jobId, approved}).catch(() => null);
    $('redirect-approval').hidden = true;
    this.pendingRedirect = null;
    if (!reply?.ok) {
      this.status(reply?.code === 'REDIRECT_LIMIT' ? '이동 요청이 너무 많아 중단했습니다. (REDIRECT_LIMIT)' : '이동할 주소를 확인하지 못했습니다. 원본 페이지에서 영상을 새로고침한 뒤 다시 선택해 주세요.', true, 'error');
      return;
    }
    this.job = reply.job;
    $('host').textContent = new URL(this.job.url).hostname;
    this.spoolInfo = null;
    this.status('이동한 주소에서 다시 받습니다.', false, 'receiving');
    await this.start(saveOverride);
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
    await pending.spool?.close().catch(() => {});
  }

  bind() {
    $('start').addEventListener('click', () => this.start());
    $('fallback').addEventListener('click', () => this.start(this.saveModes.secondary || 'buffer'));
    $('page-retry').addEventListener('click', () => this.start('', true));
    $('cancel').addEventListener('click', () => this.controller?.abort());
    $('find-source').addEventListener('click', () => this.refreshSources());
    $('diagnostic').addEventListener('click', () => copyFileDiagnostic(this));
    $('resave')?.addEventListener('click', () => retryFileDelivery(this));
    $('redirect-follow')?.addEventListener('click', () => this.followRedirect(true, this.pendingRedirect?.saveOverride || ''));
    $('ask-location')?.addEventListener('change', async () => {
      this.settings = await saveSettings({askLocation: $('ask-location').checked});
    });
    $('discard-spool')?.addEventListener('click', async () => {
      if (this.busy || !this.job) return;
      const removed = await discardSpool(fileIdentity(this.job.url));
      if (removed) this.spoolInfo = null;
      this.updateSpoolNote();
      this.status(removed ? '보관한 부분을 지웠습니다. 다음 저장은 처음부터 받습니다.' : '다른 탭이 이 파일을 받고 있어 지우지 못했습니다.', !removed, removed ? 'ready' : 'error');
    });
    bindCompletionNotice();
    bindSaveActions(this);
    bindPrivacy(this);

    window.addEventListener('pagehide', () => {
      this.controller?.abort();
      void this.activeSpool?.close();
      void this.pendingDelivery?.spool?.close();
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
      await loadFileJob(this);
    } catch (error) {
      this.errorCode = error.code || error.name;
      this.status(explainTransfer(error), true);
    }
  }
}

export function startFilePage(jobId) {
  const page = new FilePage(jobId);
  page.bind();
  page.init();
  return page;
}
