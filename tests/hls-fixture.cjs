// Locally generated moving-color H.264 fixture, with a minimal MPEG-TS mux.
// No external video, user media, website decoder or key material is bundled.
const crc=data=>{let crc=0xffffffff;for(const byte of data){crc^=byte<<24;for(let i=0;i<8;i++)crc=(crc&0x80000000)?(crc<<1)^0x04c11db7:crc<<1;}const out=Buffer.alloc(4);out.writeUInt32BE(crc>>>0);return out;};
function packets(pid,bytes,continuity){const output=[];for(let offset=0;offset<bytes.length;){const size=Math.min(184,bytes.length-offset),padding=184-size,packet=Buffer.alloc(188,0xff);packet[0]=0x47;packet[1]=(pid>>8)|(offset===0?0x40:0);packet[2]=pid&255;packet[3]=(padding?0x30:0x10)|((continuity.value++)&15);let start=4;if(padding){packet[4]=padding-1;if(padding>1)packet[5]=0;start+=padding;}bytes.copy(packet,start,offset,offset+size);offset+=size;output.push(packet);}return output;}
function timestamp(t){return Buffer.from([0x21|((t/0x40000000&7)<<1),(t>>22)&255,((t>>15)&127)*2+1,(t>>7)&255,(t&127)*2+1]);}
module.exports=async function makeTs(page){
 const chunks=await page.evaluate(async()=>{
  const config={codec:'avc1.42001e',width:160,height:96,framerate:15,bitrate:150000,latencyMode:'realtime',avc:{format:'annexb'}};
  if(!(await VideoEncoder.isConfigSupported(config)).supported)throw Error('H264 fixture encoder unavailable');
  const data=[];let error;
  const encoder=new VideoEncoder({output:chunk=>{const bytes=new Uint8Array(chunk.byteLength);chunk.copyTo(bytes);data.push({timestamp:chunk.timestamp,bytes:Array.from(bytes)});},error:e=>error=e});encoder.configure(config);
  const canvas=document.createElement('canvas');canvas.width=160;canvas.height=96;const ctx=canvas.getContext('2d');
  for(let i=0;i<30;i++){ctx.fillStyle='#256a50';ctx.fillRect(0,0,160,96);ctx.fillStyle='#ffffff';ctx.fillRect(i*4,20,20,40);const frame=new VideoFrame(canvas,{timestamp:Math.round(i*1000000/15),duration:66667});encoder.encode(frame,{keyFrame:i===0});frame.close();}
  await encoder.flush();encoder.close();if(error)throw error;return data;
 });
 const pat=Buffer.from([0,0xb0,13,0,1,0xc1,0,0,0,1,0xf0,0]),pmt=Buffer.from([2,0xb0,18,0,1,0xc1,0,0,0xe1,0,0xf0,0,0x1b,0xe1,0,0xf0,0]);
 const output=[...packets(0,Buffer.concat([Buffer.from([0]),pat,crc(pat)]),{value:0}),...packets(4096,Buffer.concat([Buffer.from([0]),pmt,crc(pmt)]),{value:0})],continuity={value:0};
 for(const chunk of chunks){const pts=Math.round(chunk.timestamp*0.09)+90000;output.push(...packets(256,Buffer.concat([Buffer.from([0,0,1,0xe0,0,0,0x80,0x80,5]),timestamp(pts),Buffer.from(chunk.bytes)]),continuity));}
 return Buffer.concat(output);
};
