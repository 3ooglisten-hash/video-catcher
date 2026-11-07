// Pure popup view models. No DOM access: sorting, fingerprints and empty-state
// copy can be reasoned about without opening the extension.
const COUNT_KEYS = [
  'videoCount', 'playingCount', 'blobPlayers', 'configuredPlayers',
  'requestCount', 'playlistHints'
];

export function fingerprintOf(state, scanError) {
  return JSON.stringify([
    state.items.map(({lastSeen, firstSeen, ...item}) => item),
    state.frames,
    scanError
  ]);
}

export function sortMedia(items) {
  return [...items].sort((a, b) =>
    Number(!!a.redirectTo) - Number(!!b.redirectTo) ||
    Number(!!b.playing) - Number(!!a.playing) ||
    Number(b.kind === 'hls') - Number(a.kind === 'hls') ||
    a.firstSeen - b.firstSeen
  );
}

export function pageFlags(tab, state) {
  const frames = Object.values(state.frames || {});
  return {
    frames,
    encrypted: frames.some(frame => frame.encrypted),
    blob: frames.some(frame => frame.blob),
    protectedPage: !/^https?:\/\//.test(tab?.url || '')
  };
}

export function emptyView({protectedPage = false, scanError = '', encrypted = false, blob = false} = {}) {
  if (protectedPage) return {
    title: '이 페이지에서는 사용할 수 없어요',
    description: '브라우저 설정이나 스토어 대신 영상이 있는 일반 웹페이지를 열어 주세요.',
    code: 'PROTECTED_PAGE',
    noteHidden: true,
    status: '감지할 수 없는 페이지',
    statusError: false
  };
  if (scanError) return {
    title: '페이지에 접근하지 못했어요',
    description: '사이트 접근 권한을 확인하고 페이지를 새로고침한 뒤 다시 찾아 주세요.',
    code: 'SCAN_UNAVAILABLE',
    noteHidden: false,
    status: '감지할 수 없는 페이지',
    statusError: true
  };
  if (encrypted) return {
    title: '보호된 영상입니다',
    description: 'DRM 영상의 저장은 지원하지 않습니다.',
    code: 'PROTECTED_MEDIA',
    noteHidden: true,
    status: '감지된 영상이 없습니다.',
    statusError: false
  };
  if (blob) return {
    title: '원본 영상 주소를 찾고 있어요',
    description: '재생은 감지했지만 저장 가능한 주소는 아직 없습니다. 잠시 재생한 뒤 다시 찾아 주세요.',
    code: 'BLOB_WITHOUT_PLAYLIST',
    noteHidden: false,
    status: '감지된 영상이 없습니다.',
    statusError: false
  };
  return {
    title: '영상을 재생해 주세요',
    description: '재생한 뒤 ‘다시 찾기’를 누르세요.',
    code: 'NO_MEDIA_DETECTED',
    noteHidden: false,
    status: '감지된 영상이 없습니다.',
    statusError: false
  };
}

export function detectionCounts(frames) {
  return Object.fromEntries(COUNT_KEYS.map(name => [
    name,
    frames.reduce((sum, frame) => sum + (frame.detection?.[name] || 0), 0)
  ]));
}
