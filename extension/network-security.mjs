import {httpURL} from './media.mjs';
import {hlsError} from './hls-errors.mjs';

const localSuffixes=['.localhost','.local','.internal','.lan','.home.arpa','.test','.invalid','.example'];
function privateIPv4(host){
  const parts=host.split('.');
  if(parts.length!==4 || parts.some(part=>!/^\d{1,3}$/.test(part) || Number(part)>255))return false;
  const [a,b,c]=parts.map(Number);
  return a===0 || a===10 || a===127 || (a===100 && b>=64 && b<=127) ||
    (a===169 && b===254) || (a===172 && b>=16 && b<=31) ||
    (a===192 && ((b===0 && c<=2) || b===168 || (b===88 && c===99))) ||
    (a===198 && (b===18 || b===19 || (b===51 && c===100))) ||
    (a===203 && b===0 && c===113) || a>=224;
}
function ipv6Groups(host){
  let value=host.toLowerCase();
  const dot=value.lastIndexOf(':');
  if(value.includes('.') && dot>=0){
    const tail=value.slice(dot+1).split('.');
    if(tail.length!==4 || tail.some(part=>!/^\d{1,3}$/.test(part)||Number(part)>255))return null;
    const [a,b,c,d]=tail.map(Number);
    value=value.slice(0,dot+1)+(((a<<8)|b).toString(16))+':'+(((c<<8)|d).toString(16));
  }
  const halves=value.split('::');
  if(halves.length>2)return null;
  const left=halves[0]?halves[0].split(':'):[],right=halves.length===2&&halves[1]?halves[1].split(':'):[];
  if([...left,...right].some(part=>! /^[0-9a-f]{1,4}$/.test(part)))return null;
  const missing=8-left.length-right.length;
  if((halves.length===1 && missing!==0)||(halves.length===2 && missing<1))return null;
  return [...left,...Array(missing).fill('0'),...right].map(part=>parseInt(part,16));
}
function privateIPv6(host){
  const groups=ipv6Groups(host);if(!groups)return true;
  // Only globally-routable unicast space is allowed for extension-origin fetches.
  const first=groups[0];
  if(first<0x2000 || first>0x3fff)return true;
  if(first===0x2001 && (groups[1]===0x0db8 || groups[1]<0x0200))return true;
  // 6to4 can encode an IPv4 destination; documentation/legacy space is not
  // a normal public media endpoint either.
  if(first===0x2002 || first===0x3ffe || first===0x3fff)return true;
  return false;
}

// Lexically known local/reserved targets are rejected before any fetch. DNS
// rebinding is additionally blocked by targetAddressSpace:'public' in Chromium.
export function isLocalNetworkURL(value){
  const safe=httpURL(value);if(!safe)return true;
  const host=new URL(safe).hostname.toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
  if(host==='localhost' || localSuffixes.some(suffix=>host.endsWith(suffix)))return true;
  if(host.includes(':'))return privateIPv6(host);
  if(!host.includes('.'))return true;
  if(/^\d+(?:\.\d+){0,3}$/.test(host))return privateIPv4(host);
  return false;
}

export function supportsPublicAddressSpace(RequestType=globalThis.Request){
  try{
    if(typeof RequestType!=='function')return false;
    const request=new RequestType('https://video-catcher.invalid/',{targetAddressSpace:'public'});
    return request.targetAddressSpace==='public';
  }catch{return false;}
}

export function assertRequestTarget(value,{allowHttp=false,allowedOrigins,purpose='media'}={}){
  const safe=httpURL(value);
  if(!safe)throw hlsError('REQUEST_URL_INVALID','지원하지 않는 영상 서버 주소입니다.');
  const target=new URL(safe);
  if(target.protocol==='http:' && !allowHttp)throw hlsError('HTTP_NOT_ALLOWED','암호화되지 않은 HTTP 요청은 기본 차단했습니다. 이 저장 작업에서만 HTTP를 허용하거나 HTTPS 영상 주소를 선택해 주세요.');
  if(target.protocol==='http:' && purpose==='key')throw hlsError('HTTP_KEY_BLOCKED','암호화 키는 HTTP로 요청하지 않습니다. HTTPS 재생목록을 사용해 주세요.');
  if(isLocalNetworkURL(safe))throw hlsError('LOCAL_NETWORK_BLOCKED','로컬·사설 네트워크 주소 요청을 차단했습니다. 내부 NAS 주소는 이 확장 프로그램의 외부 영상 저장 경로에서 지원하지 않습니다.');
  if(Array.isArray(allowedOrigins) && !allowedOrigins.includes(target.origin))throw hlsError('REQUEST_ORIGIN_NOT_APPROVED','재생목록이 새 서버를 참조해 요청을 보류했습니다. 화면에 표시된 서버를 확인하고 이 작업에서 허용해 주세요.');
  return safe;
}

export function assertNoRedirectResponse(response){
  if(response?.type==='opaqueredirect' || response?.status===0 || (response?.status>=300 && response.status<400)){
    response.body?.cancel().catch(()=>{});
    throw hlsError('REQUEST_REDIRECT_BLOCKED','서버가 다른 주소로 이동을 요청했습니다. 이동 전 목적지를 안전하게 확인할 수 없어 요청을 중단했습니다. 원본 페이지에서 영상을 새로고침한 뒤 다시 선택해 주세요.');
  }
}

export function extensionFetchOptions(url,options={},supports=supportsPublicAddressSpace(),policy={}){
  assertRequestTarget(url,policy);
  if(!supports)throw hlsError('NETWORK_SECURITY_UNAVAILABLE','이 브라우저에는 공개 서버 주소 검사가 없어 확장 프로그램의 직접 요청을 중단했습니다. 원본 페이지에서 다시 시도하거나 브라우저를 업데이트해 주세요.');
  return {...options,credentials:'omit',redirect:'manual',targetAddressSpace:'public'};
}

export function pageMayFetchURL(value,pageURL=globalThis.location?.href||'',policy={}){
  try{assertRequestTarget(value,policy);return true;}catch{return false;}
}
