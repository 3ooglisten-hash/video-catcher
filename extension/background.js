import {readPlayerKeyForJob,inspectPlayerKeyCache,checkedKeyContext} from './player-key.mjs';
import {httpURL, classify, totalSize} from './media.mjs';
import {captureContext, contextHeaders, exactURLPattern} from './request-context.mjs';
import {pageTransfer} from './page-transfer.mjs';
import {assertRequestTarget} from './network-security.mjs';
import {resolveSource,sourceTarget,sourceErrorCode,findCurrentSources} from './source-routing.mjs';
import './title-reader.js';

const queues = new Map();
const keyOperations = new Map();
const snapshotOperations = new Map();
function cancelKeyOperations(tabId){for(const operation of [...keyOperations.values(),...snapshotOperations.values()])if(operation.tabId===tabId || operation.sourceTabId===tabId)operation.controller.abort();}
chrome.tabs.onRemoved.addListener(cancelKeyOperations);
chrome.tabs.onUpdated.addListener((tabId,change)=>{if(change.url)cancelKeyOperations(tabId);});
const requests = new Map();
const recentContexts = new Map();
const contextKey = (tabId,documentId,frameId,url) => `${tabId}:${documentId || `frame-${frameId}`}:${httpURL(url)}`;
function forgetContexts(tabId) {for (const [key,value] of recentContexts) if (value.tabId===tabId) recentContexts.delete(key);}
function trimRecentContexts(now=Date.now()){
  for(const [key,value] of recentContexts)if(now-(value.created || 0)>15*60*1000)recentContexts.delete(key);
  while(recentContexts.size>400)recentContexts.delete(recentContexts.keys().next().value);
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
  if (!item) {
    item = {id: crypto.randomUUID(), url, kind, firstSeen: Date.now()};
    state.items.push(item);
  }
  item.kind = kind;
  if (candidate.requestContext) item.requestContext = candidate.requestContext;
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
  if (state.items.length > 60) state.items.splice(0, state.items.length - 60);
}

chrome.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId >= 0) {forgetContexts(details.tabId);serial(details.tabId, () => persist(details.tabId, empty()));serial(-3,()=>clearSourceBindings(details.tabId));}
}, {urls: ['http://*/*', 'https://*/*'], types: ['main_frame']});

chrome.webRequest.onSendHeaders.addListener(details => {
  if (details.tabId < 0 || details.method !== 'GET' || details.initiator === chrome.runtime.getURL('').slice(0, -1)) return;
  const requestContext = captureContext(details.requestHeaders || [], details.url);
  requests.set(details.requestId, requestContext);
  recentContexts.set(contextKey(details.tabId,details.documentId,details.frameId,details.url),{tabId:details.tabId,requestContext,created:Date.now()});
  trimRecentContexts();
  // Persist headers at send time, before a response can fail or be aborted.
  // Requests served entirely from memory may still need recovery later.
  if (classify(details.url)) serial(details.tabId, async () => {
    const state = await getState(details.tabId);
    merge(state, {url:details.url, source:'network', requestContext}, details.frameId,
      {tabId:details.tabId, frameId:details.frameId, documentId:details.documentId});
    await persist(details.tabId,state);
  });
  if (requests.size > 400) requests.delete(requests.keys().next().value);
}, {urls:['http://*/*','https://*/*'], types:['media','xmlhttprequest','other']}, ['requestHeaders','extraHeaders']);
const forgetRequest = details => requests.delete(details.requestId);
chrome.webRequest.onCompleted.addListener(forgetRequest, {urls:['http://*/*','https://*/*']});
chrome.webRequest.onErrorOccurred.addListener(forgetRequest, {urls:['http://*/*','https://*/*']});

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.initiator === chrome.runtime.getURL('').slice(0, -1) || details.method !== 'GET' || ![200, 206].includes(details.statusCode)) return;
  const headers = details.responseHeaders || [];
  const mime = headers.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
  if (!classify(details.url, mime)) return;
  const requestContext = requests.get(details.requestId);
  serial(details.tabId, async () => {
    const state = await getState(details.tabId);
    merge(state, {url: details.url, mime, size: totalSize(headers), source: 'network', requestContext}, details.frameId,
      {tabId:details.tabId, frameId:details.frameId, documentId:details.documentId});
    await persist(details.tabId, state);
  });
}, {urls: ['http://*/*', 'https://*/*']}, ['responseHeaders']);

