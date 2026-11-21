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

// Last path segment, shortened: tells apart master/index playlists and files.
function leafOf(value) {
  try {
    const leaf = decodeURIComponent(new URL(value).pathname.split('/').filter(Boolean).pop() || '');
    return leaf.length > 28 ? `${leaf.slice(0, 12)}…${leaf.slice(-12)}` : leaf;
  } catch { return ''; }
}

function durationOf(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds), h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatOf(item) {
  // Inferred from segment requests; the save page verifies it is a playlist.
  if (item.discovery === 'segment-inference') return `${item.kind.toUpperCase()} · 추정`;
  if (item.kind !== 'file') return item.kind.toUpperCase();
  const fromMime = item.mime?.split('/')[1]?.split(';')[0];
  const fromPath = hostOf(item.url) ? new URL(item.url).pathname.match(/\.([a-z0-9]+)$/i)?.[1] : '';
  return (fromMime || fromPath || 'VIDEO').toUpperCase();
}

// Compact card. The first (recommended) card offers [바로 저장] — saved with
// default settings into 다운로드/영상 담기 — and [설정 후 저장]; the others
// offer [저장하기] and [대기열]. The address copy is a small icon button.
export function createMediaCard(item, index, {onSave, onQuick, onQueue, onError} = {}) {
  const node = make('article', 'media-card');
  node.dataset.id = item.id;

  const head = make('div', 'card-head');
  const format = make('span', 'format');
  const recommended = make('span', 'badge-recommended', '추천');
  const copy = make('button', 'icon-button copy-action');
  copy.type = 'button';
  copy.title = '주소 복사 · 인증 토큰이 포함될 수 있습니다';
  copy.setAttribute('aria-label', '주소 복사');
  copy.append(icon('copy'));
  head.append(format, recommended, copy);

  const title = make('h3', 'media-title');
  title.tabIndex = 0;
  const metadata = make('p', 'metadata');
  node.append(head, title, metadata);
  if (item.kind === 'dash') node.append(make('p', 'small-note', 'DASH는 주소 복사만 지원합니다.'));

  const actions = make('div', 'actions');
  const feedback = make('p', 'inline-feedback');
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;
  let feedbackTimer;
  const say = text => {
    clearTimeout(feedbackTimer);
    feedback.textContent = text;
    feedback.hidden = !text;
  };

  const run = async (button, task) => {
    button.disabled = true;
    try { await task(); }
    catch (error) {
      say(error?.message || '작업을 완료하지 못했습니다.');
      onError?.(error);
    }
    finally { button.disabled = false; }
  };

  copy.addEventListener('click', () => run(copy, async () => {
    await navigator.clipboard.writeText(item.url);
    copy.replaceChildren(icon('check'));
    say('주소를 복사했습니다. 인증 토큰이 포함될 수 있으니 공유 전에 확인하세요.');
    feedbackTimer = setTimeout(() => { say(''); copy.replaceChildren(icon('copy')); }, 2500);
  }));

  const primary = make('button', 'primary');
  primary.type = 'button';
  const secondary = make('button', 'text-button');
  secondary.type = 'button';
  let quick = false;
  primary.addEventListener('click', () => run(primary, async () => {
    if (quick) {
      const result = await onQuick?.(item);
      if (result) say('다운로드/영상 담기 폴더에 저장을 시작했습니다. 진행 상황은 아래 대기열에 표시됩니다.');
    } else {
      await onSave?.(item);
      say('저장 화면을 새 탭에서 열었습니다.');
    }
  }));
  secondary.addEventListener('click', () => run(secondary, async () => {
    if (quick) {
      await onSave?.(item);
      say('저장 화면을 새 탭에서 열었습니다.');
    } else {
      const result = await onQueue?.(item);
      if (result) say(`대기열에 추가했습니다 · 대기 ${result.queued}개`);
    }
  }));
  if (item.kind !== 'dash') actions.append(primary, secondary);
  node.append(actions, feedback);

  node.update = (next, nextIndex) => {
    Object.assign(item, next);
    quick = nextIndex === 0 && item.kind !== 'dash' && !!onQuick;
    node.toggleAttribute('data-recommended', nextIndex === 0);
    recommended.hidden = nextIndex !== 0;
    title.textContent = item.title || `${KIND_NAME[item.kind]} ${nextIndex + 1}`;
    title.title = title.textContent;
    format.textContent = formatOf(item) + (item.playing ? ' · 재생 중' : '');
    node.toggleAttribute('data-playing', !!item.playing);
    node.dataset.kind = item.kind;
    const leaf = leafOf(item.redirectTo || item.url);
    metadata.textContent = [
      durationOf(item.duration),
      item.width && item.height ? `${item.width}×${item.height}` : '',
      item.kind === 'file' && item.size ? formatBytes(item.size) : '',
      hostOf(item.redirectTo || item.url) + (leaf ? ` · ${leaf}` : '')
    ].filter(Boolean).join(' · ');
    metadata.title = item.redirectTo ? `${item.url} → ${item.redirectTo}` : item.url;
    buttonLabel(primary, quick ? '바로 저장' : '저장하기', quick ? 'download' : 'arrow');
    primary.title = quick ? '가장 높은 화질로 다운로드/영상 담기 폴더에 바로 저장합니다' : '제목·화질·범위를 정하는 저장 화면을 엽니다';
    buttonLabel(secondary, quick ? '설정 후 저장' : '대기열', quick ? 'settings' : 'clock');
    secondary.title = quick ? '제목·화질·범위를 정하는 저장 화면을 엽니다' : '여러 영상을 순서대로 다운로드/영상 담기 폴더에 저장합니다';
  };

  node.update(item, index);
  return node;
}
