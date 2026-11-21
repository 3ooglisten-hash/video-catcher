import {readPlayerKeyForJob,checkPlayerKeysForJob} from './player-key.mjs';
import {httpURL, classify, totalSize} from './media.mjs';
import {captureContext, contextHeaders, exactURLPattern} from './request-context.mjs';
import {pageTransfer} from './page-transfer.mjs';
import {assertRequestTarget} from './network-security.mjs';
import {resolveSource,sourceTarget,sourceErrorCode,findCurrentSources} from './source-routing.mjs';
import './title-reader.js';
import {NOTICE_TRACKED,versionLess} from './settings.mjs';
import {createInferenceTracker} from './playlist-inference.mjs';
import {listCaptures,saveCapture,clearCapture} from './mse-routing.mjs';

// One-time notice for people who used a version before browser-tracked saving
// (1.21.0): the completion card explains that [폴더 열기] now opens the exact
// folder. New installs never knew the old behavior and do not see it.
chrome.runtime.onInstalled.addListener(details=>{
  if(details.reason==='update' && details.previousVersion && versionLess(details.previousVersion,'1.21.0'))
    chrome.storage.local.set({[NOTICE_TRACKED]:true}).catch(()=>{});
});

const queues = new Map();

// ---- Download names ------------------------------------------------------
// When any other extension registers downloads.onDeterminingFilename, Chrome
// drops the `filename` given to downloads.download() and names our blob
// download after its UUID. Re-suggest the intended name for our own
// downloads only; every other download is left untouched.
const downloadNames = new Map();
const DOWNLOAD_NAME_TTL = 10 * 60 * 1000;
function rememberDownloadName(url, filename, conflictAction) {
  const now = Date.now();
  for (const [key, value] of downloadNames) if (now - value.created > DOWNLOAD_NAME_TTL) downloadNames.delete(key);
  while (downloadNames.size > 50) downloadNames.delete(downloadNames.keys().next().value);
  const entry = {filename, conflictAction: ['uniquify', 'overwrite', 'prompt'].includes(conflictAction) ? conflictAction : 'uniquify', created: now};
  downloadNames.set(url, entry);
  return chrome.storage.session.set({['download-name:' + url]: entry}).catch(() => {});
}
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId !== chrome.runtime.id) { suggest(); return; }
  const url = item.url || item.finalUrl || '';
  const apply = entry => {
    downloadNames.delete(url);
    chrome.storage.session.remove('download-name:' + url).catch(() => {});
    if (entry?.filename && Date.now() - entry.created <= DOWNLOAD_NAME_TTL) suggest({filename: entry.filename, conflictAction: entry.conflictAction});
    else suggest();
  };
  const cached = downloadNames.get(url);
  if (cached) { apply(cached); return; }
  // The worker may have restarted since the name was registered.
  chrome.storage.session.get('download-name:' + url).then(stored => apply(stored['download-name:' + url]), () => suggest());
  return true;
});
const keyOperations = new Map();
function cancelKeyOperations(tabId){for(const operation of keyOperations.values())if(operation.tabId===tabId || operation.sourceTabId===tabId)operation.controller.abort();}
chrome.tabs.onRemoved.addListener(cancelKeyOperations);
const requests = new Map();
const recentContexts = new Map();
const redirects = new Map();
const contextKey = (tabId,documentId,frameId,url) => `${tabId}:${documentId || `frame-${frameId}`}:${httpURL(url)}`;
const redirectKey = (tabId,url) => `${tabId}:${url}`;
function forgetContexts(tabId) {for (const [key,value] of recentContexts) if (value.tabId===tabId) recentContexts.delete(key);}
function forgetRedirects(tabId) {for (const [key,value] of redirects) if (value.tabId===tabId) redirects.delete(key);}
function trimRecentContexts(now=Date.now()){
  for(const [key,value] of recentContexts)if(now-(value.created || 0)>15*60*1000)recentContexts.delete(key);
  while(recentContexts.size>400)recentContexts.delete(recentContexts.keys().next().value);
  for(const [key,value] of redirects)if(now-(value.created || 0)>15*60*1000)redirects.delete(key);
  while(redirects.size>400)redirects.delete(redirects.keys().next().value);
}
// Resolve a redirect chain to the final target. The page player already
// followed these hops, so the target is an observed address, not a guess.
function finalRedirect(tabId,url){
  let current=url;
  for(let depth=0;depth<8;depth++){
    const next=redirects.get(redirectKey(tabId,current))?.to;
    if(!next || next===current)return current!==url?current:'';
    current=next;
  }
  return '';
}
const sourceStarts = new Map();
const key = id => `tab:${id}`;
const empty = () => ({items: [], frames: {}, updated: Date.now()});
async function getState(id){
  const state=(await chrome.storage.session.get(key(id)))[key(id)] || empty(),cutoff=Date.now()-60*60*1000;
  const items=state.items.filter(item=>Number.isFinite(item.lastSeen) && item.lastSeen>=cutoff);
  if(items.length!==state.items.length){state.items=items;state.updated=Date.now();await chrome.storage.session.set({[key(id)]:state});
    await chrome.action.setBadgeText({tabId:id,text:items.length?String(items.length):''}).catch(()=>{});}
  return state;
}
const titleCandidate = value => ({value:typeof value?.value === 'string' ? value.value.trim().slice(0,300) : '',rank:[10,50,70,80,90].includes(value?.rank) ? value.rank : 10});
function videoTitle(state,item,fallback='') {
  const main = titleCandidate(state.frames?.['0']?.title);
  const source = titleCandidate(state.frames?.[String(item.sourceDocument?.frameId)]?.title);
  if (main.value && main.rank >= 70) return main.value;
  if (source.value && source.rank >= 70) return source.value;
  return main.value || source.value || item.title || fallback;
}

function serial(id, task) {
  const next = (queues.get(id) || Promise.resolve()).catch(() => {}).then(task);
  queues.set(id, next);
  next.finally(() => { if (queues.get(id) === next) queues.delete(id); }).catch(console.warn);
  return next;
}

async function persist(id, state) {
  state.updated = Date.now();
  await chrome.storage.session.set({[key(id)]: state});
  await chrome.action.setBadgeText({tabId: id, text: state.items.length ? String(state.items.length) : ''}).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({tabId: id, color: '#276C50'}).catch(() => {});
}

