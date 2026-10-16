import test from 'node:test';
import assert from 'node:assert/strict';
import {playerKeyRecoveryHint} from '../extension/save-ui.mjs';

test('missing cached AES key gives the exact playback and restart steps without exposing addresses',()=>{
 const hint=playerKeyRecoveryHint({errorCode:'HLS_PLAYER_KEY_NOT_READY',segmentIndex:54,segmentCount:158},{playerKeyCheck:'key-not-cached',sourcePlayingCount:0});
 assert.match(hint,/현재 재생 중이 아닙니다/);
 assert.match(hint,/54\/158번째 구간/);
 assert.match(hint,/다시 확인.*저장 시작/);
 assert.match(hint,/처음부터 다시 받습니다/);
 assert.match(hint,/별도 요청을 보내지 않습니다/);
 assert.doesNotMatch(hint,/https?:\/\/|token|cookie|secret/i);
});

test('key guidance does not infer a paused source or display invalid segment counters',()=>{
 const hint=playerKeyRecoveryHint({errorCode:'HLS_PLAYER_KEY_NOT_READY',segmentIndex:-1,segmentCount:0},{playerKeyCheck:'key-not-cached'});
 assert.doesNotMatch(hint,/재생 중이 아닙니다|NaN|0\/0/);
 assert.equal(playerKeyRecoveryHint({errorCode:'HLS_KEY_SIZE'}), '');
});

test('a timed-out cache check is explained without exposing cache contents',()=>{
 const hint=playerKeyRecoveryHint({errorCode:'HLS_PLAYER_KEY_NOT_READY',stage:'key-fetch',keyResponseFormat:'encrypted-envelope',segmentIndex:54,segmentCount:158},{playerKeyCheck:'key-not-cached',sourcePlayingCount:1},{playerKeyWait:'timed-out'});
 assert.match(hint,/메모리 캐시를 최대 30초 확인했지만/);
 assert.match(hint,/‘키 캐시 다시 확인’/);
 assert.match(hint,/처음부터 다시 받습니다/);
 assert.doesNotMatch(hint,/https?:\/\/|token|cookie|secret/i);
});

test('encrypted key failure explains that cache recheck precedes a full restart',()=>{
 const hint=playerKeyRecoveryHint({errorCode:'HLS_PLAYER_KEY_NOT_READY',stage:'key-fetch',keyResponseFormat:'encrypted-envelope',segmentIndex:155,segmentCount:770},{playerKeyCheck:'key-not-cached',sourcePlayingCount:0},{playerKeyWait:'timed-out'});
 assert.match(hint,/현재 재생 중이 아닙니다/);
 assert.match(hint,/155\/770번째 구간/);
 assert.match(hint,/막힌 구간까지 재생한 뒤 ‘키 캐시 다시 확인’을 누르세요/);
 assert.match(hint,/키가 확인되면 ‘저장 시작’을 누릅니다/);
});
