import {fileName} from './media.mjs';

// `suffix()` adds e.g. " (1-00~2-30)" for a partial save; the title is cut
// first so the suffix survives the 90-character name limit.
export function bindSaveName(job, extension = () => undefined, suffix = () => '') {
  const input = document.getElementById('save-title');
  const preview = document.getElementById('filename-preview');
  input.value = job.title || 'video';
  const title = () => {
    const text = input.value.trim() || job.title || 'video';
    const extra = suffix() || '';
    return extra ? Array.from(text).slice(0, Math.max(10, 88 - extra.length)).join('').trim() + extra : text;
  };
  const get = () => fileName(title(),job.url,job.mime || '',extension());
  const refresh = () => {
    preview.textContent = job.kind === 'hls' && !extension() ? '화질을 확인하면 저장 파일명이 표시됩니다.' : `저장 파일: ${get()}`;
  };
  input.addEventListener('input',refresh);
  refresh();
  return {get,title,refresh,setBusy:busy => { input.disabled = busy; }};
}
