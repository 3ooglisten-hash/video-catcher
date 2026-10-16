import {fileName} from './media.mjs';

export function bindSaveName(job, extension = () => undefined) {
  const input = document.getElementById('save-title');
  const preview = document.getElementById('filename-preview');
  input.value = job.title || 'video';
  const get = () => fileName(input.value.trim() || job.title,job.url,job.mime || '',extension());
  const refresh = () => {
    preview.textContent = job.kind === 'hls' && !extension() ? '화질을 확인하면 저장 파일명이 표시됩니다.' : `저장 파일: ${get()}`;
  };
  input.addEventListener('input',refresh);
  refresh();
  return {get,refresh,setBusy:busy => { input.disabled = busy; }};
}
