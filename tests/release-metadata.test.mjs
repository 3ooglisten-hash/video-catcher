import {test} from 'node:test';
import assert from 'node:assert/strict';
import {validateRelease} from '../scripts/check-release.mjs';

const manifest = {version: '1.23.0'};
const notes = '# Video Catcher v1.23.0\n\n## 1.23.0 · Changes\n- A fix\n\n---\n# Video Catcher v1.22.0';
test('release metadata accepts matching versions and previous history', () => {
  assert.equal(validateRelease(manifest, manifest, notes), '1.23.0');
});
test('release metadata rejects package drift and stale notes', () => {
  assert.throws(() => validateRelease(manifest, {version: '1.22.0'}, notes));
  assert.throws(() => validateRelease(manifest, manifest, notes.replaceAll('1.23.0', '1.22.0')));
  assert.throws(() => validateRelease(manifest, manifest, notes.replace('## 1.23.0', '## 1.22.0')));
  assert.throws(() => validateRelease(manifest, manifest, notes.replace('- A fix', '')));
});
