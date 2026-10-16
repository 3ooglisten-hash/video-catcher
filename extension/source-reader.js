// Also imported by the worker: the function is self-contained so scripting can
// serialize it into a document's isolated world without running website code.
globalThis.__videoCatcherInspectMedia = function inspectMediaSource(rootURL = '') {
  globalThis.__videoCatcherInspectMedia = inspectMediaSource;
  const history = globalThis.__videoCatcherResourceURLs ||= new Set();
  const normalize = value => typeof value === 'string' ? value.split('#')[0] : '';
  const remember = value => {
    const url = normalize(value);
    if (!/^https?:/i.test(url)) return;
    history.delete(url); history.add(url);
    if (history.size > 200) history.delete(history.values().next().value);
  };
  const same = value => !!rootURL && normalize(value) === normalize(rootURL);
  const timing = performance.getEntriesByType('resource');
  const requestHistory = globalThis.__videoCatcherRequestHistory ||= new Map();
  for (const entry of timing) {
    if (!['fetch','xmlhttprequest'].includes(entry.initiatorType)) continue;
    requestHistory.set(normalize(entry.name),entry.initiatorType);
    if (requestHistory.size > 200) requestHistory.delete(requestHistory.keys().next().value);
  }
  const timingMatch = timing.some(entry => same(entry.name));
  const historyMatch = history.has(normalize(rootURL));
  for (const entry of timing) {
    if (same(entry.name) || /\.(m3u8?|mpd|mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(entry.name)) remember(entry.name);
  }
  const roots = [document], players = [], matched = [];
  const playlistHints = [];
  let configuredPlayers = 0;
  let shadowCount = 0, blobPlayers = 0;
  for (let index = 0; index < roots.length; index++) {
    const root = roots[index];
    for (const element of root.querySelectorAll('*')) {
      let shadow = element.shadowRoot;
      try { shadow ||= globalThis.chrome?.dom?.openOrClosedShadowRoot(element); } catch {}
      if (shadow) { roots.push(shadow); shadowCount++; }
    }
    for (const video of root.querySelectorAll('video')) {
      const urls = [video.currentSrc, video.src, ...Array.from(video.querySelectorAll('source'), node => node.src)].filter(Boolean);
      const playing = !video.paused && !video.ended;
      const encrypted = !!video.mediaKeys || !!globalThis.__videoCatcherEncryptedVideos?.has(video);
      const current = normalize(urls[0]);
      if (current.startsWith('blob:')) blobPlayers++;
      for (const url of urls) remember(url);
      if (urls.some(same)) matched.push({playing});
      players.push({url:current, playing, encrypted, width:video.videoWidth, height:video.videoHeight,
        duration:Number.isFinite(video.duration) ? video.duration : 0});
    }
  }
  // Some HLS players deliberately use a non-media suffix (e.g. playlist.html).
  // Read declarative player metadata, then match ONLY URLs actually requested
  // by this document. Never synthesize CDN addresses or treat all HTML as HLS.
  for (const root of roots) for (const node of root.querySelectorAll('script[type="application/json"]')) {
    if (!node.textContent || node.textContent.length > 65536) continue;
    let config; try {config=JSON.parse(node.textContent);} catch {continue;}
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(config?.streamId || '') ||
        !Array.isArray(config.cdnHosts) || !config.cdnHosts.length || config.cdnHosts.length > 50 ||
        !/^[a-z0-9]{1,10}$/i.test(config.playlistExt || '')) continue;
    const hosts=new Set(config.cdnHosts.filter(host=>typeof host==='string' && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)).map(host=>host.toLowerCase()));
    if (!hosts.size) continue;
    configuredPlayers++;
    const directory=`/${config.streamId}/`,suffix=`.${config.playlistExt.toLowerCase()}`;
    for (const [value] of requestHistory) {
      let url; try {url=new URL(value);} catch {continue;}
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password || !hosts.has(url.host.toLowerCase()) ||
          !url.pathname.includes(directory) || !url.pathname.toLowerCase().endsWith(suffix) ||
          !/^(?:playlist|master|index)\./i.test(url.pathname.split('/').pop())) continue;
      if (!playlistHints.some(item=>item.url===url.href)) playlistHints.push({url:url.href,mime:'application/vnd.apple.mpegurl',discovery:'player-config-request'});
      remember(url.href);
    }
  }
  const hintMatch=playlistHints.some(item=>same(item.url));
  // DOM nodes stay in the isolated world; only the plain result is returned to
  // the worker. Content observers use these roots for shadow-player events.
  globalThis.__videoCatcherMediaRoots = roots;
  return {known:matched.length > 0 || timingMatch || historyMatch || hintMatch, player:matched.length > 0,
    playing:matched.some(video => video.playing), documentURL:location.href, players,
    evidence:matched.length ? 'player' : hintMatch ? 'player-config-request' : timingMatch ? 'resource-timing' : historyMatch ? 'resource-history' : 'none',
    playlistHints:playlistHints.slice(0,30),configuredPlayers,requestCount:requestHistory.size,
    videoCount:players.length, playingCount:players.filter(video => video.playing).length, blobPlayers, shadowCount};
};
