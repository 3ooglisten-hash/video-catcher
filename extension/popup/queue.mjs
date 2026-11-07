// Popup [대기열] panel: add, consent once, show progress, clear.
import {$} from '../ui/dom.mjs';
import {icon} from '../ui/icon.mjs';

const STATUS = {
  waiting: '대기', running: '저장 중', attention: '확인 필요', done: '완료', warning: '저장됨 · 확인 필요', failed: '실패'
};
const CODES = {
  QUEUE_TAB_CLOSED: '저장 탭을 닫음', QUEUE_SKIPPED: '건너뜀', SOURCE_JOB_EXPIRED: '작업 만료',
  REQUEST_ORIGIN_NOT_APPROVED: '새 서버 허용 필요', HLS_PLAYER_KEY_NOT_READY: '원본 키 필요', USER_CANCELED: '저장 취소'
};

export class QueuePanel {
  constructor(controller) {
    this.controller = controller;
    this.pending = null;
    this.fingerprint = '';
  }

  async add(item) {
    const reply = await chrome.runtime.sendMessage({type: 'QUEUE_ADD', tabId: this.controller.tab.id, id: item.id});
    if (reply?.code === 'QUEUE_CONSENT_REQUIRED') {
      this.pending = item;
      $('queue-consent').hidden = false;
      $('queue-consent').scrollIntoView({block: 'nearest'});
      $('queue-consent-ok').focus({preventScroll: true});
      return null;
    }
    if (!reply?.ok) throw new Error(reply?.error || '대기열에 추가하지 못했습니다.');
    await this.update(true);
    return reply;
  }

  bind() {
    $('queue-consent-cancel').addEventListener('click', () => { this.pending = null; $('queue-consent').hidden = true; });
    $('queue-consent-ok').addEventListener('click', async () => {
      $('queue-consent').hidden = true;
      await chrome.runtime.sendMessage({type: 'QUEUE_CONSENT'});
      const item = this.pending;
      this.pending = null;
      if (!item) return;
      try {
        const reply = await this.add(item);
        if (reply) this.controller.setStatus(`대기열에 추가했습니다 · 대기 ${reply.queued}개`);
      } catch (error) { this.controller.setStatus(error.message, true); }
    });
    $('queue-clear').addEventListener('click', async () => {
      await chrome.runtime.sendMessage({type: 'QUEUE_CLEAR'});
      await this.update(true);
    });
    $('queue-resume').addEventListener('click', async () => {
      await chrome.runtime.sendMessage({type: 'QUEUE_RESUME'});
      await this.update(true);
    });
    $('queue-show').addEventListener('click', async () => {
      const {queue} = await chrome.runtime.sendMessage({type: 'QUEUE_LIST'}) || {};
      if (Number.isInteger(queue?.runnerTabId)) await chrome.tabs.update(queue.runnerTabId, {active: true}).catch(() => {});
    });
  }

  async update(force = false) {
    const reply = await chrome.runtime.sendMessage({type: 'QUEUE_LIST'});
    const queue = reply?.queue || {items: []};
    const fingerprint = JSON.stringify(queue);
    if (!force && fingerprint === this.fingerprint) return;
    this.fingerprint = fingerprint;
    const items = queue.items || [];
    $('queue-panel').hidden = !items.length;
    $('queue-resume').hidden = !queue.paused;
    $('queue-show').hidden = !Number.isInteger(queue.runnerTabId) || !items.some(item => ['running', 'attention'].includes(item.status));
    $('queue-list').replaceChildren(...items.slice(-12).map(item => {
      const row = document.createElement('li');
      row.dataset.status = item.status;
      const name = Object.assign(document.createElement('span'), {className: 'queue-name', textContent: item.name || item.title || '영상'});
      name.title = name.textContent;
      const status = Object.assign(document.createElement('span'), {className: 'queue-status',
        textContent: STATUS[item.status] + (item.status === 'failed' && item.code ? ` · ${CODES[item.code] || item.code}` : '')});
      row.append(name, status);
      if (['done', 'warning'].includes(item.status) && Number.isSafeInteger(item.downloadId)) {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'text-button';
        open.title = '저장한 파일이 있는 폴더를 엽니다';
        open.append(icon('folder'));
        open.setAttribute('aria-label', '폴더 열기');
        open.addEventListener('click', () => { try { chrome.downloads.show(item.downloadId); } catch {} });
        row.append(open);
      }
      if (item.status === 'attention') {
        const skip = document.createElement('button');
        skip.type = 'button';
        skip.className = 'text-button';
        skip.textContent = '건너뛰기';
        skip.addEventListener('click', async () => { await chrome.runtime.sendMessage({type: 'QUEUE_SKIP', id: item.id}); await this.update(true); });
        row.append(skip);
      }
      return row;
    }));
  }
}
