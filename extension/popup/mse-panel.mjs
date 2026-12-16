// Popup [재생 기록 저장] panel for blob: (MediaSource) players. The page's
// appended media is recorded by mse-capture.js; saving remuxes it in the page.
import {tasks,showJobs} from '../mp4-queue.mjs';
import {$} from '../ui/dom.mjs';
import {formatBytes} from '../media.mjs';
import {offerPlaybackRecording} from '../playback-recording.mjs';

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
  const notes = [];
  if (capture.truncated) notes.push('기록 한도(256MiB)에 도달해 이후 기록이 빠졌습니다');
  if (capture.tracks.some(track => track.generations > 1)) notes.push('화질 변경 구간은 합치지 않고 ZIP 안에 각각 보관합니다');
  return notes.join(' · ');
}

export class MsePanel {
  constructor(controller) {
    this.controller = controller;
    showJobs().catch(()=>{});
    chrome.storage.onChanged.addListener((changes,area)=>{
      if (area==='session' && Object.keys(changes).some(k=>k.startsWith('mp4-task:'))) showJobs().catch(()=>{});
    });
    for (const name of ['mse-policy','tail-delay']) {
      const select=$(name);
      if (!select) continue;
      chrome.storage.local.get(name).then(values=>{
        if (name==='mse-policy' && !values[name]) select.value='fast';
        if ([...select.options].some(opt=>opt.value===values[name])) select.value=values[name];
      });
      select.onchange=()=>chrome.storage.local.set({[name]:select.value});
    }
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
    const save = Object.assign(document.createElement('button'), {type: 'button', className: 'text-button', textContent: '재생한 구간 저장'});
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
    if (!capture.encrypted && capture.documentId && capture.duration > 0) {
      const fast = Object.assign(document.createElement('button'), {type:'button', className:'primary mse-download', textContent:'전체 MP4 다운로드'});
      fast.onclick = async () => {
        const params = new URLSearchParams({tab:this.controller.tab.id, doc:capture.documentId, id:capture.id, mode:$('mse-policy')?.value || 'fast', delay:$('tail-delay')?.value || '15'});
        fast.disabled = true;
        try {
          const rows=await tasks();
          const existing=rows.find(row=>row.source===capture.documentId+'-'+capture.id);
          if (existing) { fast.disabled=false; await chrome.tabs.update(existing.tab,{active:true}); return; }
          await chrome.tabs.create({url:chrome.runtime.getURL('fast-mse.html') + '#' + params, active:false});
          this.controller.setStatus(rows.length?'대기열에 추가했습니다. 원본 탭을 열어 두세요.':'전체 MP4 수집을 시작했습니다. 작업 탭에서 진행률을 확인하세요.');
          fast.disabled=false;
        } catch (error) {
          fast.disabled = false;
          this.controller.setStatus(error.message, true);
        }
      };
      row.insertBefore(fast, save);
      const full = Object.assign(document.createElement('button'), {type: 'button', className: 'text-button', textContent: '처음부터 녹화'});
      full.onclick = async () => {
        try {
          const target = {tabId: this.controller.tab.id, documentIds: [capture.documentId]};
          const [source] = await chrome.scripting.executeScript({target, world: 'MAIN',
            func: id => globalThis.__videoCatcherMSE?.recordableUrl?.(id), args: [capture.id]});
          if (!source?.result?.startsWith('blob:')) throw new Error('현재 재생 중인 영상을 확인해 주세요.');
          const [panel] = await chrome.scripting.executeScript({target, func: offerPlaybackRecording, args: [source.result]});
          if (panel.result === 'ready') window.close();
          else this.controller.setStatus(panel.result, true);
        } catch (error) { this.controller.setStatus(error.message, true); }
      };
      row.insertBefore(full, clear);
    }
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
