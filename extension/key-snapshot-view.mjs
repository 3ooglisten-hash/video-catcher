// Pure view-model builders for the pre-save key-cache snapshot panel.
// This module only describes visibility of KEY declarations in the player's
// own cache (확인됨/미확인/확인 불가) and never touches key bytes.
// Status wording keeps one meaning everywhere: 확인됨 = the key was visible in
// the current original-player cache, not a save/decrypt verification. 미확인
// is not a failure. The 캐비트 문구는 고정이며 n/m 개수는 항상 함께 표시합니다.

const CAUTION = '확인됨은 현재 원본 플레이어 캐시에 키가 보였다는 뜻이며, 저장·복호화 성공을 검증한 것이 아닙니다. 모두 확인돼도 저장 성공을 보장하지 않고, 미확인도 실패를 뜻하지는 않습니다.';
const MISSING_HINT = '미확인 키는 일반 AES 키라면 저장 중에 확보될 수 있지만, 암호화된 키 응답을 쓰는 영상은 미확인 지점에서 저장이 멈출 수 있습니다.';
const STATUS_LABEL = {confirmed: '확인됨', missing: '미확인', unverifiable: '확인 불가'};
const STATUS_ICON = {confirmed: 'check', missing: 'alert', unverifiable: 'info'};

export function formatSnapshotTime(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600), minutes = Math.floor(total % 3600 / 60), secs = total % 60;
  return hours ? `${hours}시간 ${minutes}분` : (minutes ? `${minutes}분 ${secs}초` : `${secs}초`);
}

export function snapshotUnsupportedNote(reason) {
  const messages = {
    'player-not-matched': '원본 문서에서 선택한 영상과 일치하는 플레이어를 찾지 못했습니다.',
    'player-not-ready': '원본 플레이어가 재생 준비 상태가 아니라 키 캐시를 볼 수 없습니다. 원본에서 재생을 시작한 뒤 다시 점검해 주세요.',
    'cache-structure-unavailable': '플레이어의 키 캐시 구조를 확인할 수 없습니다.',
    'drm': 'DRM 키 또는 지원하지 않는 키 구조가 감지되어 점검할 수 없습니다.',
    'canceled': '원본 탭 상태가 바뀌어 점검이 중단되었습니다.'
  };
  return messages[reason] || '원본 플레이어의 키 캐시를 확인하지 못했습니다.';
}

function missingOf(outcome, targets) {
  if (outcome?.kind !== 'ok') return [];
  return targets.filter(target => outcome.states.find(state => state.keyId === target.keyId)?.status === 'missing');
}

export function keySnapshotCheckingView(targets) {
  return {
    tone: 'info', icon: 'refresh', spin: true,
    lead: `키 선언 ${targets.length}개를 확인하고 있습니다…`,
    hint: '현재 원본 플레이어 캐시만 확인합니다. 키 주소로 새 요청을 보내지 않습니다.',
    scan: true, chips: [], body: '', note: '', list: null,
    prepare: false, recheck: false, cancel: true, proceed: null
  };
}

export function keySnapshotView(outcome, targets) {
  if (outcome.kind === 'unsupported') {
    return {
      tone: 'neutral', icon: 'key', spin: false,
      lead: '키 캐시를 점검할 수 없습니다',
      hint: '', scan: false, chips: [],
      body: `${snapshotUnsupportedNote(outcome.reason)} 점검 없이 저장을 계속할 수 있으며, 미확인 키는 저장 중에 다시 확보를 시도합니다.`,
      note: '', list: null,
      prepare: outcome.reason !== 'drm', recheck: true, cancel: true,
      proceed: {label: '점검 없이 계속', kind: 'secondary'}
    };
  }
  const states = outcome.states, total = targets.length;
  const checked = states.filter(state => state.status !== 'unverifiable').length, unverifiable = total - checked;
  const confirmed = states.filter(state => state.status === 'confirmed').length;
  const missing = missingOf(outcome, targets);
  const rows = targets.map((target, index) => {
    const status = states.find(state => state.keyId === target.keyId)?.status || 'unverifiable';
    return {status, name: `${index + 1}번 키`, where: `약 ${formatSnapshotTime(target.time)} 지점`, label: STATUS_LABEL[status] || '확인 불가', icon: STATUS_ICON[status] || 'info'};
  });
  const chips = [];
  if (missing.length || unverifiable) {
    if (confirmed) chips.push({kind: 'ok', text: `확인됨 ${confirmed}`});
    if (missing.length) chips.push({kind: 'warn', text: `미확인 ${missing.length}`});
    if (unverifiable) chips.push({kind: 'muted', text: `확인 불가 ${unverifiable}`});
  }
  const where = missing.length ? `미확인 키가 처음 필요한 지점: 약 ${missing.slice(0, 4).map(target => formatSnapshotTime(target.time)).join(', ')}${missing.length > 4 ? ` 외 ${missing.length - 4}개` : ''}` : '';
  return {
    tone: missing.length ? 'warning' : unverifiable ? 'neutral' : 'success', icon: 'key', spin: false,
    lead: `${confirmed}/${checked}개 키 확인됨${unverifiable ? ` · 확인 불가 ${unverifiable}개` : ''}`,
    hint: '', scan: false, chips,
    body: where,
    note: missing.length ? `${CAUTION} ${MISSING_HINT}` : CAUTION,
    list: {title: `키 선언 ${total}개 자세히`, open: missing.length > 0, rows},
    prepare: missing.length > 0, recheck: true, cancel: true,
    proceed: {label: missing.length ? '그대로 시작' : '저장 시작', kind: 'primary'}
  };
}

export function keySnapshotSteps(outcome, targets) {
  const missing = missingOf(outcome, targets);
  const reference = missing.length ? missing.reduce((latest, target) => target.time > latest ? target.time : latest, missing[0].time) : null;
  return {
    title: '원본에서 키 준비하기',
    items: reference == null
      ? ['원본 탭에서 재생을 시작해 플레이어가 키를 준비하게 합니다.', '이 탭으로 돌아와 [다시 점검]을 누릅니다.']
      : [`원본 탭에서 미확인 지점(약 ${formatSnapshotTime(reference)}) 이후까지 재생합니다.`, '이 탭으로 돌아와 [다시 점검]을 누릅니다.']
  };
}