chrome.tabs.onRemoved.addListener(id => {
  forgetContexts(id);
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

async function clearSourceBindings(sourceTabId){
  const all=await chrome.storage.session.get(null);
  for(const [storageKey,job] of Object.entries(all)){
    if(!storageKey.startsWith('job:') || job.sourceTabId!==sourceTabId)continue;
    const jobId=storageKey.slice(4);
    await sourceTransfer({...job,jobId},'cancel-all').catch(()=>{});
    try{await removeRules(job.ruleIds);job.ruleIds=[];}catch{}
    for(const field of ['sourceTabId','sourcePageURL','sourcePageDocumentId','sourceDocument','sourceDiagnostics','requestContext'])delete job[field];
    await chrome.storage.session.set({[storageKey]:job});
  }
}

async function sourceTransfer(job, action, transferId = '', url = '', range = null, purpose='media') {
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
        args:[action,job.jobId,transferId,url,range,job.url,source.documentId ? null : source.documentURL || null,job.allowedOrigins || [],!!job.httpAllowed,purpose]});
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
      return {ok: true};
    });
  }
  // Content scripts can report media, but cannot trigger privileged UI actions.
  if (!sender.url?.startsWith(chrome.runtime.getURL('')) || sender.id !== chrome.runtime.id) throw new Error('확장프로그램 화면에서 실행해 주세요.');
  if(message.type==='DOCUMENT_READY'){
    if(!sender.tab)return {ok:true};
    return serial(-3,async()=>{const id=(await chrome.storage.session.get('job-tab:'+sender.tab.id))['job-tab:'+sender.tab.id];
      if(id){const job=(await chrome.storage.session.get('job:'+id))['job:'+id];
        if(job && sender.url!==chrome.runtime.getURL((job.kind==='file'?'file':'hls')+'.html#'+id))await expireJob(id,job,sender.tab.id);}
      return {ok:true};});
  }
  if(['SETUP_JOB','PAGE_TRANSFER','READ_PLAYER_KEY','CANCEL_PLAYER_KEY','CHECK_PLAYER_KEY_CACHE','CANCEL_PLAYER_KEY_CACHE','FOCUS_SOURCE_TAB','VERIFY_SOURCE_DOCUMENT','FIND_FILE_SOURCES','SELECT_FILE_SOURCE','APPROVE_TARGET_ORIGINS','ENABLE_HTTP_FOR_JOB','ACKNOWLEDGE_NETWORK'].includes(message.type) && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.jobId || ''))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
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
  if (message.type === 'READ_PLAYER_KEY' || message.type === 'CANCEL_PLAYER_KEY') {
    const jobKey='job:'+message.jobId,job=(await chrome.storage.session.get(jobKey))[jobKey];
    if(!job || !job.networkAcknowledged || job.privacyDocumentId!==sender.documentId || job.kind!=='hls' || !sender.tab || job.tabId!==sender.tab.id ||
       !job.saveDocumentId || job.saveDocumentId!==sender.documentId || sender.url!==chrome.runtime.getURL('hls.html#'+message.jobId))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(message.requestId || ''))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    const operationKey=message.jobId+':'+message.requestId;
    if(message.type==='CANCEL_PLAYER_KEY'){keyOperations.get(operationKey)?.controller.abort();return {ok:true};}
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
    if(!current || current.tabId!==job.tabId || current.saveDocumentId!==job.saveDocumentId || saveTab?.url!==sender.url){
      result.bytes?.fill(0);return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    }
    // Return only to the bound save document. No storage or shared cache.
    return result;
  }
  if(['CHECK_PLAYER_KEY_CACHE','CANCEL_PLAYER_KEY_CACHE','FOCUS_SOURCE_TAB','VERIFY_SOURCE_DOCUMENT'].includes(message.type)){
    const jobKey='job:'+message.jobId,job=(await chrome.storage.session.get(jobKey))[jobKey];
    if(!job||!job.networkAcknowledged||job.privacyDocumentId!==sender.documentId||job.kind!=='hls'||!sender.tab||job.tabId!==sender.tab.id||
       !job.saveDocumentId||job.saveDocumentId!==sender.documentId||sender.url!==chrome.runtime.getURL('hls.html#'+message.jobId))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    const operationId=message.requestId;
    if(['CHECK_PLAYER_KEY_CACHE','CANCEL_PLAYER_KEY_CACHE'].includes(message.type)&&!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId||''))return {ok:false,code:'SOURCE_JOB_EXPIRED'};
    if(message.type==='CANCEL_PLAYER_KEY_CACHE'){snapshotOperations.get(message.jobId+':'+operationId)?.controller.abort();return {ok:true};}
    const pinned=async()=>{
      const source=job.sourceDocument,sourceTabId=job.sourceTabId??source?.tabId;
      if(!source||source.tabId!==sourceTabId||!Number.isInteger(source.frameId)||!source.documentId||!job.sourcePageURL||!job.sourcePageDocumentId)return {ok:false,code:'SOURCE_FRAME_GONE'};
      let tab;try{tab=await chrome.tabs.get(sourceTabId);}catch{return {ok:false,code:'SOURCE_TAB_CLOSED'};}
      if(tab.discarded)return {ok:false,code:'SOURCE_TAB_DISCARDED'};
      // A single-page app can change the visible URL without replacing its
      // document. Bind this operation to browser document IDs, and reject an
      // in-flight navigation before examining the page.
      if(tab.pendingUrl)return {ok:false,code:'SOURCE_CHANGED'};
      let top,frame;
      try{
        [top]=await chrome.scripting.executeScript({target:{tabId:sourceTabId,frameIds:[0]},func:()=>null});
        [frame]=await chrome.scripting.executeScript({target:sourceTarget(source),func:()=>null});
      }catch(error){return {ok:false,code:sourceErrorCode(error)};}
      if(top?.documentId!==job.sourcePageDocumentId)return {ok:false,code:'SOURCE_CHANGED'};
      if(frame?.documentId!==source.documentId)return {ok:false,code:'SOURCE_CHANGED'};
      return {ok:true,source,sourceTabId,tab};
    };
    const checked=await pinned();if(!checked.ok)return checked;
    if(message.type==='VERIFY_SOURCE_DOCUMENT')return {ok:true};
    if(message.type==='FOCUS_SOURCE_TAB'){
      try{await chrome.tabs.update(checked.sourceTabId,{active:true});return {ok:true};}
      catch(error){return {ok:false,code:sourceErrorCode(error)};}
    }
    const raw=message.groups;
    if(!Array.isArray(raw)||raw.length>256)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
    const groups=[],ids=new Set();let contexts=0,payloadChars=0;
    for(const value of raw){
      if(!value||!Number.isSafeInteger(value.id)||value.id<1||ids.has(value.id)||value.supported!==true||typeof value.truncated!=='boolean'||!Array.isArray(value.contexts))return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
      ids.add(value.id);
      let keyURL;try{keyURL=new URL(value.keyURL);}catch{return {ok:false,code:'KEY_SNAPSHOT_INVALID'};}
      if(keyURL.protocol!=='https:'||keyURL.href!==value.keyURL||keyURL.username||keyURL.password)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
      payloadChars+=keyURL.href.length;if(payloadChars>1_500_000)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
      if(value.contexts.length>10000-contexts)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
      const cleanContexts=[];
      for(const context of value.contexts){
        const clean=checkedKeyContext(context);if(!clean)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
        const parsed=new URL(clean.url);if(parsed.username||parsed.password)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
        contexts++;payloadChars+=clean.url.length+clean.sequence.length+80;
        if(payloadChars>1_500_000)return {ok:false,code:'KEY_SNAPSHOT_INVALID'};
        cleanContexts.push(clean);
      }
      groups.push({id:value.id,keyURL:keyURL.href,startSeconds:Number.isFinite(value.startSeconds)&&value.startSeconds>=0?value.startSeconds:0,
        supported:true,truncated:value.truncated,contexts:cleanContexts});
    }
    const operationKey=message.jobId+':'+operationId;
    if(snapshotOperations.has(operationKey))return {ok:false,code:'PAGE_BUSY'};
    const controller=new AbortController();snapshotOperations.set(operationKey,{controller,jobId:message.jobId,tabId:sender.tab.id,sourceTabId:checked.sourceTabId});
    let scan;
    try{
      const results=await chrome.scripting.executeScript({target:sourceTarget(checked.source),world:'MAIN',func:inspectPlayerKeyCache,args:[job.url,groups]});
      if(controller.signal.aborted){const currentSource=await pinned();return currentSource.ok?{ok:false,code:'PAGE_CANCELED'}:currentSource;}
      scan=results.find(result=>result.documentId===checked.source.documentId&&result.frameId===checked.source.frameId)?.result;
      if(!scan)return {ok:false,code:'SOURCE_FRAME_GONE'};
      const after=await pinned();if(!after.ok)return after;
      const current=(await chrome.storage.session.get(jobKey))[jobKey];
      let saveTab;try{saveTab=await chrome.tabs.get(sender.tab.id);}catch{}
      if(!current||current.tabId!==job.tabId||current.saveDocumentId!==job.saveDocumentId||saveTab?.url!==sender.url)return {ok:false,code:'SOURCE_JOB_EXPIRED'};
      const states=Array.isArray(scan.states)?scan.states.filter(item=>ids.has(item.id)&&['confirmed','unconfirmed','unavailable'].includes(item.state)).map(item=>({id:item.id,state:item.state})):[];
      return {ok:true,states};
    }catch(error){if(controller.signal.aborted){const currentSource=await pinned();return currentSource.ok?{ok:false,code:'PAGE_CANCELED'}:currentSource;}return {ok:false,code:sourceErrorCode(error)};}
    finally{snapshotOperations.delete(operationKey);}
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
    const result = await sourceTransfer({...job,jobId:message.jobId},message.action,message.transferId,url,message.range || null,purpose);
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
  if (message.type === 'LIST') {
    // The popup needs only whether routing context was captured, never its values.
    return {ok:true, ...state, items:state.items.map(({requestContext, ...item}) => ({...item, title:videoTitle(state,item), hasContext:!!contextHeaders(requestContext, item.url).length}))};
  }
  const item = state.items.find(v => v.id === message.id);
  if (!item) throw new Error('영상 목록이 바뀌었습니다. 다시 찾아 주세요.');
  if ((message.type === 'DOWNLOAD' && item.kind === 'file') || (message.type === 'OPEN_HLS' && item.kind === 'hls')) {
    const tab = await chrome.tabs.get(tabId);
    let sourcePageDocumentId;
    // Refresh the main page title at the user's save click, including SPA pages.
    try {
      const [result] = await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:globalThis.__videoCatcherReadTitle});
      sourcePageDocumentId=result?.documentId;
      state.frames ||= {};
      state.frames['0'] = {...state.frames['0'],title:titleCandidate(result?.result)};
    } catch {}
    const jobId = crypto.randomUUID();
    await chrome.storage.session.set({[`job:${jobId}`]: {kind:item.kind, url:item.url, mime:item.mime || '', requestContext:item.requestContext || null, sourceDocument:item.sourceDocument || null, sourceTabId:tabId,sourcePageURL:tab.url,sourcePageDocumentId,allowedOrigins:[new URL(item.url).origin],httpAllowed:false,networkAcknowledged:false,version:chrome.runtime.getManifest().version, title:videoTitle(state,item,tab.title || 'video'), created:Date.now()}});
    const created = await chrome.tabs.create({url: chrome.runtime.getURL(`${item.kind === 'file' ? 'file' : 'hls'}.html#${jobId}`)});
    await chrome.storage.session.set({[`job-tab:${created.id}`]: jobId});
    return {ok: true};
  }
  throw new Error('지원하지 않는 동작입니다.');
}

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
  const id=key.slice(4),url=chrome.runtime.getURL((job.kind==='file'?'file':'hls')+'.html#'+id);
  // The tabs permission is intentionally absent: extension-tab URLs can be redacted.
  // A persisted owner plus a live tab is retained; its exact document is checked on messages.
  const mapped=Object.entries(all).find(([key,value])=>key.startsWith('job-tab:') && value===id);
  const owner=job.tabId ?? (mapped ? Number(mapped[0].slice(8)) : undefined);
  const tab=tabs.find(t=>owner ? t.id===owner && (!t.url || t.url===url) : t.url===url);
  if((job.version && job.version!==version) || (!tab && (job.tabId || Date.now()-(job.created || 0)>120000))){await expireJob(id,job,job.tabId);continue;}
  if(!tab)continue;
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
 await removeRules(rules.filter(r=>!owned.has(r.id)).map(r=>r.id));
 const latest=await chrome.storage.session.get(null);
 for(const [key,id] of Object.entries(latest))if(key.startsWith('job-tab:') && !latest['job:'+id])await chrome.storage.session.remove(key);
}
const startup=serial(-3,reconcileJobs);
chrome.tabs.onUpdated.addListener((tabId,change)=>{
 if(!change.url)return;
 serial(-3,async()=>{
    await clearSourceBindings(tabId);
  const key='job-tab:'+tabId,id=(await chrome.storage.session.get(key))[key];if(!id)return;
  const job=(await chrome.storage.session.get('job:'+id))['job:'+id];
  if(job && change.url!==chrome.runtime.getURL((job.kind==='file'?'file':'hls')+'.html#'+id))await expireJob(id,job,tabId);
 });
});
