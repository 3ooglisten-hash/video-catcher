import './source-reader.js';
// Only stable categories leave this module. Browser exception text can contain
// private URLs, so it must never be copied into the diagnostic report.
export function sourceErrorCode(error) {
  const message=String(error?.message || '');
  if (/no tab with id|invalid tab id|tab (?:was |is )?closed/i.test(message)) return 'SOURCE_TAB_CLOSED';
  if (/cannot access|missing host permission|not allowed to access|extensions gallery cannot|cannot be scripted/i.test(message)) return 'SOURCE_PERMISSION_DENIED';
  if (/no (?:frame|document) with|frame.*(?:removed|not found|does not exist)|document.*(?:unloaded|not found)|frame was removed/i.test(message)) return 'SOURCE_FRAME_GONE';
  return 'SOURCE_SCRIPT_FAILED';
}

export function sourceTarget(source) {
  return source.documentId ? {tabId:source.tabId,documentIds:[source.documentId]} : {tabId:source.tabId,frameIds:[source.frameId]};
}

// Serialized into an isolated world. This only inspects the current document;
// it does not fetch media, navigate the tab, or run website scripts.
export const inspectMediaSource = globalThis.__videoCatcherInspectMedia;

const pageURL=value=>{try{return new URL(value).href;}catch{return '';}};
const scanCounts=results=>({sourceFramesScanned:results.length,
  sourceVideoCount:results.reduce((sum,r)=>sum+(r.result?.videoCount || 0),0),
  sourcePlayingCount:results.reduce((sum,r)=>sum+(r.result?.playingCount || 0),0),
  sourceBlobPlayers:results.reduce((sum,r)=>sum+(r.result?.blobPlayers || 0),0),
  sourceShadowRoots:results.reduce((sum,r)=>sum+(r.result?.shadowCount || 0),0)});

