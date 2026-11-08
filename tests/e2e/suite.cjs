// End-to-end suite: real extension in Chromium, driven over CDP.
const {chromium} = require('playwright');
const {execSync, spawn} = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');

const ROOT = path.resolve(__dirname, '../..');
const EXT = path.join(__dirname, '.extension-e2e');
const CHROME = process.env.CHROME_PATH || require('playwright').chromium.executablePath();
let ID = '';
const BASE = 'http://localhost:8766/tests/e2e/media/';
const results = [];
const ok = (name, pass, detail = '') => { results.push({name, pass, detail}); console.log(`${pass ? 'PASS' : 'FAIL'} ${name} ${detail}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const probe = file => {
  try { return execSync(`ffprobe -v error -show_entries stream=codec_type -show_entries format=duration -of compact "${file}"`).toString(); }
  catch (e) { return 'ffprobe error ' + e.message.slice(0, 80); }
};
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vcs-'));
  const downloadDir = path.join(profile, 'downloads');
  fs.mkdirSync(path.join(profile, 'Default'), {recursive: true});
  fs.mkdirSync(downloadDir);
  fs.writeFileSync(path.join(profile, 'Default/Preferences'), JSON.stringify({
    download: {default_directory: downloadDir, prompt_for_download: false}
  }));
  const chrome = spawn(CHROME, ['--headless', '--no-sandbox', '--remote-debugging-port=9334',
    `--user-data-dir=${profile}`, `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', 'about:blank'],
  {env: {...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8'}, stdio: 'ignore'});
  await sleep(2500);
  const browser = await chromium.connectOverCDP('http://localhost:9334');
  const ctx = browser.contexts()[0];
  // connectOverCDP installs Playwright's GUID-based download interception.
  // Restore native download behavior so we verify the extension's real paths.
  const downloadSession = await browser.newBrowserCDPSession();
  await downloadSession.send('Browser.setDownloadBehavior', {behavior: 'default'});
  await downloadSession.detach();
  // Unpacked extension id: SHA-256 of the absolute path, first 32 hex digits mapped to a–p.
  ID = crypto.createHash('sha256').update(fs.realpathSync(EXT)).digest('hex').slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  const errors = [];
  const open = async url => {
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(`${url.split('/').pop()}: ${e.message}`));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`${url.split('/').pop()}: ${m.text().slice(0, 200)}`); });
    await page.goto(url);
    return page;
  };
  const control = await open(`chrome-extension://${ID}/recent.html`);
  const downloads = () => control.evaluate(async () => (await chrome.downloads.search({orderBy: ['-startTime']})).map(i => ({id: i.id, file: i.filename, state: i.state, bytes: i.totalBytes, name: decodeURIComponent((i.finalUrl || '').split('/').pop())})));
  const latestDownload = async () => (await downloads())[0];
  const seed = (kind, url, extra = {}) => control.evaluate(async ([kind, url, extra]) => {
    const jobId = crypto.randomUUID();
    await chrome.storage.session.set({['job:' + jobId]: {kind, url, mime: '', requestContext: null, sourceDocument: null, allowedOrigins: [new URL(url).origin],
      httpAllowed: false, networkAcknowledged: false, version: chrome.runtime.getManifest().version, title: '테스트 영상 ' + kind, created: Date.now(), ...extra}});
    return jobId;
  }, [kind, url, extra]);
  const state = page => page.evaluate(() => ({
    state: document.querySelector('#task-state').dataset.state, status: document.querySelector('#status').textContent,
    title: document.title, name: document.querySelector('#completed-name')?.textContent,
    inspection: document.querySelector('#inspection-title')?.textContent, spool: document.querySelector('#spool-note')?.hidden === false ? document.querySelector('#spool-note').textContent : ''
  }));
  const settle = async page => {
    await page.waitForFunction(() => ['complete', 'warning', 'error', 'canceled', 'reconnect'].includes(document.querySelector('#task-state').dataset.state) && document.querySelector('#cancel').hidden, null, {timeout: 90000});
    return state(page);
  };
  // 1.23: the setting lives inside the "저장 위치·저장 방식" details; subtitles
  // follow the video by default, which the download assertions do not expect.
  const setAsk = (page, ask) => page.evaluate(ask => {
    const box = document.querySelector('#ask-location'); box.checked = ask; box.dispatchEvent(new Event('change'));
    const subs = document.querySelector('#subtitle-with-video'); if (subs) subs.checked = false;
  }, ask);
  const prepare = async (kind, url, {ask = false} = {}) => {
    const jobId = await seed(kind, url);
    const page = await open(`chrome-extension://${ID}/${kind}.html#${jobId}`);
    await page.check('#privacy-ack');
    if (await page.isVisible('#allow-http')) await page.check('#allow-http');
    await page.click('#privacy-continue');
    await page.waitForFunction(() => !document.querySelector('#start').disabled, null, {timeout: 20000});
    await setAsk(page, ask);
    return page;
  };

  // 0. Pages load without errors.
  for (const file of ['popup.html', 'help.html']) { const p = await open(`chrome-extension://${ID}/${file}`); await sleep(700); await p.close(); }

  // 1. HLS TS -> MP4
  {
    const page = await prepare('hls', BASE + 'ts/index.m3u8');
    await page.click('#start');
    const s = await settle(page);
    const d = await latestDownload();
    const info = probe(d.file);
    ok('hls-ts-mp4', s.state === 'complete' && /video/.test(info) && /audio/.test(info) && /duration=24\.0/.test(info), `${s.state} | ${s.title} | ${info.replace(/\n/g, ' ')}`);
    ok('tab-title', /^✓ 저장 완료/.test(s.title), s.title);
    ok('no-ask-subfolder', path.basename(path.dirname(d.file)) === '영상 담기', JSON.stringify(d).slice(0, 160));
    await page.close();
  }
  // 2. Separate audio + audio select + subtitles
  {
    const page = await prepare('hls', BASE + 'sep/master-subs.m3u8');
    const ui = await page.evaluate(() => ({audio: !document.querySelector('#audio-field').hidden, options: document.querySelector('#audio-track').options.length,
      subs: !document.querySelector('#subtitle-field').hidden, original: document.querySelector('#original').disabled, summary: document.querySelector('#summary').textContent}));
    ok('sep-ui', ui.audio && ui.options === 2 && ui.subs && ui.original, JSON.stringify(ui));
    await page.click('#start');
    const s = await settle(page);
    const d = await latestDownload();
    const info = probe(d.file);
    ok('sep-audio-merge', s.state === 'complete' && /video/.test(info) && /audio/.test(info), `${s.state} | ${info.replace(/\n/g, ' ')}`);
    await page.click('#show-settings');
    await page.click('#subtitle-save');
    await page.waitForFunction(() => /저장했습니다|취소|\(/.test(document.querySelector('#subtitle-status').textContent), null, {timeout: 20000});
    const subStatus = await page.textContent('#subtitle-status');
    const sd = await latestDownload();
    const srt = fs.existsSync(sd.file) ? fs.readFileSync(sd.file, 'utf8') : '';
    ok('subtitles-srt', /자막 6개 문장/.test(subStatus) && /00:00:00,500 --> 00:00:02,500\n자막 0번 문장/.test(srt), subStatus + ' | ' + srt.slice(0, 60).replace(/\n/g, '⏎'));
    await page.close();
  }
  // 3. Partial range
  {
    const page = await prepare('hls', BASE + 'fmp4/index.m3u8');
    await page.click('#range-details summary');
    await page.fill('#range-start', '0:05');
    await page.fill('#range-end', '0:13');
    const note = await page.textContent('#range-note');
    const preview = await page.textContent('#filename-preview');
    await page.click('#start');
    const s = await settle(page);
    const d = await latestDownload();
    const info = probe(d.file);
    ok('range-save', s.state === 'complete' && /duration=12\.0/.test(info) && /0-04~0-16/.test(preview), `${note} | ${preview} | ${info.replace(/\n/g, ' ')}`);
    await page.click('#show-settings');
    await page.fill('#range-start', '9:99x');
    ok('range-invalid', /분:초/.test(await page.textContent('#range-note')), await page.textContent('#range-note'));
    await page.close();
  }
  // 4. Original TS + 5. AES
  {
    const page = await prepare('hls', BASE + 'ts/index.m3u8');
    await page.click('#save-method summary');
    await page.click('#original');
    const s = await settle(page);
    const d = await latestDownload();
    const expected = Buffer.concat([0, 1, 2, 3, 4, 5].map(i => fs.readFileSync(path.join(__dirname, `media/ts/seg00${i}.ts`))));
    ok('original-ts', s.state === 'complete' && fs.readFileSync(d.file).equals(expected), `${s.state} ${d.bytes}/${expected.length}`);
    await page.close();
    const aes = await prepare('hls', BASE + 'aes/index.m3u8');
    await aes.click('#start');
    const a = await settle(aes);
    ok('aes-mp4', a.state === 'complete' && /passed|완료/.test(a.inspection || ''), `${a.state} | ${a.inspection}`);
    await aes.close();
  }
  // 6. HLS resume after a hard failure (404 on segment 4)
  {
    const page = await prepare('hls', 'http://localhost:8766/flakyseg/tests/e2e/media/ts/index.m3u8');
    await page.click('#start');
    const first = await settle(page);
    ok('resume-fail-keeps', first.state === 'error' && /3개 구간/.test(first.spool), `${first.state} | ${first.spool}`);
    await page.click('#start');
    const second = await settle(page);
    ok('resume-continues', second.state === 'complete' && /이어받기로 3개 구간 재사용/.test(second.status), second.status);
    await page.close();
  }
  // 7. Resume across tabs: fail, close tab, open a new save tab for the same video
  {
    const url = 'http://localhost:8766/flakyseg/tests/e2e/media/fmp4/index.m3u8';
    const page = await prepare('hls', url);
    // seg003.m4s is not targeted by the 404 route; cancel mid-way instead.
    await page.evaluate(() => { const orig = window.__page.activeFetch; let n = 0; const wrapped = async (u, o) => { if (/seg004/.test(u) && n++ === 0) return new Response('x', {status: 404}); return orig(u, o); }; Object.assign(wrapped, orig); window.__page.activeFetch = wrapped; });
    await page.click('#start');
    const first = await settle(page);
    await page.close();
    const again = await prepare('hls', url);
    await again.waitForFunction(() => !document.querySelector('#spool-note').hidden, null, {timeout: 5000}).catch(() => {});
    const note = await again.evaluate(() => document.querySelector('#spool-note').hidden ? '' : document.querySelector('#spool-note').textContent);
    await again.click('#start');
    const s = await settle(again);
    ok('resume-new-tab', first.state === 'error' && /이전에 받은/.test(note) && /이어받기로/.test(s.status), `${first.state} | ${note} | ${s.status}`);
    await again.close();
  }
  // 8. Location dialog canceled -> [저장 위치 다시 선택]
  {
    const page = await prepare('hls', BASE + 'ts/index.m3u8');
    await page.evaluate(() => { const real = chrome.downloads.download; let first = true; chrome.downloads.download = async options => { if (first) { first = false; throw new Error('Download canceled by the user (USER_CANCELED)'); } return real.call(chrome.downloads, options); }; });
    await page.click('#start');
    const s = await settle(page);
    const resave = await page.isVisible('#resave');
    await page.click('#resave');
    const r = await settle(page);
    const d = await latestDownload();
    ok('resave-after-cancel', s.state === 'canceled' && resave && r.state === 'complete' && /duration=24/.test(probe(d.file)), `${s.status} | ${r.status}`);
    await page.close();
  }
  // 9. Ordinary file + 10. flaky file auto-resume
  {
    const source = sha(path.join(__dirname, 'media/big.mp4'));
    const page = await prepare('file', BASE + 'big.mp4');
    await page.click('#start');
    const s = await settle(page);
    const d = await latestDownload();
    ok('file-save', s.state === 'complete' && sha(d.file) === source, `${s.status}`);
    await page.close();
    const flaky = await prepare('file', 'http://localhost:8766/flaky/tests/e2e/media/big.mp4');
    await flaky.click('#start');
    const f = await settle(flaky);
    const fd = await latestDownload();
    ok('file-auto-resume', f.state === 'complete' && sha(fd.file) === source && /자동으로 이어받음/.test(f.status), f.status);
    await flaky.close();
  }
  // 11. Queue: detect media on a real page, add 2 items, wait for both
  {
    const video = await open('http://localhost:8766/tests/e2e/videopage.html');
    await sleep(2500);
    const before = (await downloads()).length;
    const added = await control.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url: 'http://localhost:8766/tests/e2e/videopage.html'});
      await chrome.runtime.sendMessage({type: 'SCAN', tabId: tab.id});
      const list = await chrome.runtime.sendMessage({type: 'LIST', tabId: tab.id});
      const needConsent = await chrome.runtime.sendMessage({type: 'QUEUE_ADD', tabId: tab.id, id: list.items[0].id});
      await chrome.runtime.sendMessage({type: 'QUEUE_CONSENT'});
      const picks = [list.items.find(i => i.kind === 'file'), list.items.find(i => i.kind === 'hls' && /ts\/index/.test(i.url))].filter(Boolean);
      const replies = [];
      for (const item of picks) replies.push(await chrome.runtime.sendMessage({type: 'QUEUE_ADD', tabId: tab.id, id: item.id}));
      const dup = await chrome.runtime.sendMessage({type: 'QUEUE_ADD', tabId: tab.id, id: picks[0].id});
      return {kinds: list.items.map(i => i.kind), consent: needConsent.code, replies, dup: dup.error || dup.code};
    });
    let queue;
    for (let i = 0; i < 60; i++) {
      queue = (await control.evaluate(() => chrome.runtime.sendMessage({type: 'QUEUE_LIST'}))).queue;
      if (queue.items.length && queue.items.every(item => ['done', 'warning', 'failed'].includes(item.status))) break;
      await sleep(1000);
    }
    const after = (await downloads()).length;
    ok('queue', added.consent === 'QUEUE_CONSENT_REQUIRED' && queue.items.length === 2 && queue.items.every(item => item.status === 'done') && after - before === 2 && /이미/.test(added.dup || ''),
      JSON.stringify({added, statuses: queue.items.map(i => i.status + ':' + (i.code || '')), downloads: after - before}));
    // Navigating the source tab (real navigation) must not break queued header context; SPA hash change keeps binding
    await video.close();
  }
  // 13. Original-page route (page transfer) + 14. SPA navigation keeps the binding
  {
    const video = await open('http://localhost:8766/tests/e2e/videopage.html');
    await sleep(2500);
    const before = new Set(ctx.pages());
    const opened = await control.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url: 'http://localhost:8766/tests/e2e/videopage.html'});
      await chrome.runtime.sendMessage({type: 'SCAN', tabId: tab.id});
      const list = await chrome.runtime.sendMessage({type: 'LIST', tabId: tab.id});
      const item = list.items.find(i => i.kind === 'hls' && /ts\/index/.test(i.url));
      return {tabId: tab.id, reply: await chrome.runtime.sendMessage({type: 'OPEN_HLS', tabId: tab.id, id: item.id})};
    });
    await sleep(1500);
    const save = ctx.pages().find(p => !before.has(p) && /hls\.html#/.test(p.url()));
    save.on('pageerror', e => errors.push('orig: ' + e.message));
    await save.check('#privacy-ack'); await save.check('#allow-http'); await save.click('#privacy-continue');
    await save.waitForFunction(() => !document.querySelector('#start').disabled, null, {timeout: 20000});
    await setAsk(save, false);
    const jobId = save.url().split('#')[1];
    const job = () => control.evaluate(async id => { const j = (await chrome.storage.session.get('job:' + id))['job:' + id]; return {source: !!j?.sourceDocument, url: j?.sourcePageURL}; }, jobId);
    await video.evaluate(() => history.pushState({}, '', '?t=30'));
    await sleep(1200);
    const afterPush = await job();
    await video.evaluate(() => { location.hash = 'chapter2'; });
    await sleep(1200);
    const afterHash = await job();
    ok('spa-keeps-binding', afterPush.source && afterHash.source && /t=30/.test(afterPush.url), JSON.stringify({afterPush, afterHash}));
    await save.evaluate(() => { window.__page.requestMode = 'original-page'; });
    await save.click('#start');
    const s = await settle(save);
    const d = await latestDownload();
    ok('original-page-route', s.state === 'complete' && /duration=24/.test(probe(d.file)), s.status);
    await video.goto('http://localhost:8766/tests/e2e/videopage.html?next=1');
    await sleep(1500);
    const afterNav = await job();
    ok('real-navigation-unbinds', !afterNav.source, JSON.stringify(afterNav));
    await video.close(); await save.close();
  }
  // 15. Ordinary files behind a redirect (the page's own player followed it)
  {
    const video = await open('http://localhost:8766/tests/e2e/videopage-redirect.html');
    await sleep(3000);
    const listed = await control.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url: 'http://localhost:8766/tests/e2e/videopage-redirect.html'});
      await chrome.runtime.sendMessage({type: 'SCAN', tabId: tab.id});
      const list = await chrome.runtime.sendMessage({type: 'LIST', tabId: tab.id});
      return {tabId: tab.id, items: list.items.map(i => ({id: i.id, kind: i.kind, url: i.url, redirectTo: i.redirectTo || ''}))};
    });
    for (const [name, pattern] of [['file-redirect-same-origin', /redir302\/.*src\.mp4/], ['file-redirect-cross-origin', /redirx\/.*big\.mp4/]]) {
      const item = listed.items.find(i => i.kind === 'file' && pattern.test(i.url));
      if (!item) { ok(name, false, 'source item not detected ' + JSON.stringify(listed.items)); continue; }
      const before = new Set(ctx.pages());
      await control.evaluate(async ([tabId, id]) => chrome.runtime.sendMessage({type: 'DOWNLOAD', tabId, id}), [listed.tabId, item.id]);
      await sleep(1500);
      const save = ctx.pages().find(p => !before.has(p) && /file\.html#/.test(p.url()));
      await save.check('#privacy-ack');
      if (await save.isVisible('#allow-http')) await save.check('#allow-http');
      await save.click('#privacy-continue');
      await save.waitForFunction(() => !document.querySelector('#start').disabled, null, {timeout: 20000});
      await setAsk(save, false);
      await save.click('#start');
      const s = await settle(save);
      ok(name, s.state === 'complete', `${s.state} | ${s.status} | redirectTo=${item.redirectTo}`);
      await save.close();
    }
    await video.close();
  }
  // 16. Redirect only for the extension's own request: same server continues
  //     automatically, another server waits for approval.
  {
    const video = await open('http://localhost:8766/tests/e2e/videopage-ownredirect.html');
    await sleep(3000);
    const listed = await control.evaluate(async () => {
      const [tab] = await chrome.tabs.query({url: 'http://localhost:8766/tests/e2e/videopage-ownredirect.html'});
      await chrome.runtime.sendMessage({type: 'SCAN', tabId: tab.id});
      const list = await chrome.runtime.sendMessage({type: 'LIST', tabId: tab.id});
      return {tabId: tab.id, items: list.items.map(i => ({id: i.id, kind: i.kind, url: i.url, redirectTo: i.redirectTo || ''}))};
    });
    for (const [name, pattern, approve] of [['own-redirect-same-server', /redirext\/.*src\.mp4/, false], ['own-redirect-other-server-approval', /redirextx\/.*src\.mp4/, true]]) {
      const item = listed.items.find(i => i.kind === 'file' && pattern.test(i.url));
      if (!item) { ok(name, false, 'source item not detected ' + JSON.stringify(listed.items)); continue; }
      const before = new Set(ctx.pages());
      await control.evaluate(async ([tabId, id]) => chrome.runtime.sendMessage({type: 'DOWNLOAD', tabId, id}), [listed.tabId, item.id]);
      await sleep(1500);
      const save = ctx.pages().find(p => !before.has(p) && /file\.html#/.test(p.url()));
      await save.check('#privacy-ack');
      if (await save.isVisible('#allow-http')) await save.check('#allow-http');
      await save.click('#privacy-continue');
      await save.waitForFunction(() => !document.querySelector('#start').disabled, null, {timeout: 20000});
      await setAsk(save, false);
      await save.click('#start');
      let host = '';
      if (approve) {
        await save.waitForSelector('#redirect-approval:not([hidden])', {timeout: 20000});
        host = await save.textContent('#redirect-host');
        await save.click('#redirect-follow');
      } else {
        // REQUEST_REDIRECT_BLOCKED is an intermediate state while the page
        // validates the same-origin target and automatically starts again.
        await save.waitForFunction(() => document.querySelector('#task-state').dataset.state === 'complete', null, {timeout: 30000});
      }
      const s = await settle(save);
      ok(name, s.state === 'complete' && (!approve || host === '127.0.0.1:8767'), `${s.state} | ${s.status} | host=${host} | redirectTo=${item.redirectTo}`);
      await save.close();
    }
    await video.close();
  }
  // 17. 1.23 UX: one-time consent skips the notice for HTTPS jobs, completion
  //     folds the settings, errors offer the source tab.
  {
    const jobId = await seed('hls', 'https://localhost:9/never/index.m3u8');
    const page = await open(`chrome-extension://${ID}/hls.html#${jobId}`);
    await sleep(1500);
    const gateHidden = await page.evaluate(() => document.querySelector('#privacy-gate').hidden);
    ok('consent-remembered', gateHidden, `privacy gate hidden=${gateHidden}`);
    await page.close();
    const done = await prepare('hls', BASE + 'ts/index.m3u8');
    await done.click('#start');
    await settle(done);
    const folded = await done.evaluate(() => ({done: document.querySelector('main').hasAttribute('data-done'), settings: getComputedStyle(document.querySelector('.save-settings')).display, focus: document.activeElement?.id}));
    await done.click('#show-settings');
    const unfolded = await done.evaluate(() => getComputedStyle(document.querySelector('.save-settings')).display);
    ok('completion-focus', folded.done && folded.settings === 'none' && folded.focus === 'completed-name' && unfolded !== 'none', JSON.stringify({folded, unfolded}));
    await done.close();
  }
  // 12. Recent page lists saves and spool usage
  {
    await control.reload();
    await sleep(800);
    const rows = await control.$$eval('#recent-list li', items => items.length);
    const spool = await control.textContent('#spool-summary');
    ok('recent-page', rows > 0 && /보관/.test(spool), `${rows} rows | ${spool}`);
  }

  ok('no-page-errors', errors.length === 0, errors.slice(0, 5).join(' || '));
  console.log(`\n${results.filter(r => r.pass).length}/${results.length} passed`);
  fs.writeFileSync(path.join(__dirname, 'suite-results.json'), JSON.stringify(results, null, 1));
  await browser.close().catch(() => {});
  chrome.kill();
  process.exit(results.some(result => !result.pass) ? 1 : 0);
})().catch(e => { console.error('SUITE ERROR', e); process.exit(1); });