function merge(state, candidate, frameId, sourceDocument) {
  const url = httpURL(candidate.url);
  const kind = classify(url, candidate.mime, candidate.source === 'player');
  if (!url || !kind) return;
  let item = state.items.find(v => v.url === url);
  const created = !item;
  if (!item) {
    item = {id: crypto.randomUUID(), url, kind, firstSeen: Date.now()};
    state.items.push(item);
  }
  item.kind = kind;
  // An inferred playlist stays marked until a real signal (suffix, MIME,
  // player) confirms the same address.
  if (candidate.discovery === 'segment-inference') { if (created) item.discovery = 'segment-inference'; }
  else if (item.discovery) delete item.discovery;
  if (candidate.requestContext) item.requestContext = candidate.requestContext;
  // The page's own request followed these redirects, so the final address is
  // observed, not guessed. HLS needs a playlist target; a file keeps whatever
  // the player finally loaded (CDN URLs often have no file extension).
  if (candidate.redirectTo && (classify(candidate.redirectTo) === 'hls' || kind === 'file')) item.redirectTo = candidate.redirectTo;
  if (candidate.redirectFrom) item.redirectFrom = candidate.redirectFrom;
  const sameDocument=sourceDocument?.documentId && sourceDocument.documentId===item.sourceDocument?.documentId;
  if (sourceDocument && (!item.sourceDocument || sameDocument || (candidate.source==='player' && (candidate.playing || !item.playing)) || (candidate.requestContext && !item.playing))) {
    item.sourceDocument={...(sameDocument ? item.sourceDocument : {}),...sourceDocument};
  }
  for (const field of ['mime', 'size', 'width', 'height', 'duration', 'title']) {
    if (candidate[field]) item[field] = typeof candidate[field] === 'string' ? candidate[field].slice(0, 300) : candidate[field];
  }
  if (candidate.source === 'player') {
    item.playerFrames ||= {};
    item.playerFrames[String(frameId ?? 0)] = !!candidate.playing;
    item.playing = Object.values(item.playerFrames).some(Boolean);
  }
  item.source = candidate.source === 'player' ? 'player' : item.source || candidate.source;
  item.lastSeen = Date.now();
  if (state.items.length > 60) {
    // Evict the least recently seen, non-playing entries first.
    const order=[...state.items].sort((a,b)=>Number(!!a.playing)-Number(!!b.playing) || (a.lastSeen||0)-(b.lastSeen||0));
    const drop=new Set(order.slice(0,state.items.length-60));
    state.items=state.items.filter(entry=>!drop.has(entry));
  }
}

chrome.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId >= 0) {forgetContexts(details.tabId);forgetRedirects(details.tabId);inference.reset(details.tabId);serial(details.tabId, () => persist(details.tabId, empty()));serial(-3,()=>clearSourceBindings(details.tabId));}
}, {urls: ['http://*/*', 'https://*/*'], types: ['main_frame']});

chrome.webRequest.onSendHeaders.addListener(details => {
  if (details.tabId < 0 || details.method !== 'GET' || details.initiator === chrome.runtime.getURL('').slice(0, -1)) return;
  const requestContext = captureContext(details.requestHeaders || [], details.url);
  const redirectTo = finalRedirect(details.tabId, details.url);
  requests.set(details.requestId, requestContext);
  recentContexts.set(contextKey(details.tabId,details.documentId,details.frameId,details.url),{tabId:details.tabId,requestContext,created:Date.now()});
  trimRecentContexts();
  // Persist headers at send time, before a response can fail or be aborted.
  // Requests served entirely from memory may still need recovery later.
  if (classify(details.url)) serial(details.tabId, async () => {
    const state = await getState(details.tabId);
    merge(state, {url:details.url, source:'network', requestContext,redirectTo}, details.frameId,
      {tabId:details.tabId, frameId:details.frameId, documentId:details.documentId});
    await persist(details.tabId,state);
  });
  if (requests.size > 400) requests.delete(requests.keys().next().value);
}, {urls:['http://*/*','https://*/*'], types:['media','xmlhttprequest','other']}, ['requestHeaders','extraHeaders']);
const forgetRequest = details => requests.delete(details.requestId);
chrome.webRequest.onCompleted.addListener(forgetRequest, {urls:['http://*/*','https://*/*']});
chrome.webRequest.onErrorOccurred.addListener(forgetRequest, {urls:['http://*/*','https://*/*']});

// HLS sites often redirect a short page-local playlist address to a CDN.
// Remember the browser's own redirect chain so the save screen can request the
// final, directly reachable playlist instead of failing on the redirect source.
chrome.webRequest.onBeforeRedirect.addListener(details => {
  if (details.tabId < 0) return;
  const from = httpURL(details.url), to = httpURL(details.redirectUrl);
  if (!from || !to || from === to) return;
  redirects.set(redirectKey(details.tabId,from), {tabId:details.tabId,to,created:Date.now()});
  trimRecentContexts();
  const final = finalRedirect(details.tabId,from);
  if (!final) return;
  if (classify(final) !== 'hls') {
    // Ordinary media file: point already detected sources at the final address.
    serial(details.tabId, async () => {
      const state = await getState(details.tabId);
      let changed = false;
      for (const item of state.items) {
        if (item.kind !== 'file' || item.url === final || finalRedirect(details.tabId,item.url) !== final) continue;
        item.redirectTo = final; changed = true;
      }
      if (changed) await persist(details.tabId,state);
    });
    return;
  }
  serial(details.tabId, async () => {
    const state = await getState(details.tabId);
    let source = null;
    for (const item of state.items) {
      // A second hop must also update earlier sources, not only the hop just seen.
      if (item.url === final || finalRedirect(details.tabId,item.url) !== final) continue;
      item.redirectTo = final;
      source ||= item.sourceDocument ? item : null;
    }
    if (source) merge(state, {url:final, mime:'application/vnd.apple.mpegurl', source:'network', redirectFrom:from}, details.frameId, source.sourceDocument);
    else {
      const target = state.items.find(item=>item.url===final);
      if (target) target.redirectFrom = from;
    }
    await persist(details.tabId,state);
  });
}, {urls:['http://*/*','https://*/*'], types:['media','xmlhttprequest','other']});

// A save tab's own request answered with a redirect. Requests use
// redirect:'manual', so the browser does not follow it; remember the target
// (per save tab and source URL) so the save page can validate it and, with
// approval for a new server, continue from there.
const ownRedirects = new Map();
chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.initiator !== chrome.runtime.getURL('').slice(0, -1) || details.statusCode < 300 || details.statusCode > 399) return;
  const location = (details.responseHeaders || []).find(h => h.name.toLowerCase() === 'location')?.value;
  const from = httpURL(details.url), to = location ? httpURL(location, details.url) : null;
  if (!from || !to || from === to) return;
  const now = Date.now();
  for (const [key, value] of ownRedirects) if (now - value.created > 10 * 60 * 1000) ownRedirects.delete(key);
  while (ownRedirects.size > 100) ownRedirects.delete(ownRedirects.keys().next().value);
  ownRedirects.set(`${details.tabId}|${from}`, {to, status: details.statusCode, created: now});
}, {urls: ['http://*/*', 'https://*/*']}, ['responseHeaders']);

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.initiator === chrome.runtime.getURL('').slice(0, -1) || details.method !== 'GET' || ![200, 206].includes(details.statusCode)) return;
  const headers = details.responseHeaders || [];
  const mime = headers.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
  if (!classify(details.url, mime)) return;
  const requestContext = requests.get(details.requestId);
  const redirectTo = finalRedirect(details.tabId, details.url);
  serial(details.tabId, async () => {
    const state = await getState(details.tabId);
    merge(state, {url: details.url, mime, size: totalSize(headers), source: 'network', requestContext,redirectTo}, details.frameId,
      {tabId:details.tabId, frameId:details.frameId, documentId:details.documentId});
    await persist(details.tabId, state);
  });
}, {urls: ['http://*/*', 'https://*/*']}, ['responseHeaders']);

