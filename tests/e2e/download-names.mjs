// Download names with and without another extension that listens to
// downloads.onDeterminingFilename (download managers do). Raw CDP on purpose:
// Playwright intercepts downloads and renames them, hiding this problem.
// Usage: LANG=C.UTF-8 node tests/e2e/download-names.mjs   (CHROME_PATH optional)
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const extension = fs.realpathSync(path.join(here, '../../extension'));
const other = fs.realpathSync(path.join(here, 'fixtures/name-override-extension'));
const chrome = process.env.CHROME_PATH || createRequire(import.meta.url)('playwright').chromium.executablePath();
const id = createHash('sha256').update(extension).digest('hex').slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const names = ['한글 영상 제목.mp4', '두 번째 강의 영상.mp4'];
let failed = 0;

for (const mode of ['alone', 'with-other-extension']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-names-'));
  const out = path.join(root, 'out');
  fs.mkdirSync(path.join(root, 'profile/Default'), {recursive: true});
  fs.writeFileSync(path.join(root, 'profile/Default/Preferences'), JSON.stringify({download: {default_directory: out, prompt_for_download: false}}));
  const load = mode === 'alone' ? extension : `${extension},${other}`;
  const browser = spawn(chrome, ['--headless', '--no-sandbox', '--remote-debugging-port=9341', `--user-data-dir=${path.join(root, 'profile')}`,
    `--disable-extensions-except=${load}`, `--load-extension=${load}`, 'about:blank'], {stdio: 'ignore', env: {...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8'}});
  try {
    await sleep(3000);
    const target = await (await fetch(`http://localhost:9341/json/new?chrome-extension://${id}/recent.html`, {method: 'PUT'})).json();
    await sleep(1500);
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise(resolve => { socket.onopen = resolve; });
    const expression = `(async () => { const flow = await import('./save-flow.mjs'); const out = [];
      for (const name of ${JSON.stringify(names)}) { const saved = await flow.deliverDownload(new Blob([new Uint8Array(200000)], {type: 'video/mp4'}), name, {ask: false, signal: new AbortController().signal}); out.push({name, saved: saved.name, fallback: saved.fallback}); }
      return JSON.stringify(out); })()`;
    const reply = await new Promise(resolve => {
      socket.onmessage = event => { const message = JSON.parse(event.data); if (message.id === 1) resolve(message.result.result.value); };
      socket.send(JSON.stringify({id: 1, method: 'Runtime.evaluate', params: {expression, awaitPromise: true}}));
    });
    const results = JSON.parse(reply);
    const files = fs.readdirSync(out, {recursive: true}).map(String).filter(name => name.endsWith('.mp4'));
    const ok = results.every(result => result.saved === result.name) && names.every(name => files.some(file => file.endsWith(name))) && files.length === names.length;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${mode}`, JSON.stringify({results, files}));
  } finally {
    browser.kill();
    await sleep(500);
  }
}
process.exit(failed ? 1 : 0);
