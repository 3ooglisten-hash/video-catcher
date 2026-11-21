// Real MSE appends, isolated-world module imports, downloads and popup warnings.
const {launchExtensionContext} = require('./runtime.cjs');
const fs = require('node:fs/promises'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');
let context;
const root = path.resolve('tests/fixtures/mp4/fmp4');
const server = http.createServer(async (req, res) => {
  if (['/init.mp4', '/part-000.m4s', '/part-001.m4s', '/part-002.m4s'].includes(req.url)) {
    res.setHeader('content-type', 'video/mp4'); res.end(await fs.readFile(path.join(root, req.url.slice(1)))); return;
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><title>MSE fixture</title><video muted controls></video>');
});
(async () => {
  await fs.mkdir('work', {recursive: true}); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context = await launchExtensionContext(await fs.mkdtemp(path.resolve('work/mse-profile-')), {headless: true, acceptDownloads: true});
  const source = await context.newPage(), ext = context.serviceWorkers()[0].url().replace(/background\.js$/, '');
  await source.goto(`http://127.0.0.1:${server.address().port}/`);
  await source.evaluate(async () => {
    const ms = window.fixtureSource = new MediaSource(); document.querySelector('video').src = URL.createObjectURL(ms);
    await new Promise(resolve => ms.addEventListener('sourceopen', resolve, {once: true}));
    const sb = window.fixtureBuffer = ms.addSourceBuffer('video/mp4; codecs="avc1.64000d, mp4a.40.2"');
    for (const name of ['init.mp4', 'part-000.m4s', 'part-001.m4s', 'part-002.m4s']) {
      const bytes = await (await fetch('/' + name)).arrayBuffer();
      await new Promise((resolve, reject) => { sb.addEventListener('updateend', resolve, {once: true}); sb.addEventListener('error', reject, {once: true}); sb.appendBuffer(bytes); });
    }
  });
  const helper = await context.newPage(); await helper.goto(ext + 'help.html');
  const tabId = await helper.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url).id, source.url());
  const listing = await helper.evaluate(tabId => chrome.runtime.sendMessage({type: 'MSE_LIST', tabId}), tabId);
  assert.equal(listing.ok, true); assert.equal(listing.captures.length, 1);
  const capture = listing.captures[0], selection = {frameId: capture.frameId, documentId: capture.documentId, captureId: capture.id};
  const waiting = source.waitForEvent('download');
  const reply = await helper.evaluate(({tabId, capture}) => chrome.runtime.sendMessage({type: 'MSE_SAVE', tabId, capture}), {tabId, capture: selection});
  assert.equal(reply.ok, true, JSON.stringify(reply)); assert.equal(reply.code, 'MSE_DOWNLOAD_REQUESTED');
  const download = await waiting; const output = path.resolve('work/mse-output.mp4'); await download.saveAs(output);
  const {Input, BufferSource, MP4, EncodedPacketSink} = await import('../extension/vendor/mediabunny-1.61.5.mjs');
  const input = new Input({source: new BufferSource(await fs.readFile(output)), formats: [MP4]});
  try {
    const tracks = await input.getTracks(); assert.equal(tracks.length, 2);
    for (const track of tracks) { let count = 0; for await (const packet of new EncodedPacketSink(track).packets()) { assert.ok(packet.data.length); count++; } assert.ok(count > 0); }
    assert.ok(Math.abs(await input.computeDuration() - 6) < 0.2);
  } finally { input.dispose(); }
  console.log('PASS: actual MSE recording saves a playable six-second MP4 with audio and video');
  await source.evaluate(async () => {
    const sb = fixtureBuffer; sb.changeType('video/mp4; codecs="avc1.64000d, mp4a.40.2"');
    for (const name of ['init.mp4', 'part-000.m4s']) {
      const bytes = await (await fetch('/' + name)).arrayBuffer();
      await new Promise((resolve, reject) => { sb.addEventListener('updateend', resolve, {once: true}); sb.addEventListener('error', reject, {once: true}); sb.appendBuffer(bytes); });
    }
  });
  const zipWaiting = source.waitForEvent('download');
  const zipReply = await helper.evaluate(({tabId, capture}) => chrome.runtime.sendMessage({type: 'MSE_SAVE', tabId, capture}), {tabId, capture: selection});
  assert.equal(zipReply.code, 'MSE_ARCHIVE_REQUESTED'); assert.equal(zipReply.tracks, 2);
  const zip = await zipWaiting; assert.match(zip.suggestedFilename(), /\.zip$/); const zipPath = path.resolve('work/mse-output.zip'); await zip.saveAs(zipPath);
  const bytes = await fs.readFile(zipPath); assert.equal(bytes.readUInt32LE(), 0x04034b50);
  for (const name of ['video-1.mp4', 'video-2.mp4', 'README.txt']) assert.ok(bytes.includes(Buffer.from(name)));
  console.log('PASS: quality changes request one ZIP containing every generation');
  const popup = await context.newPage(); await popup.setViewportSize({width: 410, height: 720});
  // This tab is the panel fixture, not the browser action popup. Its real
  // controller would inspect the active extension tab and asynchronously clear
  // our supplied source's rows. Test the panel with one owner and real messaging.
  await popup.route(ext + 'popup.js', route => route.fulfill({contentType: 'text/javascript', body: ''}));
  await popup.goto(ext + 'popup.html');
  await popup.evaluate(async tabId => {
    const {MsePanel} = await import('./popup/mse-panel.mjs');
    window.fixturePanel = new MsePanel({tab: {id: tabId}, setStatus: text => { document.getElementById('status').textContent = text; }});
    await fixturePanel.update(true);
  }, tabId);
  assert.match(await popup.locator('.mse-warning').textContent(), /ZIP/);
  assert.equal(await popup.locator('.mse-warning').isVisible(), true);
  assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await popup.screenshot({path: path.resolve('work/mse-panel.png'), fullPage: true});
  await popup.getByRole('button', {name: '기록 지우기', exact: true}).click();
  await popup.waitForFunction(() => document.getElementById('status').textContent.includes('기록을 지웠습니다'));
  const cleared = await source.evaluate(() => __videoCatcherMSE.list()[0]);
  assert.ok(cleared.bytes < capture.bytes); assert.equal(cleared.tracks[0].generations, 1);
  console.log('PASS: popup warnings are visible, fit at 410px, and clear releases recorded media');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => { await context?.close(); await new Promise(resolve => server.close(resolve)); });