// Return current player URLs for an explicit selection, never silently replace
// the chosen media with a different video or a resource found in page markup.
export async function findCurrentSources(job, api=chrome) {
  const tabId=job.sourceTabId ?? job.sourceDocument?.tabId;
  if (!Number.isInteger(tabId) || tabId<0) return {ok:false,code:'SOURCE_TAB_UNKNOWN'};
  let tab;
  try {tab=await api.tabs.get(tabId);} catch {return {ok:false,code:'SOURCE_TAB_CLOSED'};}
  if (tab.discarded) return {ok:false,code:'SOURCE_TAB_DISCARDED'};
  if (tab.pendingUrl) return {ok:false,code:'SOURCE_CHANGED'};
  if (!job.sourcePageDocumentId && (!job.sourcePageURL || pageURL(tab.url)!==pageURL(job.sourcePageURL))) return {ok:false,code:'SOURCE_CHANGED'};
  let results;
  try {results=await api.scripting.executeScript({target:{tabId,allFrames:true},func:inspectMediaSource,args:[job.url]});}
  catch(error) {return {ok:false,code:sourceErrorCode(error)};}
  const top=results.find(result=>result.frameId===0);
  if(job.sourcePageDocumentId ? top?.documentId!==job.sourcePageDocumentId : pageURL(top?.result?.documentURL)!==pageURL(job.sourcePageURL))return {ok:false,code:'SOURCE_CHANGED'};
  const candidates=[];
  for (const result of results) {
    if (!result.documentId || !Number.isInteger(result.frameId)) continue;
    for (const player of result.result?.players || []) {
      if (player.encrypted || !/^https?:/i.test(player.url) || /\.(m3u8?|mpd)(?:[?#]|$)/i.test(player.url)) continue;
      if (candidates.some(item=>item.url===player.url && item.sourceDocument.documentId===result.documentId)) continue;
      candidates.push({...player,sourceDocument:{tabId,frameId:result.frameId,documentId:result.documentId,documentURL:result.result.documentURL}});
    }
  }
  candidates.sort((a,b)=>Number(b.playing)-Number(a.playing));
  return {ok:true,candidates:candidates.slice(0,20),diagnostics:scanCounts(results)};
}

export async function resolveSource(job, api=chrome) {
  const tabId=job.sourceTabId ?? job.sourceDocument?.tabId;
  const failure=(code,phase,extra={})=>({ok:false,code,diagnostics:{sourceCheck:phase,sourceResolution:'failed',...extra}});
  if (!Number.isInteger(tabId) || tabId<0) return failure('SOURCE_TAB_UNKNOWN','tab-check');
  let tab;
  try { tab=await api.tabs.get(tabId); }
  catch { return failure('SOURCE_TAB_CLOSED','tab-check'); }
  if (tab.discarded) return failure('SOURCE_TAB_DISCARDED','tab-check');
  if (tab.pendingUrl) return failure('SOURCE_CHANGED','page-check');
  if (!job.sourcePageDocumentId && job.sourcePageURL && pageURL(tab.url)!==pageURL(job.sourcePageURL)) return failure('SOURCE_CHANGED','page-check');
  if(job.sourcePageDocumentId){
    try {const [top]=await api.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>null});
      if(top?.documentId!==job.sourcePageDocumentId)return failure('SOURCE_CHANGED','page-check');
    }catch(error){return failure(sourceErrorCode(error),'page-check');}
  }
  const source=job.sourceDocument;
  let initialSourceError='SOURCE_FRAME_GONE';
  const selected=(result,resolution,matches=1)=>({ok:true,source:{tabId,frameId:result.frameId,documentId:result.documentId,documentURL:result.result.documentURL},
    diagnostics:{sourceCheck:'ready',sourceResolution:resolution,sourceMatches:matches,sourceEvidence:result.result.evidence || 'unknown',
      ...scanCounts([result]),...(job.sourceSelection?{sourceSelection:job.sourceSelection}:{}),...(resolution==='rediscovered-frame'?{initialSourceError}:{})}});
  const valid=result=>result?.result && Number.isInteger(result.frameId) && result.frameId>=0 && typeof result.result.documentURL==='string';
  if (source?.tabId===tabId && Number.isInteger(source.frameId) && source.frameId>=0) {
    try {
      const results=await api.scripting.executeScript({target:sourceTarget(source),func:inspectMediaSource,args:[job.url]});
      const result=results.find(valid);
      if (result?.result.known) return selected(result,'original-document');
      initialSourceError=result ? 'SOURCE_NOT_FOUND' : 'SOURCE_SCRIPT_FAILED';
    } catch(error) { initialSourceError=sourceErrorCode(error); }
  }
  // Jobs from older versions lack a top-page identity. Never guess a new page.
  if (!job.sourcePageURL) return failure(initialSourceError,'document-check');
  let results;
  try { results=await api.scripting.executeScript({target:{tabId,allFrames:true},func:inspectMediaSource,args:[job.url]}); }
  catch(error) { return failure(sourceErrorCode(error),'frame-scan',{initialSourceError}); }
  const top=results.find(result=>result.frameId===0);
  if (!top?.result || (job.sourcePageDocumentId ? top.documentId!==job.sourcePageDocumentId : pageURL(top.result.documentURL)!==pageURL(job.sourcePageURL))) return failure('SOURCE_CHANGED','page-check',{initialSourceError});
  const matches=results.filter(result=>valid(result) && result.result.known);
  const rank=result=>(result.result.playing?100:0)+(result.result.player?50:0)+(result.frameId===source?.frameId?5:0);
  matches.sort((a,b)=>rank(b)-rank(a));
  if (!matches.length) return failure('SOURCE_NOT_FOUND','frame-scan',{initialSourceError,sourceMatches:0,...scanCounts(results)});
  if (matches.length>1 && rank(matches[0])===rank(matches[1])) return failure('SOURCE_AMBIGUOUS','frame-scan',{initialSourceError,sourceMatches:matches.length,...scanCounts(results)});
  return selected(matches[0],'rediscovered-frame',matches.length);
}
