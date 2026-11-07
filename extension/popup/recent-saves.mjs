// Popup [최근 저장] card. Tracks in chrome.downloads open their exact folder
// via chrome.downloads.show; direct saves open a folder dialog on the saved
// location because the platform cannot point Explorer at a picked folder.
import {recentSaves, forgetSaves} from '../ui/save-memory.mjs';
import {$} from '../ui/dom.mjs';
import {icon} from '../ui/icon.mjs';

const MAX_ROWS = 4;

function agoLabel(at) {
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (seconds < 60) return '방금';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}분 전`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}시간 전`;
  return new Date(at).toLocaleDateString('ko-KR');
}

function button(label, title, onClick) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'text-button';
  node.title = title;
  node.append(icon('folder'), Object.assign(document.createElement('span'), {textContent: label}));
  node.addEventListener('click', async () => {
    node.disabled = true;
    try { await onClick(); } catch (error) {
      if (error?.name !== 'AbortError') node.disabled = false;
    }
  });
  return node;
}

// Folder dialogs are opened from the recent-saves tab, not from the popup:
// the popup closes when a system dialog takes focus. Only a directory picker
// is used, so nothing can be created or overwritten by accident.
async function rowActions(record, inPage) {
  if (record.kind === 'download') {
    return button('폴더 열기', '저장한 파일이 있는 폴더를 엽니다', async () => {
      const items = await chrome.downloads.search({id: record.id});
      if (!items.some(item => item?.id === record.id && item.exists !== false)) {
        throw new Error('다운로드 기록에서 파일을 찾지 못했습니다.');
      }
      chrome.downloads.show(record.id);
    });
  }
  if (!inPage) {
    return button('위치 확인', '최근 저장 화면에서 저장 폴더를 폴더 대화상자로 엽니다', async () => {
      await chrome.tabs.create({url: chrome.runtime.getURL('recent.html')});
    });
  }
  return button('위치 확인', '저장 폴더를 폴더 대화상자로 엽니다. 폴더를 보기만 하며 파일을 만들지 않습니다', async () => {
    await window.showDirectoryPicker({startIn: record.handle, mode: 'read'});
  });
}

export async function setupRecentSaves({inPage = false, limit = MAX_ROWS} = {}) {
  const section = $('recent-saves');
  const list = $('recent-list');
  const clear = $('recent-clear');
  if (!section || !list) return;

  const render = async () => {
    const records = await recentSaves(limit);
    section.hidden = !records.length;
    list.replaceChildren();
    for (const record of records) {
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'recent-name';
      name.textContent = record.name || (record.kind === 'download' ? '다운로드' : '직접 저장');
      name.title = name.textContent;
      const when = document.createElement('span');
      when.className = 'recent-when';
      when.textContent = record.kind === 'download' ? `${agoLabel(record.at)}` : `${agoLabel(record.at)} · 직접 저장`;
      row.append(name, when, await rowActions(record, inPage));
      list.append(row);
    }
  };

  if (clear) {
    clear.addEventListener('click', async () => {
      clear.disabled = true;
      await forgetSaves();
      await render();
    });
  }

  await render();
}
