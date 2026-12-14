import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { counts } from '../scripts/downloads.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('install counts exclude sources, unrelated ZIPs and unpublished releases', () => {
  const release = { tag_name: 'v1.0.1', assets: ['.zip', '_2.zip', '-source-test.zip', '0.zip', '.zip.sig']
    .map(suffix => ({ name: 'Video-Catcher-v1.0.1' + suffix, download_count: 3 })) };
  assert.deepEqual(counts([release, {...release, draft:true}, {...release, prerelease:true}]),
    [{release:'v1.0.1', downloads:6}]);
});

test('community guides link to existing local files and ship the current manual', () => {
  for (const file of ['README.md','README.ko.md','CONTRIBUTING.md','SECURITY.md','RIGHTS.md']) {
    for (const [,target] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
      if (!/^(https?:|#)/.test(target)) assert.ok(existsSync(new URL('../' + target.split('#')[0], import.meta.url)), target);
    }
  }
  const version = JSON.parse(read('extension/manifest.json')).version;
  assert.equal(read('extension/README.ko.txt').split(/\r?\n/)[0].split(' ').at(-1), version);
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
});
