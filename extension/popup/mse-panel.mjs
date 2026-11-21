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
  if (capture.truncated) return '용량 한도(2GB)에 도달해 이후 기록이 빠졌습니다';
  if (capture.tracks.some(track => track.generations > 1)) return '재생 중 화질이 바뀌었습니다 · 가장 긴 화질만 저장됩니다';
  return '';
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
    const status = Object.assign(document.createElement('span'), {className: 'queue-status',
      textContent: capture.encrypted ? '저장 불가' : capture.active ? '기록 중' : '기록 끝'});
    const save = Object.assign(document.createElement('button'), {type: 'button', className: 'text-button', textContent: '저장'});
    save.disabled = capture.encrypted;
    save.addEventListener('click', () => this.save(capture, save));
    row.append(text, status, save);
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
      this.controller.setStatus(reply.mode === 'raw'
        ? `${reply.tooLarge ? '1GB가 넘어 합치지 않고' : '하나로 합치지 못해'} 트랙 ${reply.tracks}개를 각각 저장했습니다 (${formatBytes(reply.bytes)}).`
        : `${reply.mode.toUpperCase()}로 저장을 시작했습니다 (${formatBytes(reply.bytes)}). 다운로드 목록을 확인하세요.`);
    } catch (error) {
      this.controller.setStatus(error.message, true);
    } finally {
      this.busy = false;
      button.disabled = false;
      this.fingerprint = '';
    }
  }
}
