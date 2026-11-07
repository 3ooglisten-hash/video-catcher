import {icon} from './icon.mjs';
import {rememberSave} from './save-memory.mjs';

// chrome.downloads.show() and showDefaultFolder() are void APIs. They take no
// callback in current Chrome; passing one throws "No matching signature".
// Awaiting the (undefined) result still works and also tolerates a future
// promise-returning implementation.
async function findDownload(id) {
  if (!Number.isSafeInteger(id) || id < 0) return null;
  try {
    const items = await chrome.downloads.search({id});
    return items.find(item => item?.id === id) || null;
  } catch {
    return null;
  }
}

// Defined only in a page: the module is also imported by Node unit tests.
const SavedFolder = typeof HTMLElement === 'function' ? class extends HTMLElement {
  connectedCallback() {
    if (this.dataset.ready) return;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary folder-button';
    const label = document.createElement('span');
    label.className = 'button-label';
    button.append(icon('folder'), label);

    const reveal = document.createElement('button');
    reveal.type = 'button';
    reveal.className = 'text-button reveal-button';
    reveal.hidden = true;
    const revealLabel = document.createElement('span');
    revealLabel.className = 'button-label';
    reveal.append(icon('external'), revealLabel);

    const hint = document.createElement('p');
    hint.className = 'folder-hint small-note';
    hint.hidden = true;

    const status = document.createElement('p');
    status.className = 'folder-status small-note';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    this.append(button, reveal, hint, status);
    this.button = button;
    this.label = label;
    this.reveal = reveal;
    this.revealLabel = revealLabel;
    this.hint = hint;
    this.status = status;
    this.busy = false;
    button.addEventListener('click', () => this.open());
    reveal.addEventListener('click', () => this.revealFolder());
    this.dataset.ready = 'true';
    this.hide();
  }

  show({downloadId = null, direct = false, handle = null} = {}) {
    this.downloadId = Number.isSafeInteger(downloadId) && downloadId >= 0 ? downloadId : null;
    this.direct = !!direct;
    this.handle = handle && typeof handle.kind === 'string' ? handle : null;
    this.hidden = false;
    this.busy = false;
    this.button.disabled = false;
    this.reveal.disabled = false;
    this.status.textContent = '';
    this.status.classList.remove('error');
    this.hint.hidden = !direct;
    if (direct) {
      this.label.textContent = '기본 다운로드 폴더 열기';
      this.button.title = '직접 저장 파일이 있는 폴더는 브라우저가 폴더 창으로 열어 줄 수 없어 기본 다운로드 폴더를 엽니다';
      this.hint.textContent = '직접 저장 파일은 브라우저 다운로드 목록에 남지 않습니다. 영상은 저장할 때 고른 폴더에 있습니다. [저장 폴더 위치 확인]으로 그 폴더를 열어 보세요.';
      this.reveal.hidden = !(this.handle && typeof window.showDirectoryPicker === 'function');
      this.revealLabel.textContent = '저장 폴더 위치 확인';
      this.reveal.title = '마지막 직접 저장 폴더를 파일·폴더 대화상자로 엽니다. 취소를 누르면 아무 파일도 만들지 않습니다.';
    } else {
      this.label.textContent = '저장한 파일 폴더 열기';
      this.button.title = '저장한 파일이 있는 폴더를 엽니다';
      this.reveal.hidden = true;
    }
  }

  hide() {
    this.hidden = true;
    this.downloadId = null;
    this.handle = null;
    this.direct = false;
    this.busy = false;
    this.status.textContent = '';
    this.status.classList.remove('error');
  }

  async open() {
    if (this.busy) return;
    this.busy = true;
    this.button.disabled = true;
    this.status.classList.remove('error');
    this.status.textContent = '폴더를 여는 중…';

    try {
      const item = await findDownload(this.downloadId);
      if (item && item.exists !== false && item.state !== 'interrupted') {
        try {
          await chrome.downloads.show(item.id);
          this.status.textContent = '저장한 파일 위치를 폴더에서 열었습니다.';
          return;
        } catch {}
      }

      await chrome.downloads.showDefaultFolder();
      this.status.textContent = item
        ? '파일 항목을 읽지 못했거나 파일이 사라져 기본 다운로드 폴더를 열었습니다.'
        : this.downloadId !== null
          ? '다운로드 항목을 찾지 못해 기본 다운로드 폴더를 열었습니다.'
          : '기본 다운로드 폴더를 열었습니다.';
    } catch {
      this.status.textContent = '폴더를 열지 못했습니다. 브라우저 다운로드 목록에서 확인해 주세요.';
      this.status.classList.add('error');
    } finally {
      this.busy = false;
      this.button.disabled = false;
    }
  }

  async revealFolder() {
    if (this.busy || this.reveal.disabled) return;
    if (!this.handle || typeof window.showDirectoryPicker !== 'function') {
      this.reveal.hidden = true;
      return;
    }
    this.reveal.disabled = true;
    this.status.classList.remove('error');
    this.status.textContent = '폴더 대화상자를 여는 중…';

    try {
      // The dialog only reveals the location; picking a folder here never
      // writes a file, and canceling leaves everything untouched.
      const folder = await window.showDirectoryPicker({startIn: this.handle});
      if (folder) {
        await rememberSave({kind: 'folder', name: folder.name || '', handle: folder});
        this.status.textContent = folder.name
          ? `이 폴더(${folder.name})를 기억했습니다. 다음 직접 저장부터 같은 폴더에서 열립니다.`
          : '이 폴더를 기억했습니다. 다음 직접 저장부터 같은 폴더에서 열립니다.';
      } else {
        this.status.textContent = '';
      }
    } catch (error) {
      this.status.textContent = error?.name === 'AbortError'
        ? ''
        : '폴더 대화상자를 열지 못했습니다.';
      if (error?.name !== 'AbortError') this.status.classList.add('error');
    } finally {
      this.reveal.disabled = false;
    }
  }
} : null;

if (SavedFolder && !customElements.get('vc-saved-folder')) customElements.define('vc-saved-folder', SavedFolder);
