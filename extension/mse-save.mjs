// Imported by the source document's isolated content script (web accessible).
// Reads the page-origin blob URLs exported by mse-capture.js, copies encoded
// packets of the recorded tracks into one MP4/WebM without re-encoding, and
// hands the file to the browser as a normal download.
import {Input,Output,BlobSource,ALL_FORMATS,EncodedPacketSink,EncodedVideoPacketSource,EncodedAudioPacketSource,
  Mp4OutputFormat,WebMOutputFormat,BufferTarget} from './vendor/mediabunny-1.61.5.mjs';
import {fileName} from './media.mjs';

const VIDEO_EPSILON = 0.01, AUDIO_OVERLAP = 0.25;
// The remux holds inputs plus one in-memory output (one ArrayBuffer, ~2 GB
// cap). Above this size save the recorded tracks as they are instead.
const REMUX_LIMIT = 1024 ** 3;

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = name; link.rel = 'noopener';
  link.click();
  // Revoking too early cancels a download that has not started reading yet.
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
}

function extensionOf(mime) {
  const type = mime.split(';')[0].trim().toLowerCase();
  return type.endsWith('/webm') ? 'webm' : type === 'audio/mp4' ? 'm4a' : type === 'audio/mpeg' ? 'mp3' : type === 'video/mp2t' ? 'ts' : 'mp4';
}

// Packets arrive in append order. Seeking back re-appends media already seen;
// skip from such a key frame until the timeline moves past what was written.
function guard(type) {
  let end = -Infinity, skipping = false;
  return packet => {
    if (type === 'audio') {
      if (packet.timestamp < end - AUDIO_OVERLAP) return null;
      if (packet.timestamp < end) packet = packet.clone({timestamp: end});
    } else {
      if (packet.type === 'key') skipping = packet.timestamp < end - VIDEO_EPSILON;
      if (skipping) return null;
    }
    end = Math.max(end, packet.timestamp + (packet.duration || 0));
    return packet;
  };
}

async function remux(inputs, format) {
  const allowed = format.getSupportedCodecs();
  const tracks = [];
  for (const input of inputs) for (const track of await input.getTracks()) {
    if (!['video', 'audio'].includes(track.type)) continue;
    const codec = await track.getCodec();
    if (!codec || !allowed.includes(codec)) throw new Error('MSE_CODEC_UNSUPPORTED');
    tracks.push({track, codec, decoderConfig: await track.getDecoderConfig()});
  }
  if (!tracks.some(item => item.track.type === 'video')) throw new Error('MSE_NO_VIDEO');
  let base = Infinity;
  for (const {track} of tracks) {
    try { const first = await new EncodedPacketSink(track).getFirstPacket(); if (first && Number.isFinite(first.timestamp)) base = Math.min(base, first.timestamp); } catch {}
  }
  if (!Number.isFinite(base)) base = 0;
  const output = new Output({format, target: new BufferTarget()});
  const pumps = [];
  for (const item of tracks) {
    const video = item.track.type === 'video';
    const source = video ? new EncodedVideoPacketSource(item.codec) : new EncodedAudioPacketSource(item.codec);
    if (video) output.addVideoTrack(source, format instanceof Mp4OutputFormat ? {transformationMatrix: await item.track.getTransformationMatrix()} : {});
    else output.addAudioTrack(source);
    pumps.push({source, meta: {decoderConfig: item.decoderConfig}, accept: guard(item.track.type), count: 0, next: null,
      iterator: new EncodedPacketSink(item.track).packets()[Symbol.asyncIterator]()});
  }
  const advance = async pump => {
    for (;;) {
      const item = await pump.iterator.next();
      if (item.done) { pump.next = null; pump.source.close(); return; }
      let packet = item.value;
      if (base) packet = packet.clone({timestamp: packet.timestamp - base});
      if (packet.timestamp < -0.0005) continue;
      packet = pump.accept(packet);
      if (packet) { pump.next = packet; return; }
    }
  };
  try {
    await output.start();
    for (const pump of pumps) await advance(pump);
    // One pending packet per track keeps interleaving bounded.
    while (pumps.some(pump => pump.next)) {
      const pump = pumps.filter(p => p.next).reduce((a, b) => a.next.timestamp <= b.next.timestamp ? a : b);
      await pump.source.add(pump.next, pump.meta);
      pump.count++;
      await advance(pump);
    }
    if (pumps.some(pump => !pump.count)) throw new Error('MSE_TRACK_EMPTY');
    await output.finalize();
    return output.target.buffer;
  } catch (error) {
    await output.cancel().catch(() => {});
    for (const pump of pumps) await pump.iterator.return?.().catch(() => {});
    throw error;
  }
}

export async function saveCapture(tracks, title) {
  const blobs = [];
  for (const track of tracks) {
    const response = await fetch(track.url);
    if (!response.ok) throw new Error('MSE_CAPTURE_GONE');
    blobs.push({blob: await response.blob(), mime: track.mime});
  }
  const size = blobs.reduce((sum, item) => sum + item.blob.size, 0);
  const inputs = size <= REMUX_LIMIT ? blobs.map(item => new Input({source: new BlobSource(item.blob), formats: ALL_FORMATS})) : [];
  let failure = inputs.length ? '' : 'MSE_TOO_LARGE';
  try {
    for (const format of inputs.length ? [new Mp4OutputFormat({fastStart: false}), new WebMOutputFormat()] : []) {
      try {
        const buffer = await remux(inputs, format);
        const extension = format instanceof Mp4OutputFormat ? 'mp4' : 'webm';
        download(new Blob([buffer], {type: extension === 'mp4' ? 'video/mp4' : 'video/webm'}), fileName(title, '', '', extension));
        return {code: 'MSE_SAVED', mode: extension, bytes: buffer.byteLength, tracks: blobs.length};
      } catch (error) { failure = error?.message || String(error); }
    }
  } finally {
    for (const input of inputs) input.dispose();
  }
  // Remux failed (unusual codec, broken timeline): still give the user the
  // recorded streams as they were appended, one file per track.
  blobs.forEach((item, index) => {
    const kind = item.mime.toLowerCase().startsWith('audio/') ? '음성' : '영상';
    download(item.blob, fileName(blobs.length > 1 ? `${title || 'video'} (${kind}${index + 1})` : title, '', '', extensionOf(item.mime)));
  });
  return {code: 'MSE_SAVED_RAW', mode: 'raw', tracks: blobs.length, reason: failure.slice(0, 120), bytes: size};
}
