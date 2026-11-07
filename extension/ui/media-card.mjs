import {formatBytes} from '../media.mjs';
import {icon} from './icon.mjs';
import {buttonLabel} from './button-label.mjs';

const KIND_NAME = {file: '동영상 파일', hls: 'HLS 스트리밍', dash: 'DASH 스트리밍'};

function make(tag, className, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function hostOf(value) {
  try { return new URL(value).hostname; } catch { return ''; }
}

function formatOf(item) {
  if (item.kind !== 'file') return item.kind.toUpperCase();
  const fromMime = item.mime?.split('/')[1]?.split(';')[0];
  const fromPath = hostOf(item.url) ? new URL(item.url).pathname.match(/\.([a-z0-9]+)$/i)?.[1] : '';
  return (fromMime || fromPath || 'VIDEO').toUpperCase();
}

export function createMediaCard(item, index, {onSave, onQueue, onError} = {}) {
  const node = make('article', 'media-card');
  node.dataset.id = item.id;
  const top = make('div', 'card-top');
  const format = make('span', 'format');
  top.append(icon('media'), format);

  const title = make('h3', 'media-title');
  title.tabIndex = 0;
  const metadata = make('p', 'metadata');
  const address = make('p', 'address');
  node.append(top, title, metadata, address);
  if (item.kind === 'dash') node.append(make('p', 'small-note', 'DASH는 주소 복사만 지원합니다.'));

  const actions = make('div', 'actions');
  const copy = make('button', 'text-button copy-action');
  copy.type = 'button';
  buttonLabel(copy, '주소 복사', 'copy');
  const copyGroup = make('div', 'copy-group');
  const copyHint = make('span', 'copy-hint', '토큰 포함 가능');
  copyHint.id = `copy-hint-${item.id}`;
  copy.setAttribute('aria-describedby', copyHint.id);
  copyGroup.append(copy, copyHint);
  const feedback = make('p', 'inline-feedback');
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;
  let feedbackTimer;

  const run = async (button, task) => {
    button.disabled = true;
    try { await task(); }
    catch (error) {
      feedback.textContent = error?.message || '작업을 완료하지 못했습니다.';
      feedback.hidden = false;
      onError?.(error);
    }
    finally { button.disabled = false; }
  };

  copy.addEventListener('click', () => run(copy, async () => {
    await navigator.clipboard.writeText(item.url);
    clearTimeout(feedbackTimer);
    buttonLabel(copy, '복사됨', 'check');
    copy.classList.add('copied');
    feedback.textContent = '주소를 복사했습니다.';
    feedback.hidden = false;
    feedbackTimer = setTimeout(() => {
      feedback.hidden = true;
      feedback.textContent = '';
      buttonLabel(copy, '주소 복사', 'copy');
      copy.classList.remove('copied');
    }, 2000);
  }));
  actions.append(copyGroup);

  if (item.kind !== 'dash') {
    const save = make('button', 'primary');
    save.type = 'button';
    buttonLabel(save, '저장 설정', 'arrow');
    save.addEventListener('click', () => run(save, async () => {
      await onSave?.(item);
      feedback.textContent = '저장 설정을 새 탭에서 열었습니다.';
      feedback.hidden = false;
    }));
    if (onQueue) {
      const queue = make('button', 'text-button card-secondary');
      queue.type = 'button';
      queue.title = '여러 영상을 순서대로 다운로드/영상 담기 폴더에 저장합니다';
      buttonLabel(queue, '대기열', 'clock');
      queue.addEventListener('click', () => run(queue, async () => {
        const result = await onQueue(item);
        if (!result) return;
        feedback.textContent = `대기열에 추가했습니다 · 대기 ${result.queued}개`;
        feedback.hidden = false;
      }));
      actions.append(queue);
    }
    actions.append(save);
  }
  node.append(actions, feedback);

  node.update = (next, nextIndex) => {
    Object.assign(item, next);
    title.textContent = item.title || `${KIND_NAME[item.kind]} ${nextIndex + 1}`;
    title.title = title.textContent;
    format.textContent = formatOf(item);
    let playing = top.querySelector('.playing');
    if (item.playing && !playing) {
      playing = make('span', 'playing', '재생 중');
      top.append(playing);
    } else if (!item.playing) playing?.remove();
    node.toggleAttribute('data-playing', !!item.playing);
    node.dataset.kind = item.kind;
    metadata.textContent = [
      item.width && item.height ? `${item.width} × ${item.height}` : '',
      item.kind === 'file' ? formatBytes(item.size) : '',
      '오디오 미확인'
    ].filter(Boolean).join(' · ');
    const redirectHost = hostOf(item.redirectTo);
    const source = item.redirectTo ? '저장 시 최종 주소 사용' : item.redirectFrom ? '리디렉션 최종 주소' : item.source === 'player' ? '플레이어에서 확인' : '요청 기록에서 발견';
    address.textContent = `${hostOf(item.url)}${redirectHost ? ` → ${redirectHost}` : ''} · ${source}`;
  };

  node.update(item, index);
  return node;
}
