import test from 'node:test';
import assert from 'node:assert/strict';
import {canRetryInOriginalPage} from '../extension/hls-errors.mjs';

test('encrypted-envelope key cache miss offers only an explicit original-page retry',()=>{
  assert.equal(canRetryInOriginalPage({code:'HLS_PLAYER_KEY_NOT_READY',stage:'key-fetch',keyResponseFormat:'encrypted-envelope'}),true);
  assert.equal(canRetryInOriginalPage({code:'HLS_PLAYER_KEY_NOT_READY',stage:'segment-fetch',keyResponseFormat:'encrypted-envelope'}),false);
  assert.equal(canRetryInOriginalPage({code:'HLS_PLAYER_KEY_NOT_READY',stage:'key-fetch'}),false);
  for(const code of ['HLS_DRM_UNSUPPORTED','LOCAL_NETWORK_BLOCKED','REQUEST_REDIRECT_BLOCKED','CANCELED','HTTP_KEY_BLOCKED'])
    assert.equal(canRetryInOriginalPage({code}),false,code);
});

test('existing explicitly recoverable network and response failures retain the user-triggered retry',()=>{
  for(const code of ['HTTP_403','NETWORK_FAILED','HLS_HTML_RESPONSE','HLS_KEY_JSON_RESPONSE'])
    assert.equal(canRetryInOriginalPage({code}),true,code);
  assert.equal(canRetryInOriginalPage(new TypeError('opaque network failure')),true);
});
