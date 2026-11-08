import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

export function validateRelease(manifest, pkg, notes) {
  const version = manifest.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid manifest version');
  if (pkg.version !== version) throw new Error('package.json and manifest.json versions differ');
  const section = notes.replace(/\r\n/g, '\n').split(/^---\s*$/m)[0];
  const heading = section.match(/^# .* v(\d+\.\d+\.\d+)\s*$/m);
  const summary = section.match(/^## (\d+\.\d+\.\d+) · (.+)$/m);
  if (heading?.[1] !== version || summary?.[1] !== version) {
    throw new Error('Latest release notes must match the manifest version');
  }
  if (!/^[-*] \S/m.test(section)) throw new Error('Release notes must contain changes');
  return version;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = new URL('../', import.meta.url);
  const read = file => readFileSync(new URL(file, root), 'utf8');
  console.log(`Release metadata OK: ${validateRelease(JSON.parse(read('extension/manifest.json')), JSON.parse(read('package.json')), read('RELEASE_NOTES.md'))}`);
}
