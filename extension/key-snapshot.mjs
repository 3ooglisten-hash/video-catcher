// Pre-save key-cache snapshot. This module only describes which KEY
// declarations the parsed playlist needs and where each declaration is first
// used. It never reads or returns key bytes; the save tab sends the target
// list to the background, and the MAIN-world presence check in player-key.mjs
// reports per-declaration visibility from the player's own cache.
//
// One target per KEY declaration id. Every segment the declaration applies to
// is listed as a context: the player may have loaded the key for a later
// segment of the same declaration even when the first segment's context is no
// longer present, so presence is confirmed when any one exact context
// (URL·sequence·range·IV) matches. Declarations are never merged by URL alone.

export function snapshotTargets(playlist){
  if(!playlist || !playlist.encrypted)return [];
  const targets=new Map(),seen=new Map();
  let elapsed=0;
  const add=(encryption,url,context)=>{
    if(!encryption || !Number.isSafeInteger(encryption.id) || encryption.id<1)return;
    if(typeof encryption.url!=='string' || typeof encryption.iv!=='string' || !/^[0-9a-f]{32}$/.test(encryption.iv))return;
    let target=targets.get(encryption.id);
    if(!target){
      target={keyId:encryption.id,keyURL:encryption.url,time:elapsed,contexts:[]};
      targets.set(encryption.id,target);seen.set(encryption.id,new Set());
    }
    const key=url+'\u0000'+context.sequence+'\u0000'+(context.range?context.range.start+':'+context.range.end:'')+'\u0000'+encryption.iv;
    if(seen.get(encryption.id).has(key))return;
    seen.get(encryption.id).add(key);
    target.contexts.push({...context,iv:encryption.iv});
  };
  for(const segment of playlist.segments || []){
    if(segment.init?.encryption)add(segment.init.encryption,segment.init.url,{url:segment.init.url,sequence:'initSegment',range:segment.init.range || null});
    if(segment.encryption)add(segment.encryption,segment.url,{url:segment.url,sequence:segment.sequence,range:segment.range || null});
    if(Number.isFinite(segment.duration))elapsed+=segment.duration;
  }
  if(playlist.init?.encryption)add(playlist.init.encryption,playlist.init.url,{url:playlist.init.url,sequence:'initSegment',range:playlist.init.range || null});
  return [...targets.values()];
}
