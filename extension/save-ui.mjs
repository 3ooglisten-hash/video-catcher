// Presentation only: transfers, file transactions and security stay in their existing modules.
import {buttonLabel} from './ui/button-label.mjs';
import {setIcon} from './ui/icon.mjs';
import './ui/saved-folder.mjs';
import {stateMeta, resultView, saveModeView, completionView, recoveryView} from './save-view.mjs';
import {tabTitle} from './save-flow.mjs';
import {showCompletionNotice} from './ui/completion-notice.mjs';

const $ = id => document.getElementById(id);
const completedStates = ['complete', 'warning'];

export function playerKeyRecoveryHint(failure, sourceDiagnostics = {}, keyDiagnostics = {}) {
  if (failure?.errorCode !== 'HLS_PLAYER_KEY_NOT_READY') return '';
  const index = Number.isSafeInteger(failure.segmentIndex) && failure.segmentIndex > 0 ? failure.segmentIndex : null;
  const count = Number.isSafeInteger(failure.segmentCount) && failure.segmentCount >= index ? failure.segmentCount : null;
  const position = index && count ? `약 ${index}/${count}번째 구간에서 멈췄습니다. ` : '';
  const paused = sourceDiagnostics.playerKeyCheck === 'key-not-cached' && sourceDiagnostics.sourcePlayingCount === 0;
  const playback = paused ? '원본 영상이 현재 재생 중이 아닙니다. ' : '';
  const waited = keyDiagnostics.playerKeyWait === 'timed-out' ? '메모리 캐시를 최대 30초 확인했지만 키를 찾지 못했습니다. ' : '';
  const encryptedEnvelope = failure.stage === 'key-fetch' && failure.keyResponseFormat === 'encrypted-envelope';
  const next = encryptedEnvelope
    ? '원본에서 막힌 구간까지 재생한 뒤 ‘키 캐시 다시 확인’을 누르세요. 키가 확인되면 ‘저장 시작’을 누릅니다. 그래도 확인되지 않으면 원본 페이지 경로로 다시 시도할 수 있습니다.'
    : '원본에서 막힌 구간까지 재생한 뒤 ‘다시 확인’을 누르고 ‘저장 시작’을 누르세요.';
  return `${playback}${position}${waited}${next} 이미 받은 구간은 보관되어 다시 저장하면 그 구간부터 이어서 받습니다. 보안을 위해 확장은 플레이어 키 주소로 별도 요청을 보내지 않습니다.`;
}