// ---- Playlist inference (blob/MSE players) --------------------------------
// See playlist-inference.mjs. Only responses that classify() does not already
// recognize are observed; nothing is fetched. Storage is written only when a
// candidate is promoted or the segment count reaches a power of two.
const inference = createInferenceTracker();
function syncInference(tabId){
  const found=inference.promote(tabId),{segments,inferred}=inference.stats(tabId);
  if(!found.length && !(segments>0 && (segments&(segments-1))===0))return;
  serial(tabId,async()=>{
    const state=await getState(tabId);
    for(const c of found)merge(state,{url:c.url,mime:'application/vnd.apple.mpegurl',source:'network',discovery:'segment-inference',requestContext:c.requestContext},
      c.frameId,{tabId,frameId:c.frameId,documentId:c.documentId});
    state.inference={segments,inferred};
    await persist(tabId,state);
  });
}
chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.initiator === chrome.runtime.getURL('').slice(0, -1) || details.method !== 'GET' || ![200, 206].includes(details.statusCode)) return;
  const headers = details.responseHeaders || [];
  const mime = headers.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
  if (classify(details.url, mime)) return; // handled by the detection listener above
  const role = inference.observe(details.tabId, {url: details.url, mime, size: totalSize(headers), status: details.statusCode,
    documentId: details.documentId, frameId: details.frameId, requestContext: requests.get(details.requestId)});
  if (role === 'segment' || role === 'weak-segment') syncInference(details.tabId);
}, {urls: ['http://*/*', 'https://*/*'], types: ['xmlhttprequest', 'other']}, ['responseHeaders']);

chrome.tabs.onRemoved.addListener(id => {
  forgetContexts(id);
  forgetRedirects(id);
  inference.forget(id);
  serial(id, () => chrome.storage.session.remove(key(id)));
  serial(-3,()=>clearSourceBindings(id));
});

async function addContextRule(item, tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('저장 탭을 찾을 수 없습니다.');
  if(new URL(item.url).protocol!=='https:')return [];
  const requestHeaders = contextHeaders(item.requestContext, item.url);
  if (!requestHeaders.length) return [];
  return serial(-1, async () => {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    const id = Math.max(1000, ...existing.map(rule => rule.id)) + 1;
    const regexFilter = item.kind === 'file' ? exactURLPattern(item.url) : '^' + new URL(item.url).origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/';
    const support = await chrome.declarativeNetRequest.isRegexSupported({regex:regexFilter, isCaseSensitive:true});
    if (!support.isSupported) throw new Error('영상 주소가 너무 복잡하여 재생 요청 정보를 적용할 수 없습니다. 원본 페이지에서 다시 재생해 주세요.');
    const condition = {regexFilter, isUrlFilterCaseSensitive:true, requestMethods:['get'], resourceTypes:['xmlhttprequest'],tabIds:[tabId], initiatorDomains:[chrome.runtime.id]};
    await chrome.declarativeNetRequest.updateSessionRules({addRules:[{id, priority:1, action:{type:'modifyHeaders', requestHeaders}, condition}]});
    return [id];
  });
}
async function removeRules(ids) {
  if (ids?.length) await serial(-1, () => chrome.declarativeNetRequest.updateSessionRules({removeRuleIds:ids}));
}

const withoutHash=value=>{try{const url=new URL(value);url.hash='';return url.href;}catch{return '';}};
// The main document of a tab, or '' when it cannot be read (navigating, closed,
// restricted page). Used to tell a real navigation from pushState/hash updates.
async function mainDocumentId(tabId){
  try{const [result]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>true});return result?.documentId || '';}
  catch{return '';}
}
function cancelKeyOperationsForJob(jobId){for(const operation of keyOperations.values())if(operation.jobId===jobId)operation.controller.abort();}
// A source tab navigated. Same-document changes (SPA pushState, #t=30) keep the
// job bound: the player, its key cache and the captured headers are unchanged.
// A real navigation removes the page binding. Queued jobs keep only their
// captured request headers so they can still run without the original page.
async function clearSourceBindings(sourceTabId,{url=''}={}){
  const all=await chrome.storage.session.get(null);
  const jobs=Object.entries(all).filter(([storageKey,job])=>storageKey.startsWith('job:') && job.sourceTabId===sourceTabId);
  if(!jobs.length)return;
  const documentId=url ? await mainDocumentId(sourceTabId) : '';
  for(const [storageKey,job] of jobs){
    const sameDocument=!!url && (job.sourcePageDocumentId ? !!documentId && documentId===job.sourcePageDocumentId
      : !!withoutHash(url) && withoutHash(url)===withoutHash(job.sourcePageURL));
    if(sameDocument){
      if(job.sourcePageURL!==url){job.sourcePageURL=url;await chrome.storage.session.set({[storageKey]:job});}
      continue;
    }
    const jobId=storageKey.slice(4);
    cancelKeyOperationsForJob(jobId);
    await sourceTransfer({...job,jobId},'cancel-all').catch(()=>{});
    const keepHeaders=!!job.queued;
    if(!keepHeaders){try{await removeRules(job.ruleIds);job.ruleIds=[];}catch{}}
    for(const field of ['sourceTabId','sourcePageURL','sourcePageDocumentId','sourceDocument','sourceDiagnostics',...(keepHeaders?[]:['requestContext'])])delete job[field];
    await chrome.storage.session.set({[storageKey]:job});
  }
}

async function sourceTransfer(job, action, transferId = '', url = '', range = null, purpose='media', ifRange=null) {
  const startKey=`${job.jobId}:${transferId}`;
  const starting=action==='begin' ? {jobId:job.jobId,canceled:false,source:null} : null;
  if (starting) sourceStarts.set(startKey,starting);
  let source = job.sourceDocument, diagnostics=job.sourceDiagnostics || {};
  if (action==='cancel' || action==='cancel-all') {
    for (const [entryKey,entry] of sourceStarts) {
      if (entry.jobId===job.jobId && (action==='cancel-all' || entryKey===startKey)) {
        entry.canceled=true;
        if (entry.source) source=entry.source;
      }
    }
  }
  try {
    if (action==='begin') {
      const resolved=await resolveSource(job);
      if (starting.canceled) return {code:'PAGE_CANCELED'};
      diagnostics=resolved.diagnostics;
      if (!resolved.ok) return {code:resolved.code,sourceDiagnostics:diagnostics};
      source=resolved.source;
      starting.source=source;
      // Bind later pulls/cancellation to the exact document found by the probe.
      // Never recreate a job that was removed while the probe was running.
      const retained=await serial(-3,async()=>{
        const jobKey=`job:${job.jobId}`,current=(await chrome.storage.session.get(jobKey))[jobKey];
        if (!current || current.tabId!==job.tabId || current.saveDocumentId!==job.saveDocumentId) return false;
        try {await chrome.tabs.get(current.tabId);} catch{return false;}
        await chrome.storage.session.set({[jobKey]:{...current,sourceDocument:source,sourceDiagnostics:diagnostics}});
        return true;
      });
      if (starting.canceled) return {code:'PAGE_CANCELED'};
      if (!retained) return {code:'SOURCE_JOB_EXPIRED',sourceDiagnostics:{...diagnostics,sourceCheck:'job-check'}};
    }
    if (!source || source.frameId < 0) return {code:'SOURCE_FRAME_GONE',sourceDiagnostics:{...diagnostics,sourceCheck:'document-check'}};
    try {
      const target = sourceTarget(source);
      const results = await chrome.scripting.executeScript({target,func:pageTransfer,
        args:[action,job.jobId,transferId,url,range,job.url,source.documentId ? null : source.documentURL || null,job.allowedOrigins || [],!!job.httpAllowed,purpose,ifRange]});
      if (action==='begin') {
        try {
          await chrome.tabs.get(job.tabId);
          const current=(await chrome.storage.session.get('job:'+job.jobId))['job:'+job.jobId];
          if(starting.canceled || !current || current.tabId!==job.tabId || current.saveDocumentId!==job.saveDocumentId)throw new Error('expired');
        }
        catch {
          await chrome.scripting.executeScript({target,func:pageTransfer,args:['cancel-all',job.jobId]}).catch(()=>{});
          return {code:'SOURCE_JOB_EXPIRED',sourceDiagnostics:{...diagnostics,sourceCheck:'job-check'}};
        }
      }
      return {...(results[0]?.result || {code:'SOURCE_SCRIPT_FAILED'}),sourceDiagnostics:diagnostics};
    } catch(error) { return {code:sourceErrorCode(error),sourceDiagnostics:{...diagnostics,sourceCheck:'transfer-script'}}; }
  } finally {
    if (starting && sourceStarts.get(startKey)===starting) sourceStarts.delete(startKey);
  }
}

