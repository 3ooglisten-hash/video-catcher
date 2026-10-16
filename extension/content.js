(() => {
  if (globalThis.__videoCatcher) { globalThis.__videoCatcher(); return; }
  let timer, previous = '', stopped = false;
  const resources = globalThis.__videoCatcherResourceURLs ||= new Set();
  const encryptedVideos = globalThis.__videoCatcherEncryptedVideos ||= new WeakSet();
  const observedRoots = new WeakSet();
  const requestHistory = globalThis.__videoCatcherRequestHistory ||= new Map();
  function remember(url, type) {
    if (['fetch','xmlhttprequest'].includes(type)) {
      requestHistory.set(url.split('#')[0],type);
      if (requestHistory.size > 200) requestHistory.delete(requestHistory.keys().next().value);
    }
    if (/\.(m3u8?|mpd|mp4|webm|mov|m4v|ogv)(?:[?#]|$)/i.test(url)) {
      resources.add(url.split('#')[0]);
      if (resources.size > 200) resources.delete(resources.values().next().value);
    }
  }
  function scan() {
    if (stopped) return;
    const items = [];
    const pageTitle = globalThis.__videoCatcherReadTitle?.() || {value:document.title,rank:10};
    const media = globalThis.__videoCatcherInspectMedia();
    const blob = media.blobPlayers > 0, encrypted = media.players.some(video => video.encrypted);
    for (const video of media.players) {
      if (/^https?:/i.test(video.url)) items.push({...video,source:'player',title:pageTitle.value});
    }
    for (const hint of media.playlistHints) items.push({...hint,source:'resource',title:pageTitle.value});
    observer.disconnect();
    for (const root of globalThis.__videoCatcherMediaRoots) observeRoot(root);
    for (const url of [...resources].reverse()) if (!items.some(v => v.url === url)) items.push({url, source: 'resource'});
    const message = {type: 'DETECTED', items: items.slice(0, 60), blob, encrypted, pageTitle,
      detection:{videoCount:media.videoCount,playingCount:media.playingCount,blobPlayers:media.blobPlayers,
        configuredPlayers:media.configuredPlayers,requestCount:media.requestCount,playlistHints:media.playlistHints.length}};
    const fingerprint = JSON.stringify(message);
    if (previous === fingerprint) return;
    previous = fingerprint;
    chrome.runtime.sendMessage(message).catch(() => { stopped = true; observer.disconnect(); performanceObserver?.disconnect(); });
  }
  function schedule() { if (!timer) timer = setTimeout(() => {timer=null;scan();},350); }
  globalThis.__videoCatcher = () => { previous = ''; scan(); };
  for (const entry of performance.getEntriesByType('resource')) remember(entry.name,entry.initiatorType);
  let performanceObserver;
  try {
    performanceObserver = new PerformanceObserver(list => { for (const entry of list.getEntries()) remember(entry.name,entry.initiatorType); schedule(); });
    performanceObserver.observe({type: 'resource', buffered: true});
  } catch {}
  const observer = new MutationObserver(records => {
    if (records.some(r => r.type === 'attributes' || [...r.addedNodes, ...r.removedNodes].some(n => n.nodeType === 1))) schedule();
  });
  function observeRoot(root) {
    observer.observe(root, {subtree:true,childList:true,attributes:true,attributeFilter:['src']});
    if (observedRoots.has(root)) return;
    observedRoots.add(root);
    for (const type of ['play','pause','loadedmetadata','emptied','ended','encrypted']) {
      root.addEventListener(type, event => {
        if (event.target instanceof HTMLVideoElement) {
          if (type === 'encrypted') encryptedVideos.add(event.target);
          schedule();
        }
      }, true);
    }
  }
  scan();
})();
