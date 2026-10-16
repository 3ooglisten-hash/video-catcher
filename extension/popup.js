import './page-session.mjs';
import {formatBytes} from './media.mjs';
import {diagnostic} from './download-utils.mjs';
import {icon,buttonLabel} from './ui-elements.mjs';
const $=id=>document.getElementById(id);
let tab,fingerprint='',refreshing=false,scanError='';
const cards=new Map();
const names={file:'동영상 파일',hls:'HLS 스트리밍',dash:'DASH 스트리밍'};
function status(text,error=false){$('status').textContent=text;$('status').classList.toggle('error',error);}
async function send(type,id){const reply=await chrome.runtime.sendMessage({type,tabId:tab.id,id});if(!reply?.ok)throw new Error(reply?.error||'확장프로그램을 다시 열어 주세요.');return reply;}
function make(tag,className,text=''){const node=document.createElement(tag);node.className=className;node.textContent=text;return node;}
async function clickAction(button,action){button.disabled=true;try{await action();}catch(error){status(error.message,true);}finally{button.disabled=false;}}
function card(item,index){
 const node=make('article','media-card');node.dataset.id=item.id;
 const top=make('div','card-top'),format=make('span','format');top.append(icon('media'),format);
 const title=make('h3','media-title');title.tabIndex=0;
 const metadata=make('p','metadata'),address=make('p','address');
 node.append(top,title,metadata,address);
 if(item.kind==='dash')node.append(make('p','small-note','DASH는 주소 복사만 지원합니다.'));
 const actions=make('div','actions'),copy=make('button','text-button copy-action');buttonLabel(copy,'주소 복사','copy');
 const copyGroup=make('div','copy-group'),copyHint=make('span','copy-hint','토큰 포함 가능');
 copyHint.id='copy-hint-'+item.id;copy.setAttribute('aria-describedby',copyHint.id);copyGroup.append(copy,copyHint);
 const feedback=make('p','inline-feedback');feedback.setAttribute('role','status');feedback.hidden=true;
 let feedbackTimer;
 copy.addEventListener('click',()=>clickAction(copy,async()=>{
  await navigator.clipboard.writeText(item.url);clearTimeout(feedbackTimer);
  feedback.textContent='주소를 복사했습니다.';feedback.hidden=false;
  feedbackTimer=setTimeout(()=>{feedback.hidden=true;feedback.textContent='';},2500);
 }));actions.append(copyGroup);
 if(item.kind!=='dash'){
  const save=make('button','primary');buttonLabel(save,'저장 설정','arrow');
  save.addEventListener('click',()=>clickAction(save,async()=>{await send(item.kind==='hls'?'OPEN_HLS':'DOWNLOAD',item.id);feedback.textContent='저장 설정을 새 탭에서 열었습니다.';feedback.hidden=false;}));actions.append(save);
 }
 node.append(actions,feedback);
 node.update=(next,i)=>{
  Object.assign(item,next);title.textContent=item.title||`${names[item.kind]} ${i+1}`;title.title=title.textContent;
  format.textContent=item.kind==='file'?(item.mime?.split('/')[1]?.split(';')[0]||new URL(item.url).pathname.match(/\.([a-z0-9]+)$/i)?.[1]||'VIDEO').toUpperCase():item.kind.toUpperCase();
  let playing=top.querySelector('.playing');if(item.playing&&!playing){playing=make('span','playing','재생 중');top.append(playing);}else if(!item.playing)playing?.remove();
  metadata.textContent=[item.width&&item.height?`${item.width} × ${item.height}`:'',item.kind==='file'?formatBytes(item.size):'', '오디오 미확인'].filter(Boolean).join(' · ');
  address.textContent=new URL(item.url).hostname+' · '+(item.source==='player'?'플레이어에서 확인':'요청 기록에서 발견');
 };node.update(item,index);return node;
}
async function update(){
 if(!tab?.id||refreshing)return;
 const state=await send('LIST');
 const next=JSON.stringify([state.items.map(({lastSeen,firstSeen,...item})=>item),state.frames,scanError]);
 if(next===fingerprint)return;fingerprint=next;
 const items=state.items.sort((a,b)=>Number(!!b.playing)-Number(!!a.playing)||Number(b.kind==='hls')-Number(a.kind==='hls')||a.firstSeen-b.firstSeen);
 const ids=new Set(items.map(item=>item.id)),scroll=document.scrollingElement.scrollTop;
 for(const [id,node] of cards)if(!ids.has(id)){node.remove();cards.delete(id);}
 for(const [index,item] of items.entries()){let node=cards.get(item.id);if(!node){node=card(item,index);cards.set(item.id,node);$('list').append(node);}else node.update(item,index);}
 // Existing nodes, focused controls and in-flight actions survive polling.
 if(!$('list').contains(document.activeElement))for(const [index,item] of items.entries()){const node=cards.get(item.id);if($('list').children[index]!==node)$('list').insertBefore(node,$('list').children[index]||null);}
 document.scrollingElement.scrollTop=scroll;
 $('empty').hidden=items.length>0;$('copy-note').hidden=!items.length;
 const frames=Object.values(state.frames),encrypted=frames.some(v=>v.encrypted),blob=frames.some(v=>v.blob),protectedPage=!/^https?:\/\//.test(tab.url||'');
 $('notice').hidden=!encrypted||!items.length;
 $('notice').textContent=encrypted?'보호된 영상 신호도 감지되었습니다. DRM 영상은 저장할 수 없습니다.':'';
 if(items.length){status(`영상 ${items.length}개를 찾았습니다.`);return;}
 const empty=protectedPage?['이 페이지에서는 사용할 수 없어요','브라우저 설정이나 스토어 대신 영상이 있는 일반 웹페이지를 열어 주세요.','PROTECTED_PAGE']:scanError?['페이지에 접근하지 못했어요','사이트 접근 권한을 확인하고 페이지를 새로고침한 뒤 다시 찾아 주세요.','SCAN_UNAVAILABLE']:encrypted?['보호된 영상입니다','DRM 영상의 저장은 지원하지 않습니다.','PROTECTED_MEDIA']:blob?['원본 영상 주소를 찾고 있어요','재생은 감지했지만 저장 가능한 주소는 아직 없습니다. 잠시 재생한 뒤 다시 찾아 주세요.','BLOB_WITHOUT_PLAYLIST']:['영상을 재생해 주세요','재생한 뒤 ‘다시 찾기’를 누르세요.','NO_MEDIA_DETECTED'];
 $('empty-title').textContent=empty[0];$('empty-description').textContent=empty[1];$('empty').dataset.state=empty[2];
 $('empty-note').hidden=protectedPage||encrypted;status(scanError||protectedPage?'감지할 수 없는 페이지':'감지된 영상이 없습니다.',!!scanError&&!protectedPage);
}
async function refresh(){
 if(!tab||refreshing)return;refreshing=true;$('refresh').disabled=true;status('영상을 다시 찾고 있습니다.');
 try{await send('SCAN');scanError='';}catch{scanError='SCAN_UNAVAILABLE';}
 finally{refreshing=false;$('refresh').disabled=false;fingerprint='';await update();}
}
$('refresh').addEventListener('click',()=>refresh().catch(error=>status(error.message,true)));
$('help').addEventListener('click',()=>chrome.tabs.create({url:chrome.runtime.getURL('help.html')}));
$('detection-diagnostic').addEventListener('click',async()=>{
 try{
  const state=await send('LIST'),frames=Object.values(state.frames);
  const counts=Object.fromEntries(['videoCount','playingCount','blobPlayers','configuredPlayers','requestCount','playlistHints'].map(name=>[name,frames.reduce((sum,frame)=>sum+(frame.detection?.[name]||0),0)]));
  const report=diagnostic({url:tab.url,kind:'detection'},scanError||(state.items.length?'':frames.some(frame=>frame.blob)?'BLOB_WITHOUT_PLAYLIST':'NO_MEDIA_DETECTED'),'scan',{frameCount:frames.length,...counts,detectedFiles:state.items.filter(item=>item.kind==='file').length,detectedHls:state.items.filter(item=>item.kind==='hls').length,detectedDash:state.items.filter(item=>item.kind==='dash').length,encrypted:frames.some(frame=>frame.encrypted)});
  $('diagnostic-text').textContent=report;await navigator.clipboard.writeText(report);$('diagnostic-status').textContent='감지 진단을 복사했습니다. 주소·토큰·페이지 제목은 포함하지 않습니다.';
 }catch{$('diagnostic-detail').hidden=false;$('diagnostic-detail').open=true;$('diagnostic-status').textContent='아래 진단 내용을 선택해 복사해 주세요.';$('diagnostic-text').focus();}
});
try{[tab]=await chrome.tabs.query({active:true,currentWindow:true});$('page-title').textContent=tab?.title||'현재 탭';$('page-title').title=$('page-title').textContent;await refresh();}catch(error){status(error.message,true);}
setInterval(()=>update().catch(()=>{}),1200);
