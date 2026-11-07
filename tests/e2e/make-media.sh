#!/bin/bash
# Synthetic test media (needs ffmpeg). Run from the tests folder: creates media/.
set -e; cd "$(dirname "$0")"; mkdir -p media && cp -r subs media/ && cd media
ffmpeg -loglevel error -y -f lavfi -i testsrc=size=320x240:rate=25 -f lavfi -i sine=frequency=440:sample_rate=44100 -t 24 -c:v libx264 -g 50 -keyint_min 50 -sc_threshold 0 -c:a aac -b:a 64k -pix_fmt yuv420p src.mp4
mkdir -p ts fmp4 sep aes
ffmpeg -loglevel error -y -i src.mp4 -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename 'ts/seg%03d.ts' ts/index.m3u8
ffmpeg -loglevel error -y -i src.mp4 -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 -hls_segment_filename 'fmp4/seg%03d.m4s' fmp4/index.m3u8
ffmpeg -loglevel error -y -i src.mp4 -map 0:v -map 0:a -c copy -f hls -hls_time 4 -hls_playlist_type vod -var_stream_map "v:0,agroup:aud a:0,agroup:aud,language:kor,name:audio_ko,default:yes" -master_pl_name master.m3u8 -hls_segment_filename 'sep/%v_seg%03d.ts' sep/%v.m3u8
head -c 16 /dev/urandom > aes/key.bin && printf 'key.bin\naes/key.bin\n' > aes/keyinfo
ffmpeg -loglevel error -y -i src.mp4 -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_key_info_file aes/keyinfo -hls_segment_filename 'aes/seg%03d.ts' aes/index.m3u8
python3 -c "import os;d=bytearray(os.urandom(40*1024*1024+12345));d[4:8]=b'ftyp';open('big.mp4','wb').write(d)"
cat > sep/master-subs.m3u8 <<'M'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_aud",NAME="한국어",DEFAULT=YES,LANGUAGE="ko",URI="audio_ko.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_aud",NAME="English",DEFAULT=NO,LANGUAGE="en",URI="audio_ko.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="한국어",DEFAULT=YES,LANGUAGE="ko",URI="../subs/ko.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=123944,RESOLUTION=320x240,CODECS="avc1.64000d,mp4a.40.2",AUDIO="group_aud",SUBTITLES="subs"
0.m3u8
M
