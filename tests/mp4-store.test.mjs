import test from 'node:test';
import assert from 'node:assert/strict';
import {plan,initialWidth,tuneWidth,preferredMode,siteMode,recordRun,nextIndex,digest,diagnose} from '../extension/mp4-store.mjs';

test('MP4 timeline stays contiguous and overlaps only for stitching',()=>{
  for (const duration of [180,599.83,1962.02,1975,86400]) {
    const tasks=plan(duration);
    assert.equal(tasks[0].start,0);
    assert.equal(tasks.at(-1).stop,duration);
    for (const [i,t] of tasks.entries()) {
      assert.equal(t.i,i);
      assert.ok(t.start<=t.from && t.from<t.to && t.to<=t.stop);
      if (i) {
        assert.equal(tasks[i-1].to,t.from);
        assert.ok(tasks[i-1].stop-t.start>=15.99);
      }
    }
  }
});
test('MP4 concurrency respects network, previous results and sample speed',()=>{
  const profile={at:Date.now(),width:5};
  assert.equal(initialWidth(12,profile),4);
  assert.equal(initialWidth(12,profile,{effectiveType:'3g'}),3);
  assert.equal(initialWidth(12,{...profile,at:0}),3);
  assert.equal(initialWidth(3,profile),3);
  assert.equal(tuneWidth(3,0,1),3);
  assert.equal(tuneWidth(5,100,99,true),4);
  assert.equal(tuneWidth(4,120,100),5);
  assert.equal(tuneWidth(6,120,100),6);
});
test('MP4 separates sources and gives actionable error hints',async()=>{
  assert.notEqual(await digest('item=1'),await digest('item=2'));
  assert.match(diagnose('QuotaExceededError'),/공간/);
  assert.match(diagnose('트랙 구성 변경'),/화질/);
  assert.match(diagnose('No tab'),/원본/);
});

test('hybrid compares time per media second and skips overlapping seeks',()=>{
  const first=recordRun(null,'smart',222,1609,3);
  const both=recordRun(first,'start',64,1609,4);
  assert.equal(preferredMode(first),'smart');
  assert.equal(preferredMode(both),'start');
  assert.equal(preferredMode(recordRun(first,'start',64,300,3)),'smart');
  assert.equal(nextIndex([{start:140},{start:310}],160),1);
});

test('site recommendations count failures, ignore stale runs and retain explicit modes',()=>{
  const ok=recordRun(null,'classic',62,1610,3);
  const quick=recordRun(ok,'fast',55,1610,3);
  assert.equal(siteMode(quick),'fast');
  const failed=recordRun(quick,'fast',10,1610,3,false);
  assert.equal(siteMode(failed),'classic');
  assert.equal(siteMode({runs:failed.runs.map(r=>({...r,at:0}))}),'fast');
});
