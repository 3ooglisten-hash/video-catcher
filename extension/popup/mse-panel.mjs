// Popup [재생 기록 저장] panel for blob: (MediaSource) players. The page's
// appended media is recorded by mse-capture.js; saving remuxes it in the page.
import {$} from '../ui/dom.mjs';
import {formatBytes} from '../media.mjs';

function describe(capture) {
  const kinds = capture.tracks.map(track => {
    const [type, params = ''] = track.mime.split(';');
    const codec = params.match(/codecs\s*=\s*"?([^",.]+)/i)?.[1] || type.split('/')[1] || '';
    return `${type.startsWith('audio/') ? '음성' : '영상'} ${codec}`.trim();
  });
  const minutes = capture.duration > 0 ? ` · 전체 ${Math.floor(capture.duration / 60)}:${String(Math.floor(capture.duration % 60)).padStart(2, '0')}` : '';
  return `${kinds.join(' + ') || '트랙 확인 중'} · ${formatBytes(capture.bytes)}${minutes}`;
}

function warning(capture) {
  if (capture.encrypted) return 'DRM 보호 영상 · 저장 불가';
  const notes = ['재생하며 수집된 부분만 저장됩니다'];
  if (capture.truncated) notes.push('기록 한도(256MiB)에 도달해 이후 기록이 빠졌습니다');
  if (capture.tracks.some(track => track.generations > 1)) notes.push('화질 변경 구간은 합치지 않고 ZIP 안에 각각 보관합니다');
  return notes.join(' · ');
}

export class MsePanel {
  constructor(controller) {
    this.controller = controller;
    this.fingerprint = '';
    this.busy = false;
  }

  async update(enabled) {
    if (this.busy) return;
    const reply = enabled ? await chrome.runtime.sendMessage({type: 'MSE_LIST', tabId: this.controller.tab.id}) : null;
    const captures = reply?.ok ? reply.captures : [];
    const fingerprint = JSON.stringify(captures.map(({updated, ...capture}) => capture));
    if (fingerprint === this.fingerprint) return;
    this.fingerprint = fingerprint;
    $('mse-panel').hidden = !captures.length;
    $('mse-list').replaceChildren(...captures.slice(0, 6).map((capture, index) => this.row(capture, index)));
  }

  row(capture, index) {
    const row = document.createElement('li');
    row.dataset.status = capture.encrypted ? 'failed' : capture.active ? 'running' : 'done';
    const text = document.createElement('span');
    text.className = 'queue-name';
    text.textContent = `${index === 0 ? '추천 · ' : ''}${describe(capture)}`;
    const note = warning(capture);
    text.title = note ? `${text.textContent}\n${note}` : text.textContent;
    if (note) text.append(Object.assign(document.createElement('small'), {className: 'mse-warning', textContent: note}));
    const status = Object.assign(document.createElement('span'), {className: 'queue-status',
      textContent: capture.encrypted ? '저장 불가' : capture.active ? '기록 중' : '기록 끝'});
    const save = Object.assign(document.createElement('button'), {type: 'button', className: 'text-button', textContent: '저장'});
    save.disabled = capture.encrypted;
    save.addEventListener('click', () => this.save(capture, save));
    const clear = Object.assign(document.createElement('button'), {type: 'button', className: 'text-button', textContent: '기록 지우기'});
    clear.addEventListener('click', async () => {
      if (this.busy) return;
      this.busy = true; clear.disabled = true;
      try {
        const reply = await chrome.runtime.sendMessage({type: 'MSE_CLEAR', tabId: this.controller.tab.id,
          capture: {frameId: capture.frameId, documentId: capture.documentId, captureId: capture.id}});
        if (!reply?.ok) throw new Error('기록을 지우지 못했습니다. 원본 페이지를 확인해 주세요.');
        this.controller.setStatus('재생 기록을 지웠습니다. 이후 재생되는 부분부터 다시 기록합니다.');
        this.fingerprint = '';
      } catch (error) { this.controller.setStatus(error.message, true); }
      finally { this.busy = false; clear.disabled = false; await this.update(true); }
    });
    row.append(text, status, save, clear);
    return row;
  }

  async save(capture, button) {
    if (this.busy) return;
    this.busy = true;
    button.disabled = true;
    this.controller.setStatus('재생 기록을 파일로 묶고 있습니다. 큰 영상은 잠시 걸립니다.');
    try {
      const reply = await chrome.runtime.sendMessage({type: 'MSE_SAVE', tabId: this.controller.tab.id,
        capture: {frameId: capture.frameId, documentId: capture.documentId, captureId: capture.id}});
      if (!reply?.ok) throw new Error(reply?.error || '재생 기록을 저장하지 못했습니다.');
      this.controller.setStatus(reply.mode === 'zip'
        ? `합치지 않은 기록 ${reply.tracks}개를 ZIP으로 저장 요청했습니다 (${formatBytes(reply.bytes)}). 완료 여부는 다운로드 목록에서 확인하세요.`
        : `${reply.mode.toUpperCase()} 저장을 요청했습니다 (${formatBytes(reply.bytes)}). 완료 여부는 다운로드 목록에서 확인하세요.`);
    } catch (error) {
      this.controller.setStatus(error.message, true);
    } finally {
      this.busy = false;
      button.disabled = false;
      this.fingerprint = '';
    }
  }
}