// The save tab must still exist. Without the `tabs` permission Chrome redacts
// tab.url for extension pages, so compare the URL only when it is visible; the
// binding itself is enforced by saveDocumentId, and replies reach only the
// sending document.
function saveTabMatches(tab,sender){
  return !!tab && (tab.url===undefined || tab.url===sender.url);
}

async function handle(message, sender) {
  await startup;
  if (message?.type === 'DETECTED') {
    if (!sender.tab || sender.id !== chrome.runtime.id) throw new Error('잘못된 요청입니다.');
    return serial(sender.tab.id, async () => {
      const state = await getState(sender.tab.id);
      const frame = String(sender.frameId || 0);
      for (const item of state.items) {
        if (item.playerFrames && Object.hasOwn(item.playerFrames, frame)) {
          item.playerFrames[frame] = false;
          item.playing = Object.values(item.playerFrames).some(Boolean);
        }
      }
      for (const item of (Array.isArray(message.items) ? message.items : []).slice(0, 60)) {
        const {requestContext: ignored, ...candidate} = item;
        trimRecentContexts();
        const captured=recentContexts.get(contextKey(sender.tab.id,sender.documentId,sender.frameId || 0,candidate.url));
        merge(state, {...candidate,requestContext:captured?.requestContext, source:candidate.source === 'player' ? 'player' : 'resource'}, sender.frameId,
          {tabId:sender.tab.id, frameId:sender.frameId || 0, documentId:sender.documentId, documentURL:sender.url});
      }
      const detection=Object.fromEntries(['videoCount','playingCount','blobPlayers','configuredPlayers','requestCount','playlistHints'].map(name=>
        [name,Number.isInteger(message.detection?.[name]) ? Math.min(10000,Math.max(0,message.detection[name])) : 0]));
      state.frames[frame] = {blob: !!message.blob, encrypted: !!message.encrypted, title:titleCandidate(message.pageTitle),detection};
      await persist(sender.tab.id, state);
      // A blob player makes large ambiguous responses count as segments.
      inference.setBlob(sender.tab.id, Object.values(state.frames).some(f => f.blob));
      syncInference(sender.tab.id);
      return {ok: true};
    });
  }
  // Content scripts can report media, but cannot trigger privileged UI actions.
  if (!sender.url?.startsWith(chrome.runtime.getURL('')) || sender.id !== chrome.runtime.id) throw new Error('확장프로그램 화면에서 실행해 주세요.');
  if(['QUEUE_LIST','QUEUE_RESULT','QUEUE_CLEAR','QUEUE_SKIP','QUEUE_CONSENT'].includes(message.type))return queueControl(message,sender);
  if(message.type==='QUEUE_RESUME'){
    return serial(-4,async()=>{const queue=await readQueue();queue.paused=false;await writeQueue(queue);await pumpQueue();return {ok:true};});
  }
  if(message.type==='DOWNLOAD_NAME'){
    const url=typeof message.url==='string' ? message.url : '';
    const filename=typeof message.filename==='string' ? message.filename : '';
    // Only our own blob: URLs, relative names, no parent/absolute paths.
    if(!url.startsWith('blob:'+chrome.runtime.getURL('').slice(0,-1)) || !filename || filename.length>400 ||
       /(^|[\\/])\.\.([\\/]|$)/.test(filename) || /^[\\/]|^[A-Za-z]:/.test(filename))return {ok:false};
    await rememberDownloadName(url,filename,message.conflictAction);
    return {ok:true};
  }
  if(message.type==='DOCUMENT_READY'){
    if(!sender.tab)return {ok:true};
    return serial(-3,async()=>{const id=(await chrome.storage.session.get('job-tab:'+sender.tab.id))['job-tab:'+sender.tab.id];
      if(id){const job=(await chrome.storage.session.get('job:'+id))['job:'+id];
        if(job && sender.url!==chrome.runtime.getURL((job.kind==='file'?'file':'hls')+'.html#'+id))await expireJob(id,job,sender.tab.id);}
      return {ok:true};});
  }
  if(message.type==='FOCUS_SOURCE'){
    const job=(await chrome.storage.session.get('job:'+message.jobId))['job:'+message.jobId];
    const page=job && chrome.runtime.getURL(`${job.kind==='file'?'file':'hls'}.html#${message.jobId}`);
    if(!job || !sender.tab || sender.url!==page || !Number.isInteger(job.sourceTabId))return {ok:false,code:'SOURCE_TAB_UNKNOWN'};
    try{
      const tab=await chrome.tabs.update(job.sourceTabId,{active:true});
      await chrome.windows.update(tab.windowId,{focused:true}).catch(()=>{});
      return {ok:true};
    }catch{return {ok:false,code:'SOURCE_TAB_CLOSED'};}
  }
  if(['REDIRECT_TARGET','FOLLOW_REDIRECT'].includes(message.type)){
    return serial(-3,async()=>{
      const jobKey='job:'+message.jobId,job=(await chrome.storage.session.get(jobKey))[jobKey];
      if(!job || job.kind!=='file' || !sender.tab || job.tabId!==sender.tab.id || !job.networkAcknowledged || job.saveDocumentId!==sender.documentId ||
         sender.url!==chrome.runtime.getURL('file.html#'+message.jobId))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      const seen=ownRedirects.get(`${sender.tab.id}|${job.url}`);
      if(!seen)return {ok:false,code:'REDIRECT_TARGET_UNKNOWN'};
      const target=httpURL(seen.to);
      if((job.redirectHops || 0)>=5)return {ok:false,code:'REDIRECT_LIMIT'};
      const parsed=new URL(target),sameOrigin=parsed.origin===new URL(job.url).origin;
      try{assertRequestTarget(target,{allowHttp:!!job.httpAllowed,allowedOrigins:[parsed.origin]});}
      catch(error){return {ok:false,code:error.code || 'REQUEST_POLICY_BLOCKED'};}
      if(message.type==='REDIRECT_TARGET')return {ok:true,host:parsed.host,sameOrigin,approved:sameOrigin || (job.allowedOrigins || []).includes(parsed.origin)};
      // FOLLOW_REDIRECT: the page shows the destination host and asks first
      // unless it is the same server. Rebind the job and its header rule.
      if(!sameOrigin && message.approved!==true && !(job.allowedOrigins || []).includes(parsed.origin))return {ok:false,code:'REQUEST_ORIGIN_NOT_APPROVED'};
      ownRedirects.delete(`${sender.tab.id}|${job.url}`);
      const next={...job,url:target,redirectHops:(job.redirectHops || 0)+1,allowedOrigins:[...new Set([...(job.allowedOrigins || []),parsed.origin])].slice(0,33)};
      try{await removeRules(job.ruleIds);}catch{}
      next.ruleIds=await addContextRule(next,sender.tab.id);
      await chrome.storage.session.set({[jobKey]:next});
      return {ok:true,job:next};
    });
  }
  if(['REDIRECT_TARGET','FOLLOW_REDIRECT','SETUP_JOB','PAGE_TRANSFER','READ_PLAYER_KEY','CHECK_PLAYER_KEYS','CANCEL_PLAYER_KEY','FIND_FILE_SOURCES','SELECT_FILE_SOURCE','APPROVE_TARGET_ORIGINS','ENABLE_HTTP_FOR_JOB','ACKNOWLEDGE_NETWORK'].includes(message.type) && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.jobId || ''))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
  if (['FIND_FILE_SOURCES','SELECT_FILE_SOURCE'].includes(message.type)) {
    return serial(-3,async()=>{
      const jobKey=`job:${message.jobId}`;
      const job=(await chrome.storage.session.get(jobKey))[jobKey];
      if (!job || job.kind!=='file' || !sender.tab || job.tabId!==sender.tab.id ||
          (job.saveDocumentId && sender.documentId!==job.saveDocumentId) || sender.url!==chrome.runtime.getURL(`file.html#${message.jobId}`)) return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      const found=await findCurrentSources(job);
      if (!found.ok) return found;
      try {await chrome.tabs.get(sender.tab.id);} catch {return {ok:false,code:'SOURCE_JOB_EXPIRED'};}
      if (message.type==='FIND_FILE_SOURCES') {
        job.sourceCandidates=found.candidates.map(candidate=>({...candidate,id:crypto.randomUUID()}));
        await chrome.storage.session.set({[jobKey]:job});
        return {ok:true,diagnostics:found.diagnostics,candidates:job.sourceCandidates.map(candidate=>({
          id:candidate.id,host:new URL(candidate.url).hostname,playing:candidate.playing,
          width:candidate.width,height:candidate.height,duration:candidate.duration}))};
      }
      const selected=job.sourceCandidates?.find(candidate=>candidate.id===message.candidateId);
      const current=selected && found.candidates.find(candidate=>candidate.url===selected.url &&
        candidate.sourceDocument.documentId===selected.sourceDocument.documentId);
      if (!current) return {ok:false,code:'SOURCE_SELECTION_STALE'};
      await sourceTransfer({...job,jobId:message.jobId},'cancel-all');
      await (queues.get(job.sourceTabId) || Promise.resolve());
      const captured=(await getState(job.sourceTabId)).items.find(item=>item.url===current.url &&
        item.sourceDocument?.documentId===current.sourceDocument.documentId);
      const next={...job,url:current.url,mime:captured?.mime || '',requestContext:captured?.requestContext || null,
        sourceDocument:current.sourceDocument,sourceSelection:'current-player',sourceDiagnostics:{},
        allowedOrigins:[new URL(current.url).origin],httpAllowed:false,networkAcknowledged:false};
      delete next.privacyDocumentId;
      delete next.sourceCandidates;
      next.ruleIds=await addContextRule(next,sender.tab.id);
      try {
        await chrome.tabs.get(sender.tab.id);
        await chrome.storage.session.set({[jobKey]:next});
      } catch(error) {await removeRules(next.ruleIds);throw error;}
      await removeRules(job.ruleIds);
      return {ok:true,job:next};
    });
  }
  if (message.type === 'READ_PLAYER_KEY' || message.type === 'CHECK_PLAYER_KEYS' || message.type === 'CANCEL_PLAYER_KEY') {
    const jobKey='job:'+message.jobId,job=(await chrome.storage.session.get(jobKey))[jobKey];
    if(!job || !job.networkAcknowledged || job.privacyDocumentId!==sender.documentId || job.kind!=='hls' || !sender.tab || job.tabId!==sender.tab.id ||
       !job.saveDocumentId || job.saveDocumentId!==sender.documentId || sender.url!==chrome.runtime.getURL('hls.html#'+message.jobId))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.requestId || ''))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    const operationKey=message.jobId+':'+message.requestId;
    if(message.type==='CANCEL_PLAYER_KEY'){keyOperations.get(operationKey)?.controller.abort();return {ok:true};}
    if(message.type==='CHECK_PLAYER_KEYS'){
      // Status-only: reports which KEY declarations are visible in the source
      // player's cache. Never returns key bytes and never starts a request.
      if([...keyOperations.values()].some(op=>op.jobId===message.jobId))return {ok:false,code:'PAGE_BUSY'};
      const checkController=new AbortController();keyOperations.set(operationKey,{controller:checkController,jobId:message.jobId,tabId:sender.tab.id,sourceTabId:job.sourceTabId});
      let checkResult;
      try{checkResult=await checkPlayerKeysForJob(job,message.targets,chrome,{signal:checkController.signal,requestId:message.requestId});}
      finally{keyOperations.delete(operationKey);}
      const checkCurrent=(await chrome.storage.session.get(jobKey))[jobKey];
      let checkTab;try{checkTab=await chrome.tabs.get(sender.tab.id);}catch{}
      if(!checkCurrent || checkCurrent.tabId!==job.tabId || checkCurrent.saveDocumentId!==job.saveDocumentId || !saveTabMatches(checkTab,sender))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      return checkResult;
    }
    let url=httpURL(message.url);if(!url)return {ok:false,code:'HLS_PLAYER_KEY_NOT_READY'};
    try{url=assertRequestTarget(url,{allowHttp:false,allowedOrigins:job.allowedOrigins || [],purpose:'key'});}
    catch(error){return {ok:false,code:error.code || 'REQUEST_POLICY_BLOCKED'};}
    if([...keyOperations.values()].some(op=>op.jobId===message.jobId))return {ok:false,code:'PAGE_BUSY'};
    const controller=new AbortController();keyOperations.set(operationKey,{controller,jobId:message.jobId,tabId:sender.tab.id,sourceTabId:job.sourceTabId});
    let result;
    try{result=await readPlayerKeyForJob(job,url,chrome,message.keyContext,{signal:controller.signal,requestId:message.requestId});}
    finally{keyOperations.delete(operationKey);}
    const current=(await chrome.storage.session.get(jobKey))[jobKey];
    let saveTab;try{saveTab=await chrome.tabs.get(sender.tab.id);}catch{}
    if(!current || current.tabId!==job.tabId || current.saveDocumentId!==job.saveDocumentId || !saveTabMatches(saveTab,sender)){
      result.bytes?.fill(0);return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    }
    // Return only to the bound save document. No storage or shared cache.
    return result;
  }
  if (message.type === 'PAGE_TRANSFER') {
    const job = (await chrome.storage.session.get(`job:${message.jobId}`))[`job:${message.jobId}`];
    if (!job || !job.networkAcknowledged || job.privacyDocumentId!==sender.documentId || !['hls','file'].includes(job.kind) || !sender.tab || job.tabId !== sender.tab.id ||
        !job.saveDocumentId || sender.documentId!==job.saveDocumentId || sender.url !== chrome.runtime.getURL(`${job.kind === 'file' ? 'file' : 'hls'}.html#${message.jobId}`)) return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    if (!['begin','pull','cancel'].includes(message.action) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.transferId || '')) throw new Error('잘못된 영상 요청입니다.');
    const url = httpURL(message.url);
    const parsedRange=message.range && /^bytes=(\d+)-(\d+)$/.exec(message.range);
    const validRange=!message.range || (parsedRange && Number.isSafeInteger(Number(parsedRange[1])) && Number.isSafeInteger(Number(parsedRange[2])) && Number(parsedRange[2])>=Number(parsedRange[1]));
    if (!url || !validRange) return {ok:false,code:'REQUEST_URL_INVALID'};
    if (job.kind === 'file' && url !== job.url) throw new Error('선택한 영상 파일만 요청할 수 있습니다.');
    const purpose=message.purpose==='key'?'key':'media';
    try{assertRequestTarget(url,{allowHttp:!!job.httpAllowed,allowedOrigins:job.allowedOrigins || [],purpose});}
    catch(error){return {ok:false,code:error.code || 'REQUEST_POLICY_BLOCKED'};}
    const ifRange = typeof message.ifRange === 'string' && message.ifRange.length <= 1024 && /^"[^"\r\n]*"$/.test(message.ifRange) ? message.ifRange : null;
    const result = await sourceTransfer({...job,jobId:message.jobId},message.action,message.transferId,url,message.range || null,purpose,ifRange);
    try { await chrome.tabs.get(sender.tab.id); }
    catch {
      const latest=(await chrome.storage.session.get(`job:${message.jobId}`))[`job:${message.jobId}`];
      await sourceTransfer({... (latest || job),jobId:message.jobId},'cancel-all');
      return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    }
    return {ok:true,result};
  }
  if(['ACKNOWLEDGE_NETWORK','APPROVE_TARGET_ORIGINS','ENABLE_HTTP_FOR_JOB'].includes(message.type)){
    return serial(-3,async()=>{
      const jobKey=`job:${message.jobId}`,job=(await chrome.storage.session.get(jobKey))[jobKey];
      const page=job && chrome.runtime.getURL(`${job.kind==='file'?'file':'hls'}.html#${message.jobId}`);
      const mapped=sender.tab ? (await chrome.storage.session.get('job-tab:'+sender.tab.id))['job-tab:'+sender.tab.id] : null;
      if(!job || !sender.tab || (job.tabId!==undefined && job.tabId!==sender.tab.id) || (mapped && mapped!==message.jobId) || sender.url!==page)return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      if(message.type==='ACKNOWLEDGE_NETWORK'){
        if(typeof message.allowHttp!=='boolean' || (message.allowHttp && !job.url.startsWith('http://')))return {ok:false,code:'HTTP_NOT_ALLOWED'};
        if(message.allowHttp){
          try{assertRequestTarget(job.url,{allowHttp:true,allowedOrigins:[new URL(job.url).origin]});}
          catch(error){return {ok:false,code:error.code || 'LOCAL_NETWORK_BLOCKED'};}
        }
        job.networkAcknowledged=true;job.privacyDocumentId=sender.documentId;job.httpAllowed=!!message.allowHttp;
      }else if(!job.networkAcknowledged || job.privacyDocumentId!==sender.documentId || job.saveDocumentId!==sender.documentId)return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      else if(message.type==='ENABLE_HTTP_FOR_JOB'){
        if(!job.url.startsWith('http://'))return {ok:false,code:'HTTP_NOT_ALLOWED'};
        try{assertRequestTarget(job.url,{allowHttp:true,allowedOrigins:[new URL(job.url).origin]});}
        catch(error){return {ok:false,code:error.code || 'LOCAL_NETWORK_BLOCKED'};}
        job.httpAllowed=true;
      }else{
        if(!job.networkAcknowledged || job.kind!=='hls' || !Array.isArray(message.origins) || message.origins.length>32)return {ok:false,code:'REQUEST_ORIGIN_NOT_APPROVED'};
        const origins=[];
        for(const value of message.origins){
          if(typeof value!=='string' || value.length>512)return {ok:false,code:'REQUEST_ORIGIN_NOT_APPROVED'};
          try{
            const parsed=new URL(value);
            if(parsed.origin!==value || parsed.protocol!=='https:' || parsed.username || parsed.password)return {ok:false,code:'REQUEST_ORIGIN_NOT_APPROVED'};
            assertRequestTarget(value,{allowHttp:false,purpose:'media'});origins.push(parsed.origin);
          }catch(error){return {ok:false,code:error.code || 'REQUEST_ORIGIN_NOT_APPROVED'};}
        }
        job.allowedOrigins=[...new Set([...(job.allowedOrigins || [new URL(job.url).origin]),...origins])];
        if(job.allowedOrigins.length>33)return {ok:false,code:'REQUEST_ORIGIN_NOT_APPROVED'};
      }
      await chrome.storage.session.set({[jobKey]:job});
      return {ok:true,allowedOrigins:job.allowedOrigins || [],httpAllowed:!!job.httpAllowed};
    });
  }
  if (message.type === 'SETUP_JOB') {
    const jobKey = `job:${message.jobId}`;
    const job = (await chrome.storage.session.get(jobKey))[jobKey];
    if (!job || !sender.tab || sender.url !== chrome.runtime.getURL(`${job.kind === 'file' ? 'file' : 'hls'}.html#${message.jobId}`)) throw new Error('저장 작업을 찾을 수 없습니다.');
    return serial(-3, async () => {
      const current = (await chrome.storage.session.get(jobKey))[jobKey];
      if (!current || !current.networkAcknowledged || current.privacyDocumentId!==sender.documentId) throw new Error('저장 전에 네트워크 안내를 확인해 주세요.');
      if (current.tabId && current.tabId !== sender.tab.id) throw new Error('원래 저장 탭을 사용해 주세요.');
      if(current.saveDocumentId && current.saveDocumentId!==sender.documentId)await sourceTransfer({...current,jobId:message.jobId},'cancel-all');
      current.saveDocumentId=sender.documentId;
      // The user can close the save tab while the source page is responding.
      // Do not leave a job or header rules behind for a tab that no longer exists.
      try { await chrome.tabs.get(sender.tab.id); }
      catch {
        await removeRules(current.ruleIds);
        await chrome.storage.session.remove([jobKey, `job-tab:${sender.tab.id}`]);
        throw new Error('저장 탭이 닫혔습니다.');
      }
      if (current.ruleIds?.length === 0 && current.requestContext?.observed) delete current.ruleIds;
      if (!current.ruleIds) current.ruleIds = await addContextRule(current, sender.tab.id);
      current.tabId = sender.tab.id;
      await chrome.storage.session.set({[jobKey]:current, [`job-tab:${sender.tab.id}`]:message.jobId});
      return {ok:true, job:current};
    });
  }
  const tabId = message.tabId;
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error('대상 탭을 찾을 수 없습니다.');
  if (message.type === 'SCAN') {
    const results=await chrome.scripting.executeScript({target: {tabId, allFrames: true}, files: ['title-reader.js','source-reader.js','content.js']});
    await serial(tabId,async()=>{const state=await getState(tabId),live=new Set(results.map(r=>String(r.frameId)));
      for(const frame of Object.keys(state.frames))if(!live.has(frame))delete state.frames[frame];
      for(const item of state.items){for(const frame of Object.keys(item.playerFrames || {}))if(!live.has(frame))delete item.playerFrames[frame];
        item.playing=Object.values(item.playerFrames || {}).some(Boolean);}
      await persist(tabId,state);});
    return {ok: true};
  }
  await (queues.get(tabId) || Promise.resolve());
  const state = await getState(tabId);
  // blob: players: recordings of what the page appended to MediaSource.
  if (message.type === 'MSE_LIST') return {ok:true, captures:await listCaptures(tabId,state.frames)};
  if (message.type === 'MSE_CLEAR') return clearCapture(tabId,message.capture || {});
  if (message.type === 'MSE_SAVE') {
    const capture=message.capture || {};
    const tab=await chrome.tabs.get(tabId).catch(()=>null);
    const title=videoTitle(state,{sourceDocument:{frameId:capture.frameId}},tab?.title || 'video');
    return saveCapture(tabId,capture,title,state.frames);
  }
  if (message.type === 'LIST') {
    // The popup needs only whether routing context was captured, never its values.
    return {ok:true, ...state, items:state.items.map(({requestContext, ...item}) => ({...item, title:videoTitle(state,item), hasContext:!!contextHeaders(requestContext, item.url).length}))};
  }
  const item = state.items.find(v => v.id === message.id);
  if (!item) throw new Error('영상 목록이 바뀌었습니다. 다시 찾아 주세요.');
  if (message.type === 'QUEUE_ADD') {
    if (!['file','hls'].includes(item.kind)) throw new Error('DASH는 대기열에 추가할 수 없습니다.');
    if (new URL(item.url).protocol !== 'https:') throw new Error('HTTP 영상은 대기열에서 지원하지 않습니다. 저장 설정에서 개별로 저장해 주세요.');
    const consent=(await chrome.storage.local.get('queue-consent'))['queue-consent'];
    if (consent!==true) return {ok:false,code:'QUEUE_CONSENT_REQUIRED'};
    return serial(-4,async()=>{
      const queue=await readQueue();
      if (queue.items.filter(entry=>['waiting','running'].includes(entry.status)).length>=30) throw new Error('대기열에는 최대 30개까지 넣을 수 있습니다.');
      const redirected = httpURL(item.redirectTo);
      const targetURL = redirected && (item.kind === 'file' || classify(redirected) === 'hls') ? redirected : item.url;
      if (queue.items.some(entry=>entry.url===targetURL && ['waiting','running'].includes(entry.status))) throw new Error('이미 대기열에 있는 영상입니다.');
      const job=await createJob(state,item,tabId,{queued:true});
      queue.items.push({id:crypto.randomUUID(),jobId:job.jobId,kind:item.kind,title:job.title.slice(0,120),url:targetURL,status:'waiting',added:Date.now()});
      await writeQueue(queue);
      await pumpQueue();
      return {ok:true,queued:queue.items.filter(entry=>['waiting','running'].includes(entry.status)).length};
    });
  }
  if ((message.type === 'DOWNLOAD' && item.kind === 'file') || (message.type === 'OPEN_HLS' && item.kind === 'hls')) {
    const job=await createJob(state,item,tabId);
    const created = await chrome.tabs.create({url: chrome.runtime.getURL(`${item.kind === 'file' ? 'file' : 'hls'}.html#${job.jobId}`)});
    await chrome.storage.session.set({[`job-tab:${created.id}`]: job.jobId});
    return {ok: true};
  }
  throw new Error('지원하지 않는 동작입니다.');
}

