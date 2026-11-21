import '../page-session.mjs';
import '../ui/page-chrome.mjs';
import {createMediaCard} from '../ui/media-card.mjs';
import {$, setHidden} from '../ui/dom.mjs';
import {MediaList} from './media-list.mjs';
import {emptyView, fingerprintOf, pageFlags, sortMedia} from './model.mjs';
import {buildDetectionReport} from './detection-report.mjs';
import {QueuePanel} from './queue.mjs';
import {MsePanel} from './mse-panel.mjs';

export class PopupController {
  constructor() {
    this.tab = undefined;
    this.fingerprint = '';
    this.refreshing = false;
    this.scanError = '';
    this.list = new MediaList($('list'), (item, index) => this.createCard(item, index));
    this.queue = new QueuePanel(this);
    this.mse = new MsePanel(this);
  }

  createCard(item, index) {
    return createMediaCard(item, index, {
      onSave: media => this.send(media.kind === 'hls' ? 'OPEN_HLS' : 'DOWNLOAD', media.id),
      onQueue: item.kind === 'dash' ? undefined : media => this.queue.add(media),
      onQuick: item.kind === 'dash' ? undefined : media => this.queue.add(media),
      onError: error => this.setStatus(error.message, true)
    });
  }

  // Only the recommended card is shown at first; the rest sit behind a toggle.
  collapseOthers(count) {
    const toggle = $('more-toggle');
    const others = count - 1;
    toggle.hidden = others < 1;
    toggle.lastElementChild.textContent = this.expanded ? `다른 항목 ${others}개 접기` : `다른 형식·주소 ${others}개 더 보기`;
    toggle.setAttribute('aria-expanded', String(!!this.expanded));
    [...$('list').children].forEach((card, index) => { card.hidden = index > 0 && !this.expanded; });
  }

  setStatus(text, error = false) {
    const status = $('status');
    status.textContent = text;
    status.classList.toggle('error', error);
  }

  async send(type, id) {
    const reply = await chrome.runtime.sendMessage({type, tabId: this.tab.id, id});
    if (!reply?.ok) throw new Error(reply?.error || '확장프로그램을 다시 열어 주세요.');
    return reply;
  }

  async update() {
    void this.queue.update().catch(() => {});
    if (!this.tab?.id || this.refreshing) return;
    const state = await this.send('LIST');
    // Recordings exist only for blob: players; skip the frame sweep otherwise.
    void this.mse.update(pageFlags(this.tab, state).blob).catch(() => {});
    const next = fingerprintOf(state, this.scanError);
    if (next === this.fingerprint) return;
    this.fingerprint = next;

    const items = sortMedia(state.items);
    this.list.render(items);
    this.collapseOthers(items.length);
    setHidden($('empty'), items.length > 0);

    const flags = pageFlags(this.tab, state);
    setHidden($('notice'), !flags.encrypted || !items.length);
    $('notice').textContent = flags.encrypted
      ? '보호된 영상 신호도 감지되었습니다. DRM 영상은 저장할 수 없습니다.'
      : '';

    if (items.length) {
      this.setStatus(`영상 ${items.length}개를 찾았습니다.`);
      return;
    }

    const empty = emptyView({
      protectedPage: flags.protectedPage,
      scanError: this.scanError,
      encrypted: flags.encrypted,
      blob: flags.blob,
      segments: flags.segments
    });
    $('empty-title').textContent = empty.title;
    $('empty-description').textContent = empty.description;
    $('empty').dataset.state = empty.code;
    setHidden($('empty-note'), empty.noteHidden);
    this.setStatus(empty.status, empty.statusError);
  }

  async refresh() {
    if (!this.tab || this.refreshing) return;
    this.refreshing = true;
    $('refresh').disabled = true;
    this.setStatus('영상을 다시 찾고 있습니다.');
    try {
      await this.send('SCAN');
      this.scanError = '';
    } catch {
      this.scanError = 'SCAN_UNAVAILABLE';
    } finally {
      this.refreshing = false;
      $('refresh').disabled = false;
      this.fingerprint = '';
      await this.update();
    }
  }

  async copyDiagnostic() {
    try {
      const state = await this.send('LIST');
      const report = buildDetectionReport(this.tab, state, this.scanError);
      $('diagnostic-text').textContent = report;
      await navigator.clipboard.writeText(report);
      $('diagnostic-status').textContent = '감지 진단을 복사했습니다. 주소·토큰·페이지 제목은 포함하지 않습니다.';
    } catch {
      $('diagnostic-detail').hidden = false;
      $('diagnostic-detail').open = true;
      $('diagnostic-status').textContent = '아래 진단 내용을 선택해 복사해 주세요.';
      $('diagnostic-text').focus();
    }
  }

  bind() {
    $('refresh').addEventListener('click', () => this.refresh().catch(error => this.setStatus(error.message, true)));
    $('help').addEventListener('click', () => chrome.tabs.create({url: chrome.runtime.getURL('help.html')}));
    $('detection-diagnostic').addEventListener('click', () => this.copyDiagnostic());
    $('more-toggle').addEventListener('click', () => {
      this.expanded = !this.expanded;
      this.collapseOthers($('list').children.length);
    });
    $('recent-page')?.addEventListener('click', () => chrome.tabs.create({url: chrome.runtime.getURL('recent.html')}));
    this.queue.bind();
  }

  async init() {
    try {
      [this.tab] = await chrome.tabs.query({active: true, currentWindow: true});
      $('page-title').textContent = this.tab?.title || '이 페이지';
      $('page-title').title = $('page-title').textContent;
      await this.refresh();
    } catch (error) {
      this.setStatus(error.message, true);
    }
  }
}

export function startPopup() {
  const controller = new PopupController();
  controller.bind();
  controller.init();
  setInterval(() => controller.update().catch(() => {}), 1200);
  return controller;
}
