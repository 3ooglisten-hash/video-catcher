// Bound live-region updates and flush the latest count even if the network stalls.
export function progressStatus(show){
 let last=-Infinity,timer,pending;
 const cancel=()=>{clearTimeout(timer);timer=undefined;pending=undefined;};
 const emit=message=>{cancel();last=performance.now();show(message);};
 const update=(message,immediate=false)=>{
  const delay=500-(performance.now()-last);
  if(immediate || delay<=0){emit(message);return;}
  pending=message;if(!timer)timer=setTimeout(()=>emit(pending),delay);
 };
 update.cancel=cancel;return update;
}
