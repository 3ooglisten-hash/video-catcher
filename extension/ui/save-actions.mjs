// Buttons shared by both save pages: [설정 바꿔 다시 저장], [원본 탭으로 이동].
import {$} from './dom.mjs';

export function bindSaveActions(page) {
  $('show-settings')?.addEventListener('click', () => {
    document.querySelector('main.workspace')?.removeAttribute('data-done');
    const title = $('save-title');
    title?.scrollIntoView({block: 'center', behavior: 'smooth'});
    title?.focus({preventScroll: true});
  });
  $('go-source')?.addEventListener('click', async () => {
    const reply = await chrome.runtime.sendMessage({type: 'FOCUS_SOURCE', jobId: page.jobId}).catch(() => null);
    if (!reply?.ok) {
      $('go-source').hidden = true;
      $('recovery-hint').hidden = false;
      $('recovery-hint').textContent = '원본 영상 탭이 닫혔습니다. 영상 페이지를 다시 열고 확장에서 영상을 선택해 주세요.';
    }
  });
}
