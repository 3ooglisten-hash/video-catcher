import {snapshotTargets} from '../key-snapshot.mjs';
import {
  keySnapshotCheckingView,
  keySnapshotView,
  keySnapshotSteps,
  applyKeySnapshotView,
  toggleKeySnapshotSteps
} from '../key-snapshot-ui.mjs';
import {hlsError} from '../hls-errors.mjs';
import {$} from '../ui/dom.mjs';

async function requestKeySnapshot(page, targets, signal) {
  const requestId = crypto.randomUUID();
  const cancel = () => {
    void chrome.runtime.sendMessage({type: 'CANCEL_PLAYER_KEY', jobId: page.jobId, requestId}).catch(() => {});
  };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    signal.throwIfAborted();
    return await chrome.runtime.sendMessage({type: 'CHECK_PLAYER_KEYS', jobId: page.jobId, targets, requestId});
  } catch (error) {
    if (signal.aborted || error?.name === 'AbortError') signal.throwIfAborted();
    return {ok: false, code: 'SOURCE_BRIDGE_FAILED'};
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function waitKeySnapshotChoice(page, signal, outcome, targets) {
  return new Promise((resolve, reject) => {
    const prepare = $('key-snapshot-prepare');
    const recheck = $('key-snapshot-recheck');
    const proceed = $('key-snapshot-continue');
    const cancel = $('key-snapshot-cancel');

    const cleanup = () => {
      prepare.removeEventListener('click', onPrepare);
      recheck.removeEventListener('click', onRecheck);
      proceed.removeEventListener('click', onProceed);
      cancel.removeEventListener('click', onCancel);
      signal.removeEventListener('abort', onAbort);
    };
    const done = value => {
      cleanup();
      resolve(value);
    };
    const onPrepare = () => {
      try {
        void chrome.tabs.update(page.job.sourceTabId, {active: true}).catch(() => {});
      } catch {}
      toggleKeySnapshotSteps(keySnapshotSteps(outcome, targets));
    };
    const onRecheck = () => done('recheck');
    const onProceed = () => done('proceed');
    const onCancel = () => {
      cleanup();
      reject(signal.reason || new DOMException('취소', 'AbortError'));
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason || new DOMException('취소', 'AbortError'));
    };

    prepare.addEventListener('click', onPrepare);
    recheck.addEventListener('click', onRecheck);
    proceed.addEventListener('click', onProceed);
    cancel.addEventListener('click', onCancel);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

async function runKeySnapshotCheck(page, targets, signal) {
  let result;
  try {
    result = await requestKeySnapshot(page, targets, signal);
  } catch (error) {
    if (signal.aborted || error?.name === 'AbortError') return {kind: 'canceled'};
    return {kind: 'unsupported', reason: 'source'};
  }
  if (!result || typeof result !== 'object') return {kind: 'unsupported', reason: 'source'};
  if (result.sourceDiagnostics) {
    page.sourceDiagnostics = {...page.sourceDiagnostics, ...result.sourceDiagnostics};
  }
  if (result.ok === false) {
    const code = result.code || 'SOURCE_BRIDGE_FAILED';
    if (code === 'PAGE_CANCELED') {
      if (signal.aborted) return {kind: 'canceled'};
      let closed = false;
      try {
        await chrome.tabs.get(page.job.sourceTabId);
      } catch {
        closed = true;
      }
      return {
        kind: 'invalid',
        code: closed ? 'SOURCE_TAB_CLOSED' : 'SOURCE_CHANGED',
        message: closed
          ? '원본 탭이 닫혀 키 캐시 점검이 무효화되었습니다. 원본 페이지에서 확장 프로그램을 다시 열어 저장 작업을 새로 시작해 주세요.'
          : '원본 탭의 문서가 바뀌어 키 캐시 점검이 무효화되었습니다. 원본 페이지에서 확장 프로그램을 다시 열어 저장 작업을 새로 시작해 주세요.'
      };
    }
    if (['SOURCE_CHANGED', 'SOURCE_TAB_CLOSED', 'SOURCE_TAB_DISCARDED', 'SOURCE_FRAME_GONE', 'SOURCE_JOB_EXPIRED'].includes(code)) {
      return {
        kind: 'invalid',
        code,
        message: '원본 문서가 바뀌어 키 캐시 점검이 무효화되었습니다. 원본 페이지에서 확장 프로그램을 다시 열어 저장 작업을 새로 시작해 주세요.'
      };
    }
    return {
      kind: 'unsupported',
      reason: code === 'PAGE_BUSY' ? 'cache-structure-unavailable' : 'source'
    };
  }
  if (result.support === 'unsupported') return {kind: 'unsupported', reason: result.reason};
  return {kind: 'ok', states: Array.isArray(result.states) ? result.states : []};
}

export async function confirmKeySnapshot(page, signal) {
  if (!page.selected?.encrypted) return;
  const targets = snapshotTargets(page.selected);
  if (!targets.length || !targets.some(target => target.contexts.length)) return;

  const panel = $('key-snapshot');
  panel.hidden = false;
  let focused = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      applyKeySnapshotView(keySnapshotCheckingView(targets));
      if (!focused) {
        focused = true;
        $('key-snapshot-title').focus();
      }
      page.status('저장하기 전에 원본 플레이어 캐시에서 키를 확인하고 있습니다.', false, 'preparing');
      const outcome = await runKeySnapshotCheck(page, targets, signal);
      if (outcome.kind === 'canceled') {
        signal.throwIfAborted();
        throw new DOMException('취소', 'AbortError');
      }
      if (outcome.kind === 'invalid') throw hlsError(outcome.code, outcome.message, {stage: 'key-snapshot'});
      applyKeySnapshotView(keySnapshotView(outcome, targets));
      page.status(
        outcome.kind === 'unsupported'
          ? '키 캐시를 점검할 수 없습니다. 계속하거나 다시 점검할 수 있습니다.'
          : '키 캐시 점검 결과를 확인해 주세요.',
        false,
        'preparing'
      );
      if (await waitKeySnapshotChoice(page, signal, outcome, targets) === 'proceed') return;
    }
  } finally {
    panel.hidden = true;
  }
}
