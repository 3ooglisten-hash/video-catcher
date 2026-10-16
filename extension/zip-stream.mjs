// ZIP STORE + ZIP64 data descriptors. No compression or media buffering.
// Sizes/offsets stay BigInt; only bounded per-entry directory metadata is kept.
const encoder=new TextEncoder();
const crcTable=Uint32Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=(n>>>1)^((n&1)?0xedb88320:0);return n>>>0;});
function record(length,signature){const bytes=new Uint8Array(length),view=new DataView(bytes.buffer);view.setUint32(0,signature,true);return {bytes,view};}
function zip64Extra(size,offset){const {bytes,view}=record(offset===undefined?20:28,0);view.setUint16(0,1,true);view.setUint16(2,bytes.length-4,true);view.setBigUint64(4,size,true);view.setBigUint64(12,size,true);if(offset!==undefined)view.setBigUint64(20,offset,true);return bytes;}
export class ZipWriter {
  constructor(writable,{signal,maxEntries=20002}={}){this.sink=writable;this.signal=signal;this.maxEntries=maxEntries;this.position=0n;this.entries=[];this.names=new Set();this.active=null;this.finished=false;this.aborted=false;}
  async put(bytes){this.signal?.throwIfAborted();if(this.finished||this.aborted)throw new Error('ZIP is closed');await this.sink.write(bytes);this.position+=BigInt(bytes.length);}
  async start(name){
    if(this.active||this.entries.length>=this.maxEntries||this.names.has(name)||! /^(?:media\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(name)||name.includes('..'))throw new Error('Invalid ZIP entry');
    this.names.add(name);const encoded=encoder.encode(name),extra=zip64Extra(0n),offset=this.position;
    const {bytes,view}=record(30,0x04034b50);view.setUint16(4,45,true);view.setUint16(6,0x0808,true);view.setUint16(12,0x21,true);view.setUint32(18,0xffffffff,true);view.setUint32(22,0xffffffff,true);view.setUint16(26,encoded.length,true);view.setUint16(28,extra.length,true);
    this.active={name:encoded,offset,size:0n,crc:0xffffffff};await this.put(bytes);await this.put(encoded);await this.put(extra);
  }
  async write(bytes){
    if(!this.active||!(bytes instanceof Uint8Array))throw new Error('ZIP entry is not open');
    await this.put(bytes);let crc=this.active.crc;for(const b of bytes)crc=(crc>>>8)^crcTable[(crc^b)&255];this.active.crc=crc>>>0;this.active.size+=BigInt(bytes.length);
  }
  async end(){
    if(!this.active)throw new Error('ZIP entry is not open');const entry=this.active;entry.crc=(entry.crc^0xffffffff)>>>0;
    const {bytes,view}=record(24,0x08074b50);view.setUint32(4,entry.crc,true);view.setBigUint64(8,entry.size,true);view.setBigUint64(16,entry.size,true);await this.put(bytes);this.entries.push(entry);this.active=null;
  }
  async add(name,bytes){await this.start(name);await this.write(bytes);await this.end();}
  async close(){
    if(this.active||this.finished||this.aborted)throw new Error('ZIP cannot be committed');
    const centralOffset=this.position;
    for(const e of this.entries){
      const extra=zip64Extra(e.size,e.offset),{bytes,view}=record(46,0x02014b50);
      view.setUint16(4,45,true);view.setUint16(6,45,true);view.setUint16(8,0x0808,true);view.setUint16(14,0x21,true);view.setUint32(16,e.crc,true);view.setUint32(20,0xffffffff,true);view.setUint32(24,0xffffffff,true);view.setUint16(28,e.name.length,true);view.setUint16(30,extra.length,true);view.setUint32(42,0xffffffff,true);
      await this.put(bytes);await this.put(e.name);await this.put(extra);
    }
    const centralSize=this.position-centralOffset,zip64Offset=this.position;
    const end=record(56,0x06064b50);end.view.setBigUint64(4,44n,true);end.view.setUint16(12,45,true);end.view.setUint16(14,45,true);end.view.setBigUint64(24,BigInt(this.entries.length),true);end.view.setBigUint64(32,BigInt(this.entries.length),true);end.view.setBigUint64(40,centralSize,true);end.view.setBigUint64(48,centralOffset,true);await this.put(end.bytes);
    const locator=record(20,0x07064b50);locator.view.setBigUint64(8,zip64Offset,true);locator.view.setUint32(16,1,true);await this.put(locator.bytes);
    const legacy=record(22,0x06054b50);legacy.view.setUint16(8,0xffff,true);legacy.view.setUint16(10,0xffff,true);legacy.view.setUint32(12,0xffffffff,true);legacy.view.setUint32(16,0xffffffff,true);await this.put(legacy.bytes);
    this.signal?.throwIfAborted();await this.sink.close();this.finished=true;
  }
  async abort(){if(this.finished||this.aborted)return;this.aborted=true;await this.sink.abort();}
}
