import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const html=await readFile(new URL('../extension/hls.html',import.meta.url),'utf8');
const script=await readFile(new URL('../extension/hls.js',import.meta.url),'utf8');
const background=await readFile(new URL('../extension/background.js',import.meta.url),'utf8');

test('encrypted save keeps the native picker in the click path, gates bytes on explicit choice, and verifies the pinned source',()=>{
  const picker=script.indexOf('handle=await window.showSaveFilePicker');
  const scan=script.indexOf('snapshotResult=await inspectKeySnapshot');
  const decision=script.indexOf('waitForKeySnapshotAction(controller.signal)');
  const writer=script.indexOf('writable=await handle.createWritable()');
  const sourceVerify=script.indexOf("type:'VERIFY_SOURCE_DOCUMENT'");
  const firstBytes=script.indexOf("stage='segment-fetch'");
  assert.ok(picker>=0&&picker<scan,'the picker opens synchronously before the first asynchronous cache scan');
  assert.ok(scan<decision&&decision<writer,'the user decides before a writable file is created');
  assert.ok(writer<sourceVerify&&sourceVerify<firstBytes,'the pinned source is rechecked before any media byte is requested');
  assert.match(script,/if\(selected\.encrypted\)\{/);
  assert.match(script,/if\(action==='proceed'\)break/);
});

test('the cache snapshot message is a separate status-only MAIN scan bound to the selected document',()=>{
  assert.match(html,/id="key-preflight"[^>]*hidden/);
  assert.match(html,/모두 확인돼도 저장 성공을 보장하지 않습니다/);
  assert.match(html,/id="key-preflight-proceed"[^>]*>그대로 시작/);
  assert.match(background,/world:'MAIN',func:inspectPlayerKeyCache/);
  assert.match(background,/sourceTarget\(checked\.source\)/);
  assert.match(background,/source\.documentId/);
  assert.match(background,/job\.sourcePageDocumentId/);
  assert.match(background,/tab\.pendingUrl/);
  assert.doesNotMatch(background,/canonical\(tab\.url\)!==canonical\(job\.sourcePageURL\)/);
  assert.doesNotMatch(script.slice(script.indexOf('async function inspectKeySnapshot'),script.indexOf('function showKeySnapshot')),/READ_PLAYER_KEY|keyURL|bytes/);
});
