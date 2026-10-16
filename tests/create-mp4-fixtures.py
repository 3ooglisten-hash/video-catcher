"""Generate synthetic moving-pattern HLS only; requires a local FFmpeg binary."""
import os,subprocess,json,hashlib,shutil
from pathlib import Path
root=Path(__file__).resolve().parent.parent
dest=root/'tests/fixtures/mp4'
ff=Path(os.environ['FFMPEG_EXE'])
def generate(name,container='ts',audio=True,codec='libx264',bframes=0,width=160,height=96,seconds=6,cbr=False,lossless=False):
 folder=dest/name;folder.mkdir(parents=True,exist_ok=True)
 args=[str(ff),'-v','error','-y','-f','lavfi','-i',f'testsrc2=size={width}x{height}:rate=25']
 if audio:args+=['-f','lavfi','-i','sine=frequency=440:sample_rate=48000']
 args+=['-t',str(seconds),'-c:v',codec,'-preset','ultrafast' if codec=='libx265' or not bframes else 'medium','-g','50','-bf',str(bframes),'-pix_fmt','yuv420p']
 if codec=='libx265':args+=['-x265-params','log-level=error:keyint=50:min-keyint=50']
 else:args+=['-sc_threshold','0']
 if cbr:args+=['-b:v','10m','-minrate','10m','-maxrate','10m','-bufsize','10m','-x264-params','nal-hrd=cbr']
 if lossless:args+=['-crf','0']
 if audio:args+=['-c:a','aac','-b:a','64k']
 args+=['-f','hls','-hls_time','2','-hls_list_size','0','-hls_flags','discont_start']
 if container=='fmp4':args+=['-hls_segment_type','fmp4','-hls_fmp4_init_filename','init.mp4']
 args+=['-hls_segment_filename','part-%03d.'+('m4s' if container=='fmp4' else 'ts'),'list.m3u8']
 subprocess.run(args,cwd=folder,check=True,capture_output=True)
 return folder
for name,opts in [('ts',{}),('fmp4',{'container':'fmp4'}),('bframes',{'bframes':2}),('hevc',{'codec':'libx265','bframes':2}),('silent',{'audio':False}),('changed',{'width':320}),('large',{'seconds':2,'width':1280,'height':720,'lossless':True,'audio':False})]:generate(name,**opts)
for container in ['ts','fmp4']:
 src=dest/container;folder=dest/(container+'-reset');folder.mkdir(exist_ok=True)
 lines=['#EXTM3U','#EXT-X-VERSION:7','#EXT-X-TARGETDURATION:2']
 for group in ['a','b']:
  lines+=['#EXT-X-DISCONTINUITY']
  if container=='fmp4':
   shutil.copyfile(src/'init.mp4',folder/(group+'-init.mp4'));lines+=[f'#EXT-X-MAP:URI="{group}-init.mp4"']
  for p in sorted(src.glob('part-*')):
   shutil.copyfile(p,folder/(group+'-'+p.name));lines+=['#EXTINF:2,',group+'-'+p.name]
 (folder/'list.m3u8').write_text('\n'.join(lines+['#EXT-X-ENDLIST'])+'\n',encoding='utf8')
files={str(p.relative_to(dest)).replace('\\','/'):hashlib.sha256(p.read_bytes()).hexdigest() for p in dest.rglob('*') if p.is_file() and p.name!='SHA256.json'}
(dest/'SHA256.json').write_text(json.dumps(files,indent=2),encoding='utf8')
print('Generated',len(files),'synthetic fixture files')
