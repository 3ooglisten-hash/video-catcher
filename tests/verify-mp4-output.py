"""Independent FFmpeg/ffprobe verification of files saved by the real extension.
FFmpeg is a test dependency only, never part of the extension.
"""
import os,subprocess,json,sys
from pathlib import Path
root=Path(__file__).resolve().parent.parent
ff=Path(os.environ['FFMPEG_EXE']);probe=ff.with_name('ffprobe.exe')
folder=root/'work/mp4-output'/sys.argv[1]
def run(args):
 p=subprocess.run([str(x) for x in args],capture_output=True)
 if p.returncode:raise RuntimeError(p.stderr.decode('utf8','replace'))
 return p.stdout
def frames(file):
 data=run([ff,'-v','error','-i',file,'-map','0:v','-fps_mode','passthrough','-f','framemd5','-']).decode()
 return [l.split(',')[-1].strip() for l in data.splitlines() if l and not l.startswith('#')]
def inspect(file):
 return json.loads(run([probe,'-v','error','-show_streams','-show_format','-show_packets','-show_data_hash','sha256','-of','json',file]))
report=[]
for output in sorted(folder.glob('*.mp4')):
 name=output.stem;source=root/'tests/fixtures/mp4'/('ts' if name in ['aes','page','fallback'] else name)/'list.m3u8'
 # Reset fixtures repeat the exact six-second base twice. Compare each period
 # independently: FFmpeg's local HLS reader can itself skip reset fMP4 samples.
 repeat=2 if name.endswith('-reset') else 1
 if repeat==2:source=root/'tests/fixtures/mp4'/name.removesuffix('-reset')/'list.m3u8'
 original=inspect(source);result=inspect(output)
 hashes=frames(source)*repeat;saved=frames(output);assert saved==hashes,(name,'decoded video mismatch',len(saved),len(hashes))
 audio=lambda d:[p['data_hash'] for p in d['packets'] if d['streams'][p['stream_index']]['codec_type']=='audio']
 assert len(audio(original))*repeat==len(audio(result)),(name,'audio packet count mismatch')
 if audio(original):
  # TS demux packets still contain ADTS headers; remove framing only before
  # comparing the compressed AAC payloads. This command never encodes audio.
  payload=lambda f:run([ff,'-v','error','-i',f,'-map','0:a','-c:a','copy','-bsf:a','aac_adtstoasc','-f','data','-'])
  assert payload(source)*repeat==payload(output),(name,'AAC compressed payload mismatch')
 spacing={}
 for s in result['streams']:
  packets=[p for p in result['packets'] if p['stream_index']==s['index']]
  times=[float(p['dts_time']) for p in packets];dif=[b-a for a,b in zip(times,times[1:])]
  assert min(dif)>0 and max(dif)<.05,(name,s['codec_type'],min(dif),max(dif))
  spacing[s['codec_type']]={'min':min(dif),'max':max(dif)}
 run([ff,'-v','error','-xerror','-i',output,'-f','null','-'])
 entry={'name':name,'videoFrames':len(saved),'audioPackets':len(audio(result)),'duration':float(result['format']['duration']),'DTSspacing':spacing,'videoFrameHashesEqual':True,'audioPacketHashesEqual':True,'decodeErrors':0}
 report.append(entry);print('PASS',name,len(saved),'frames;',len(audio(result)),'identical audio packets;',spacing,flush=True)
(folder/'independent-verification.json').write_text(json.dumps(report,indent=2),encoding='utf8')
assert len(report)>=10,'Missing browser-produced outputs'