async function createJob(state,item,tabId,{queued=false}={}){
  {
    const tab = await chrome.tabs.get(tabId);
    const redirected = httpURL(item.redirectTo);
    const targetURL = redirected && (item.kind === 'file' || classify(redirected) === 'hls') ? redirected : item.url;
    let sourcePageDocumentId;
    // Refresh the main page title at the user's save click, including SPA pages.
    try {
      const [result] = await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:globalThis.__videoCatcherReadTitle});
      sourcePageDocumentId=result?.documentId;
      state.frames ||= {};
      state.frames['0'] = {...state.frames['0'],title:titleCandidate(result?.result)};
    } catch {}
    const jobId = crypto.randomUUID();
    const job={kind:item.kind, url:targetURL, mime:item.mime || '', size:Number.isSafeInteger(item.size) ? item.size : 0, requestContext:item.requestContext || null, sourceDocument:item.sourceDocument || null, sourceTabId:tabId,sourcePageURL:tab.url,sourcePageDocumentId,allowedOrigins:[new URL(targetURL).origin],httpAllowed:false,networkAcknowledged:false,version:chrome.runtime.getManifest().version, title:videoTitle(state,item,tab.title || 'video'), created:Date.now(),...(queued?{queued:true}:{})};
    await chrome.storage.session.set({[`job:${jobId}`]: job});
    return {...job,jobId};
  }
}

