// Join only on identical fragment payload and track metadata. Sequence numbers
// in mfhd can differ because the players started at different positions.
const mismatch = () => new Error('구간 경계가 일치하지 않습니다.');
const equal = (a,b) => a.length === b.length && a.every((byte,i)=>byte === b[i]);
async function bytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start,end).arrayBuffer());
}
function boxHeader(data, at) {
  if (at+8 > data.length) throw mismatch();
  const view = new DataView(data.buffer,data.byteOffset+at,data.length-at);
  const type = String.fromCharCode(...data.subarray(at+4,at+8));
  const shortSize=view.getUint32(0);
  if (shortSize === 1 && view.byteLength < 16) throw mismatch();
  const size=shortSize===1 ? Number(view.getBigUint64(8)) : shortSize;
  const header=shortSize===1 ? 16 : 8;
  if (!Number.isSafeInteger(size) || size < header) throw mismatch();
  return {type,size,header};
}
export async function fragmentIndex(blob) {
  const fragments=[];
  let moof, initEnd=0, offset=0, blockStart=-1, block=new Uint8Array();
  while (offset<blob.size) {
    if (offset<blockStart || offset+16>blockStart+block.length) {
      blockStart=offset;
      block=await bytes(blob,offset,offset+1024);
    }
    const {type,size,header}=boxHeader(block,offset-blockStart);
    if (offset+size>blob.size) throw mismatch();
    if (type==='moov') {
      if (initEnd || fragments.length || offset+size>1024**2) throw mismatch();
      initEnd=offset+size;
    }
    if (type==='moof') {
      if (moof || size>1024**2) throw mismatch();
      moof={start:offset, size, header};
    }
    if (type==='mdat') {
      if (!moof) throw mismatch();
      fragments.push({...moof,data:offset+header,end:offset+size});
      moof=null;
    }
    offset+=size;
  }
  if (!fragments.length || moof || !initEnd) throw mismatch();
  return {blob,fragments,init:await bytes(blob,0,initEnd)};
}
async function trackMetadata(index,fragment) {
  const data=await bytes(index.blob,fragment.start,fragment.start+fragment.size);
  let foundTrack=false;
  for (let at=fragment.header; at<data.length;) {
    const {type,size,header}=boxHeader(data,at);
    if (at+size>data.length) throw mismatch();
    if (type==='mfhd' && size===header+8) data.fill(0,at+header+4,at+size);
    if (type==='traf') {
      let timed=false;
      for (let child=at+header; child<at+size;) {
        const box=boxHeader(data,child);
        if (child+box.size>at+size) throw mismatch();
        if (box.type==='tfdt') timed=true;
        child+=box.size;
      }
      if (!timed) throw mismatch();
      foundTrack=true;
    }
    at+=size;
  }
  if (!foundTrack) throw mismatch();
  return data;
}
export async function findJoin(left,right) {
  if (!equal(left.init,right.init)) throw mismatch();
  for (const a of left.fragments.slice(-48).reverse()) {
    for (const b of right.fragments.slice(0,64)) {
      const length=a.end-a.data;
      if (length!==b.end-b.data || length>32*1024**2) continue;
      if (!equal(await trackMetadata(left,a),await trackMetadata(right,b))) continue;
      if (equal(await bytes(left.blob,a.data,a.end),await bytes(right.blob,b.data,b.end)))
        return [a.start,b.start];
    }
  }
  throw mismatch();
}
export async function joinTrackParts(blobs) {
  const indexes=await Promise.all(blobs.map(fragmentIndex)), parts=[];
  let start=0;
  for (let i=1;i<indexes.length;i++) {
    const [left,right]=await findJoin(indexes[i-1],indexes[i]).catch(error=>{
      // The right-hand player starts from a seek. Retry that boundary once.
      error.retryGroup=i;
      throw error;
    });
    if (left<=start) throw mismatch();
    parts.push(blobs[i-1].slice(start,left));
    start=right;
  }
  parts.push(blobs.at(-1).slice(start));
  return new Blob(parts);
}