export function createSaveUI() {
  let state = 'preparing';
  const title = tabTitle();
  // The bottom bar repeats progress only while the status block is off screen.
  let statusVisible = true, lastBody = '';
  if (typeof IntersectionObserver === 'function' && $('task-state')) {
    new IntersectionObserver(([entry]) => {
      statusVisible = entry.isIntersecting;
      setSticky(lastBody);
    }, {threshold: 0.15}).observe($('state-title').closest('.state-heading') || $('task-state'));
  }

  function setProgressVisibility(meta) {
    $('progress').hidden = !meta.progress;
    if (!meta.progress) $('progress').removeAttribute('aria-valuetext');
    if (state === 'complete') $('progress').setAttribute('aria-valuetext', '저장 완료');
    if (state === 'committing') $('progress').setAttribute('aria-valuetext', '파일 저장 중');
    if (state === 'warning') $('progress').setAttribute('aria-valuetext', '파일 저장됨 · 검사 확인 필요');
  }

  function setSticky(body) {
    lastBody = body;
    const sticky = $('sticky-progress');
    const stickyLabel = $('sticky-label');
    if (!sticky || !stickyLabel) return;
    const working = ['receiving', 'retrying', 'verifying', 'committing'].includes(state);
    sticky.hidden = !working || statusVisible;
    if (working) {
      sticky.max = $('progress').max;
      if ($('progress').hasAttribute('value')) sticky.value = $('progress').value;
      else sticky.removeAttribute('value');
    }
    stickyLabel.textContent = working && !statusVisible ? body : '';
  }

  function show(message, error = false, next, recoveryOverride = '') {
    const nextState = next || (error ? 'error' : state);
    const changed = nextState !== state;
    state = nextState;
    const meta = stateMeta(state);

    $('task-state').dataset.state = state;
    $('state-title').textContent = meta.title;
    setIcon($('state-icon'), meta.icon);

    const code = message.match(/\s*\(([A-Z][A-Z0-9_]+)\)$/);
    const body = code ? message.slice(0, code.index) : message;
    const cause = ['error', 'reconnect'].includes(state) ? body.match(/^(.+?[.!?])\s+(.+)$/) : null;
    $('status').textContent = cause ? cause[1] : body;
    if (code) {
      const node = document.createElement('span');
      node.className = 'error-code';
      node.textContent = ` (${code[1]})`;
      $('status').append(node);
    }
    $('status').classList.toggle('error', error);
    setProgressVisibility(meta);
    setSticky(body);

    $('recovery-hint').textContent = recoveryOverride || cause?.[2] || recoveryView(state);
    $('recovery-hint').hidden = !$('recovery-hint').textContent;
    $('mode').hidden = completedStates.includes(state);
    document.querySelector('.tab-reminder').hidden = completedStates.includes(state);
    $('completed-file').hidden = !completedStates.includes(state);
    if (!completedStates.includes(state)) $('saved-folder')?.hide?.();
    // Finished: fold the settings away and bring the result into view.
    const main = document.querySelector('main.workspace');
    if (changed && main) {
      main.toggleAttribute('data-done', completedStates.includes(state));
      if (completedStates.includes(state)) {
        $('completed-file').scrollIntoView({block: 'center', behavior: 'smooth'});
        $('completed-name').tabIndex = -1;
        $('completed-name').focus({preventScroll: true});
      }
    }
    if ($('go-source')) $('go-source').hidden = !(['error', 'reconnect'].includes(state) && hasSourceTab);

    if (changed) $('announcement').textContent = `${meta.title}. ${state === 'receiving' ? '영상 데이터를 받고 있습니다.' : message}`;
    if (changed && !['receiving', 'retrying', 'verifying'].includes(state)) title.state(state);
  }

  function result(extension, {archive = false, remux = false} = {}) {
    // Unknown format: hide the card instead of showing a placeholder.
    const card = document.querySelector('.result-summary');
    if (card) card.hidden = !extension;
    const view = resultView(extension, {archive, remux});
    $('result-kind').textContent = view.kind;
    $('result-title').textContent = view.title;
    $('result-description').textContent = view.description;
  }

  function mode(modes = null) {
    const view = saveModeView(modes || undefined);
    $('fallback').hidden = view.fallbackHidden;
    const fallbackLabel = $('fallback').lastElementChild;
    if (fallbackLabel) fallbackLabel.textContent = view.fallbackLabel;
    $('mode').textContent = view.mode;
    $('method-detail').textContent = view.methodDetail;
  }

  function complete(filename, method, {downloadId = null, handle = null, fallback = ''} = {}) {
    $('completed-name').textContent = filename;
    $('completed-method').textContent = completionView(method) + (fallback === 'anchor'
      ? ' 다른 확장 프로그램이 다운로드 이름을 바꾸고 있어, 이름을 지키기 위해 브라우저 기본 다운로드 방식으로 저장했습니다. 저장 위치는 브라우저의 ‘다운로드 전에 각 파일의 저장 위치 확인’ 설정을 따르며 하위 폴더는 만들지 않습니다.'
      : '');
    $('saved-folder')?.show?.({downloadId, direct: method.includes('to-file'), handle});
    void showCompletionNotice(method);
    startLabel('다시 저장');
  }

  function startLabel(text) {
    buttonLabel($('start'), text, 'download');
  }

  let hasSourceTab = false;
  return {show, result, mode, complete, startLabel, title, setTitle: value => title.setBase(value),
    setSourceTab: value => { hasSourceTab = !!value; }};
}