// ---- Sequential queue (일괄 저장) ------------------------------------------
// Each queued item is an ordinary save job. One background tab ("runner")
// opens the next job's save page, which acknowledges, selects the default
// quality and saves without location dialogs into 다운로드/영상 담기/. The
// page reports back with QUEUE_RESULT and the runner moves on.
async function readQueue(){
  const queue=(await chrome.storage.session.get('queue')).queue;
  return queue && Array.isArray(queue.items) ? queue : {items:[],runnerTabId:null,paused:false};
}
async function writeQueue(queue){
  queue.items=queue.items.slice(-60);
  await chrome.storage.session.set({queue});
  const active=queue.items.filter(entry=>['waiting','running','attention'].includes(entry.status)).length;
  await chrome.action.setBadgeText({text:active?`${active}↓`:''}).catch(()=>{});
}
async function pumpQueue(){
  const queue=await readQueue();
  if(queue.paused || queue.items.some(entry=>['running','attention'].includes(entry.status)))return;
  const next=queue.items.find(entry=>entry.status==='waiting');
  if(!next){
    // Leave a finished runner tab open so its last result stays visible.
    return;
  }
  const job=(await chrome.storage.session.get('job:'+next.jobId))['job:'+next.jobId];
  if(!job){next.status='failed';next.code='SOURCE_JOB_EXPIRED';await writeQueue(queue);return pumpQueue();}
  next.status='running';next.started=Date.now();
  const url=chrome.runtime.getURL(`${next.kind==='file'?'file':'hls'}.html#${next.jobId}`);
  let tabId=queue.runnerTabId;
  if(Number.isInteger(tabId)){try{await chrome.tabs.get(tabId);}catch{tabId=null;}}
  if(Number.isInteger(tabId)){
    // Release the previous job of the runner tab before reusing it.
    await serial(-3,async()=>{
      const previous=(await chrome.storage.session.get('job-tab:'+tabId))['job-tab:'+tabId];
      if(previous && previous!==next.jobId){const old=(await chrome.storage.session.get('job:'+previous))['job:'+previous];await expireJob(previous,old,tabId);}
      await chrome.storage.session.set({['job-tab:'+tabId]:next.jobId});
    });
    await chrome.tabs.update(tabId,{url});
  }else{
    const created=await chrome.tabs.create({url,active:false});
    tabId=created.id;
    await chrome.storage.session.set({['job-tab:'+tabId]:next.jobId});
  }
  queue.runnerTabId=tabId;
  await writeQueue(queue);
}
async function queueControl(message,sender){
  return serial(-4,async()=>{
    const queue=await readQueue();
    if(message.type==='QUEUE_LIST')return {ok:true,queue};
    if(message.type==='QUEUE_RESULT'){
      const entry=queue.items.find(item=>item.jobId===message.jobId);
      const page=entry && chrome.runtime.getURL(`${entry.kind==='file'?'file':'hls'}.html#${entry.jobId}`);
      if(!entry || !sender.tab || sender.url!==page)return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      const status=['done','warning','failed','attention','running'].includes(message.status)?message.status:'failed';
      entry.status=status;
      entry.code=typeof message.code==='string'?message.code.slice(0,60):'';
      entry.name=typeof message.name==='string'?message.name.slice(0,200):entry.name;
      entry.downloadId=Number.isSafeInteger(message.downloadId)?message.downloadId:entry.downloadId;
      if(status!=='running' && status!=='attention')entry.finished=Date.now();
      await writeQueue(queue);
      if(!['attention','running'].includes(status))await pumpQueue();
      return {ok:true};
    }
    if(message.type==='QUEUE_CLEAR'){
      // Remove finished entries and cancel waiting ones; a running save keeps going.
      for(const entry of queue.items.filter(item=>item.status==='waiting')){
        const job=(await chrome.storage.session.get('job:'+entry.jobId))['job:'+entry.jobId];
        if(job)await serial(-3,()=>expireJob(entry.jobId,job,undefined));
      }
      queue.items=queue.items.filter(item=>['running','attention'].includes(item.status));
      queue.paused=false;
      await writeQueue(queue);
      return {ok:true,queue};
    }
    if(message.type==='QUEUE_SKIP'){
      const entry=queue.items.find(item=>item.id===message.id);
      if(entry && ['attention','running'].includes(entry.status)){
        entry.status='failed';entry.code='QUEUE_SKIPPED';entry.finished=Date.now();
        await writeQueue(queue);await pumpQueue();
      }
      return {ok:true};
    }
    if(message.type==='QUEUE_CONSENT'){
      await chrome.storage.local.set({'queue-consent':true,'network-consent':true});
      return {ok:true};
    }
    return {ok:false};
  });
}
chrome.tabs.onRemoved.addListener(tabId=>serial(-4,async()=>{
  const queue=await readQueue();
  if(queue.runnerTabId!==tabId)return;
  queue.runnerTabId=null;
  // Closing the runner stops the queue: the running item fails, the rest wait.
  for(const entry of queue.items)if(['running','attention'].includes(entry.status)){entry.status='failed';entry.code='QUEUE_TAB_CLOSED';entry.finished=Date.now();}
  queue.paused=queue.items.some(entry=>entry.status==='waiting');
  await writeQueue(queue);
}));

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  handle(message, sender).then(respond, error => respond({ok: false, error: error.message}));
  return true;
});

