const http=require('http'),fs=require('fs'),path=require('path');
const root=require('path').resolve(__dirname,'../..');let flakyCount={};
http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');let p=u.pathname;const seg404=p.startsWith('/flakyseg/');if(seg404)p=p.slice(9);if(seg404&&p.endsWith('seg003.ts')&&!flakyCount['seg404'+p]){flakyCount['seg404'+p]=1;res.writeHead(404);return res.end();}
  const noRange0=p.startsWith('/norange/');if(noRange0)p=p.slice(8);const flaky=p.startsWith('/flaky/');if(flaky)p=p.slice(6);
  const noRange=noRange0;
  const f=path.join(root,p);if(!fs.existsSync(f)){res.writeHead(404);return res.end();}
  const size=fs.statSync(f).size;const types={'.html':'text/html','.mjs':'text/javascript','.js':'text/javascript','.m3u8':'application/vnd.apple.mpegurl','.mp4':'video/mp4','.ts':'video/mp2t'};
  const headers={'content-type':types[path.extname(f)]||'application/octet-stream','etag':'"v1"','accept-ranges':'bytes','cache-control':'no-store'};
  let start=0,end=size-1,status=200;const m=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
  if(m&&!noRange){start=+m[1];end=m[2]?+m[2]:size-1;status=206;headers['content-range']=`bytes ${start}-${end}/${size}`;}
  headers['content-length']=end-start+1;res.writeHead(status,headers);
  const stream=fs.createReadStream(f,{start,end});
  if(flaky&&!flakyCount[p]){flakyCount[p]=1;let sent=0;stream.on('data',c=>{sent+=c.length;if(sent>20*1024*1024){stream.destroy();req.socket.destroy();}});}
  stream.pipe(res);
}).listen(8766);
