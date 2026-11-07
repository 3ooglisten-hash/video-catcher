// Pure copy and state descriptions for the save screens. Keeping this module
// DOM-free makes the wording easy to audit and reuse from both save pages.
import {resolveSaveModes} from './save-stage.mjs';

export const SAVE_STATES = {
  preparing: {title: '준비 중', icon: 'info', progress: false},
  ready: {title: '저장 준비 완료', icon: 'check', progress: false},
  receiving: {title: '받는 중', icon: 'download', progress: true},
  retrying: {title: '구간 다시 시도 중', icon: 'refresh', progress: true},
  verifying: {title: '파일 검사 중', icon: 'search', progress: true},
  warning: {title: '파일 저장됨 · 확인 필요', icon: 'alert', progress: true},
  committing: {title: '파일 저장 중', icon: 'save', progress: true},
  complete: {title: '저장 완료', icon: 'party', progress: true},
  canceled: {title: '저장 취소', icon: 'stop', progress: false},
  error: {title: '저장하지 못했습니다', icon: 'alert', progress: false},
  reconnect: {title: '원본 연결을 확인해 주세요', icon: 'link', progress: false}
};

export function stateMeta(name) {
  return SAVE_STATES[name] || SAVE_STATES.preparing;
}

export function resultView(extension, {archive = false, remux = false} = {}) {
  const ext = (extension || '').toUpperCase();
  if (archive) return {
    kind: ext || 'ZIP',
    title: 'HLS ZIP로 저장',
    description: '재생목록과 영상 구간을 함께 저장합니다. ZIP을 모두 푼 뒤 playlist.m3u8을 여세요. 일반 MP4 변환 파일이 아닙니다.'
  };
  if (remux) return {
    kind: ext || 'MP4',
    title: 'MP4 파일로 저장',
    description: '영상·음성을 다시 인코딩하지 않고 MP4 파일 하나로 묶습니다. 별도 설치나 프로그램이 필요 없습니다.'
  };
  if (ext === 'TS') return {
    kind: ext,
    title: 'TS 파일로 저장',
    description: '영상 구간을 TS 파일 하나로 저장합니다. TS 재생을 지원하는 플레이어에서 여세요.'
  };
  if (ext === 'MP4') return {
    kind: ext,
    title: 'MP4 파일로 저장',
    description: 'MP4 파일 하나로 저장합니다. 원본 형식을 따르며 재인코딩하지 않습니다.'
  };
  if (ext) return {
    kind: ext,
    title: `${ext} 파일로 저장`,
    description: '원본 형식을 유지해 영상 파일 하나로 저장합니다.'
  };
  return {
    kind: 'FILE',
    title: '저장 형식 확인 중',
    description: '확인한 결과 파일을 여기에 안내합니다.'
  };
}

const SAVE_MODE_COPY = {
  tracked: {
    mode: '브라우저 저장 · 받는 동안 브라우저 임시 공간에 보관하고 완료 때 다운로드로 저장합니다. 중단돼도 받은 부분부터 이어 받습니다.',
    methodDetail: '폴더 열기 버튼이 실제 저장 위치를 열도록 이 저장은 브라우저 다운로드 목록에 남습니다. 전체 512 MiB 한도는 없습니다. 받은 구간은 완료될 때까지 브라우저 임시 공간에 보관되며(최대 3일), 실패·취소·탭 닫힘 뒤 다시 저장하면 이어서 받습니다. 완료 직전에는 영상 크기의 약 2배 여유 공간이 필요합니다.'
  },
  direct: {
    mode: '직접 저장 · 저장 위치를 먼저 선택하고 파일을 직접 기록합니다.',
    methodDetail: '직접 저장에는 전체 512 MiB 한도가 없습니다. 받은 구간은 브라우저 임시 공간에 보관해 이어받기가 가능하며, 다 받으면 선택한 파일에 기록합니다. 직접 저장한 파일은 브라우저 다운로드 목록에 표시되지 않으며, 확장이 마지막 폴더를 기억해 다음 저장 편의로 사용합니다.'
  },
  buffer: {
    mode: '대체 저장 · 최대 512 MiB. 받는 중 브라우저에서 저장 위치를 선택합니다.',
    methodDetail: '이 환경에서는 파일을 직접 기록할 수 없어 대체 저장을 사용합니다. 전체 512 MiB 한도가 적용됩니다.'
  }
};
const FALLBACK_LABELS = {
  direct: '직접 저장 · 다운로드 목록에 남기지 않기',
  buffer: '대체 저장 · 최대 512 MiB'
};

export function saveModeView(modes = resolveSaveModes()) {
  const copy = SAVE_MODE_COPY[modes?.primary] || SAVE_MODE_COPY.buffer;
  return {
    mode: copy.mode,
    methodDetail: copy.methodDetail,
    fallbackHidden: !modes?.secondary,
    fallbackLabel: FALLBACK_LABELS[modes?.secondary] || FALLBACK_LABELS.buffer
  };
}

export function completionView(method) {
  if (method.includes('tracked')) return '브라우저 다운로드로 저장했습니다. 폴더 열기 버튼이 실제 저장 위치를 엽니다.';
  if (method.includes('to-file')) return '선택한 폴더에 직접 저장했습니다. 브라우저 다운로드 목록에는 남지 않습니다.';
  return '브라우저 다운로드로 저장했습니다. 다운로드 목록에서도 확인할 수 있습니다.';
}

export function recoveryView(state) {
  return {
    error: '원본 연결과 재생 상태를 확인한 뒤 다시 시도하세요. 받은 구간은 보관되어 다시 시작하면 이어서 받습니다. 계속 실패하면 아래 진단 정보를 확인하세요.',
    reconnect: '아래에서 현재 영상을 다시 찾거나, 원본 페이지에서 재생 상태를 확인하세요.',
    canceled: '다시 시작하면 이미 받은 구간은 건너뛰고 이어서 받습니다. 새로 선택한 파일은 비어 있을 수 있습니다.'
  }[state] || '';
}