chrome.tabs.onRemoved.addListener(id => serial(-3, async () => {
  const jobId = (await chrome.storage.session.get(`job-tab:${id}`))[`job-tab:${id}`];
  if (jobId) {
    const job = (await chrome.storage.session.get(`job:${jobId}`))[`job:${jobId}`];
    if (job && ['hls','file'].includes(job.kind)) await sourceTransfer({...job,jobId},'cancel-all');
    await removeRules(job?.ruleIds);
    await chrome.storage.session.remove([`job-tab:${id}`, `job:${jobId}`]);
  }
}));

// Reconcile persisted ownership after a worker stop/update. Preserve live jobs.
async function expireJob(jobId,job,tabId){
 if(job)await sourceTransfer({...job,jobId},'cancel-all');
 await removeRules(job?.ruleIds);
 await chrome.storage.session.remove(['job:'+jobId,...(Number.isInteger(tabId)?['job-tab:'+tabId]:[])]);
}
async function reconcileJobs(){
 const all=await chrome.storage.session.get(null),tabs=await chrome.tabs.query({}),rules=await chrome.declarativeNetRequest.getSessionRules();
 const owned=new Set(),version=chrome.runtime.getManifest().version;
 for(const [key,job] of Object.entries(all)){
  if(!key.startsWith('job:'))continue;
  const id=key.slice(4);
  // One broken job must not poison startup: every message awaits it.
  try{await reconcileJob(key,id,job,all,tabs,rules,owned,version);}
  catch(error){
   console.warn('reconcile job failed',id,error);
   // Fall back to dropping the stored record if a full expiry also fails.
   try{await expireJob(id,job,job?.tabId);}catch{await chrome.storage.session.remove(key).catch(()=>{});}
  }
 }
 try{await removeRules(rules.filter(r=>!owned.has(r.id)).map(r=>r.id));}catch(error){console.warn('orphan rule sweep failed',error);}
 const latest=await chrome.storage.session.get(null);
 for(const [key,id] of Object.entries(latest))if(key.startsWith('job-tab:') && !latest['job:'+id])await chrome.storage.session.remove(key);
}
async function reconcileJob(key,id,job,all,tabs,rules,owned,version){
  const url=chrome.runtime.getURL((job.kind==='file'?'file':'hls')+'.html#'+id);
  // The tabs permission is intentionally absent: extension-tab URLs can be redacted.
  // A persisted owner plus a live tab is retained; its exact document is checked on messages.
  const mapped=Object.entries(all).find(([key,value])=>key.startsWith('job-tab:') && value===id);
  const owner=job.tabId ?? (mapped ? Number(mapped[0].slice(8)) : undefined);
  const tab=tabs.find(t=>owner ? t.id===owner && (!t.url || t.url===url) : t.url===url);
  const waitingInQueue=job.queued && !job.tabId && Date.now()-(job.created || 0)<12*60*60*1000;
  if((job.version && job.version!==version) || (!tab && !waitingInQueue && (job.tabId || Date.now()-(job.created || 0)>120000))){await expireJob(id,job,job.tabId);return;}
  if(!tab)return;
  job.tabId=tab.id;
  const present=(job.ruleIds || []).filter(id=>rules.some(r=>r.id===id));
  // A source tab can disappear before Chrome accepts rule removal. Never
  // re-own that rule after its request context has been cleared; the orphan
  // cleanup below retries removing it without rebuilding sensitive headers.
  if(!job.requestContext){
   try{await removeRules(present);}catch{}
   job.ruleIds=[];
  }else if(present.length!==(job.ruleIds || []).length || (!present.length && contextHeaders(job.requestContext,job.url).length)){
   await removeRules(present);job.ruleIds=await addContextRule(job,tab.id);
  }
  for(const id of job.ruleIds || [])owned.add(id);
  await chrome.storage.session.set({[key]:job,['job-tab:'+tab.id]:id});
}
// Never let startup reject: handle() awaits it before every message.
const startup=serial(-3,reconcileJobs).catch(error=>console.warn('startup reconcile failed',error));
chrome.tabs.onUpdated.addListener((tabId,change)=>{
 if(!change.url)return;
 serial(-3,async()=>{
    await clearSourceBindings(tabId,{url:change.url});
  const key='job-tab:'+tabId,id=(await chrome.storage.session.get(key))[key];if(!id)return;
  const job=(await chrome.storage.session.get('job:'+id))['job:'+id];
  if(job && change.url!==chrome.runtime.getURL((job.kind==='file'?'file':'hls')+'.html#'+id))await expireJob(id,job,tabId);
 });
});
