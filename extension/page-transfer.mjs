// This function is serialized by chrome.scripting into the source document's
// isolated world. Keep it self-contained; page scripts cannot access its state.
export async function pageTransfer(action, jobId, transferId, url, range, rootURL, expectedDocumentURL, allowedOrigins, allowHttp, purpose='media', ifRange=null) {
  const ipv6Groups=host=>{
    let value=host.toLowerCase();
    const dot=value.lastIndexOf(':');
    if(value.includes('.')&&dot>=0){
      const tail=value.slice(dot+1).split('.');
      if(tail.length!==4||tail.some(part=>!/^[0-9]{1,3}$/.test(part)||Number(part)>255))return null;
      const [a,b,c,d]=tail.map(Number);
      value=value.slice(0,dot+1)+(((a<<8)|b).toString(16))+':'+(((c<<8)|d).toString(16));
    }
    const halves=value.split('::');
    if(halves.length>2)return null;
    const left=halves[0]?halves[0].split(':'):[],right=halves.length===2&&halves[1]?halves[1].split(':'):[];
    if([...left,...right].some(part=>!/^[0-9a-f]{1,4}$/.test(part)))return null;
    const missing=8-left.length-right.length;
    if((halves.length===1&&missing!==0)||(halves.length===2&&missing<1))return null;
    return [...left,...Array(missing).fill('0'),...right].map(part=>parseInt(part,16));
  };
  const localTarget=value=>{
    let target;try{target=new URL(value);}catch{return true;}
    const host=target.hostname.toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
    if(host==='localhost'||!host.includes('.')||['.localhost','.local','.internal','.lan','.home.arpa','.test','.invalid','.example'].some(suffix=>host.endsWith(suffix)))return true;
    const parts=host.split('.');
    if(parts.length===4&&parts.every(part=>/^\d{1,3}$/.test(part)&&Number(part)<=255)){
      const [a,b,c]=parts.map(Number);
      return a===0||a===10||a===127||(a===100&&b>=64&&b<=127)||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||
        (a===192&&((b===0&&c<=2)||b===168||(b===88&&c===99)))||(a===198&&(b===18||b===19||(b===51&&c===100)))||(a===203&&b===0&&c===113)||a>=224;
    }
    if(host.includes(':')){
      const groups=ipv6Groups(host);if(!groups)return true;
      const [first,second]=groups;
      return first<0x2000||first>0x3fff||(first===0x2001&&(second<0x0200||second===0x0db8))||first===0x2002||first===0x3ffe||first===0x3fff;
    }
    return false;
  };
  const transfers = globalThis.__videoCatcherPageTransfers ||= new Map();
  const key = `${jobId}:${transferId}`;
  const arm = (entry,consumer=false) => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => entry.controller.abort(new DOMException(consumer?'Consumer expired':'Timeout',consumer?'ConsumerExpiredError':'TimeoutError')),consumer?300000:45000);
  };
  const dispose = entry => {
    clearTimeout(entry.timer);
    entry.controller.abort();
    entry.reader?.cancel().catch(() => {});
    transfers.delete(entry.key);
  };
  if (action === 'cancel-all') {
    for (const entry of transfers.values()) if (entry.jobId === jobId) dispose(entry);
    return {code:'PAGE_CANCELED'};
  }
  if (action === 'cancel') {
    const entry = transfers.get(key); if (entry) dispose(entry);
    return {code:'PAGE_CANCELED'};
  }
  let target;
  try{target=new URL(url);}catch{return {code:'REQUEST_URL_INVALID'};}
  if(!['http:','https:'].includes(target.protocol) || target.username || target.password)return {code:'REQUEST_URL_INVALID'};
  if(target.protocol==='http:' && !allowHttp)return {code:'HTTP_NOT_ALLOWED'};
  if(target.protocol==='http:' && purpose==='key')return {code:'HTTP_KEY_BLOCKED'};
  if(localTarget(url))return {code:'LOCAL_NETWORK_BLOCKED'};
  if(!Array.isArray(allowedOrigins) || !allowedOrigins.includes(target.origin))return {code:'REQUEST_ORIGIN_NOT_APPROVED'};
  if (expectedDocumentURL && location.href !== expectedDocumentURL) return {code:'SOURCE_CHANGED'};
  try {
    if (action === 'begin') {
      const same=value=>typeof value === 'string' && value.split('#')[0] === rootURL;
      const known = globalThis.__videoCatcherInspectMedia ? globalThis.__videoCatcherInspectMedia(rootURL).known :
        performance.getEntriesByType('resource').some(entry => same(entry.name)) ||
        [...document.querySelectorAll('video,video source')].some(node => same(node.currentSrc) || same(node.src));
      if (!known) return {code:'SOURCE_NOT_FOUND'};
      // The caller is the extension's own save tab. Only its active job can
      // request media; browser CORS, cookie and referrer policies still apply.
      for (const entry of transfers.values()) if (entry.jobId === jobId) dispose(entry);
      const controller = new AbortController();
      const entry = {key, jobId, controller, reader:null, pending:null, offset:0};
      arm(entry);
      transfers.set(key,entry);
      const fetchOptions={credentials:target.protocol==='https:'?'same-origin':'omit',referrerPolicy:purpose==='key'?'strict-origin-when-cross-origin':'origin',cache:'no-store',signal:controller.signal,headers:range ? {Range:range} : {},redirect:'manual'};
      if (range && typeof ifRange === 'string' && ifRange.length <= 1024 && /^"[^"\r\n]*"$/.test(ifRange)) fetchOptions.headers['If-Range'] = ifRange;
      try{
        const request=new Request(url,{targetAddressSpace:'public'});
        if(request.targetAddressSpace!=='public'){dispose(entry);return {code:'NETWORK_SECURITY_UNAVAILABLE'};}
        fetchOptions.targetAddressSpace='public';
      }catch{dispose(entry);return {code:'NETWORK_SECURITY_UNAVAILABLE'};}
      const response = await fetch(url,fetchOptions);
      if(response.type==='opaqueredirect' || response.status===0 || (response.status>=300 && response.status<400)){
        await response.body?.cancel().catch(()=>{});dispose(entry);return {code:'REQUEST_REDIRECT_BLOCKED'};
      }
      entry.reader = response.body?.getReader();
      arm(entry,true);
      return {code:'PAGE_STARTED', status:response.status, url:response.url || url,
        headers:['content-type','content-length','content-range','content-encoding','retry-after','etag','last-modified','accept-ranges'].flatMap(name => {
          const value = response.headers.get(name); return value === null ? [] : [[name,value]];
        })};
    }
    const entry = transfers.get(key);
    if (!entry) return {code:'PAGE_STREAM_EXPIRED'};
    entry.controller.signal.throwIfAborted();
    if(entry.reading)return {code:'PAGE_BUSY'};
    arm(entry);
    // Gather up to 1 MiB per round trip (about 1.4 MB base64), well below the
    // messaging limit, instead of one tiny network chunk per hop.
    const LIMIT=1048576,parts=[];let size=0;
    entry.reading=true;
    try{
      while(size<LIMIT){
        if(!entry.pending || entry.offset>=entry.pending.length){
          if(entry.ended)break;
          const result = entry.reader ? await entry.reader.read() : {done:true};
          entry.controller.signal.throwIfAborted();
          if(result.done){entry.ended=true;break;}
          entry.pending=result.value;entry.offset=0;arm(entry);
        }
        const piece=entry.pending.subarray(entry.offset,entry.offset+(LIMIT-size));
        entry.offset+=piece.length;size+=piece.length;parts.push(piece);
      }
    }finally{entry.reading=false;}
    if(!size){clearTimeout(entry.timer);entry.reader?.releaseLock();transfers.delete(key);return {code:'PAGE_DONE'};}
    const bytes=parts.length===1?parts[0]:new Uint8Array(size);
    if(parts.length>1){let at=0;for(const piece of parts){bytes.set(piece,at);at+=piece.length;}}
    // Timeout measures inactivity, not total duration. Ordinary files can take
    // minutes or hours while data continues to arrive and be written to disk.
    arm(entry,true);
    let binary='';
    for(let at=0;at<bytes.length;at+=32768)binary+=String.fromCharCode.apply(null,bytes.subarray(at,at+32768));
    return {code:'PAGE_CHUNK', data:btoa(binary)};
  } catch (error) {
    const entry = transfers.get(key); if (entry) dispose(entry);
    return {code:error.name === 'ConsumerExpiredError' ? 'PAGE_STREAM_EXPIRED' : error.name === 'TimeoutError' ? 'PAGE_TIMEOUT' : error.name === 'AbortError' ? 'PAGE_CANCELED' : 'PAGE_FETCH_FAILED'};
  }
}
