// WebVTT segments (HLS SUBTITLES renditions) -> one SubRip (.srt) file.
// Pure text processing; the result never contains URLs or headers.
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/;

export function parseTime(value) {
  const match = TIME.exec(value || '');
  if (!match) return NaN;
  const [, h = '0', m, s, ms] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
}

export function srtTime(seconds) {
  const total = Math.max(0, Math.round(seconds * 1000));
  const ms = total % 1000, s = Math.floor(total / 1000) % 60, m = Math.floor(total / 60000) % 60, h = Math.floor(total / 3600000);
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms, 3)}`;
}

// X-TIMESTAMP-MAP=MPEGTS:<90 kHz>,LOCAL:<cue time> maps cue times onto the
// media timeline. Returns the shift in seconds, or null when absent.
export function timestampMap(text) {
  const header = /X-TIMESTAMP-MAP=([^\r\n]+)/.exec(text);
  if (!header) return null;
  const mpegts = /MPEGTS:(\d+)/.exec(header[1]);
  const local = /LOCAL:([\d:.]+)/.exec(header[1]);
  if (!mpegts) return null;
  return Number(mpegts[1]) / 90000 - (local ? parseTime(local[1]) || 0 : 0);
}

const cleanText = value => value
  .replace(/<\/?(?:c|v|lang|ruby|rt)(?:[.\s][^>]*)?>/gi, '')
  .replace(/<(\d{1,2}:)?\d{2}:\d{2}\.\d{3}>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .trim();

export function parseVtt(text, shift = 0) {
  const cues = [];
  const blocks = String(text).replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const index = lines.findIndex(line => line.includes('-->'));
    if (index < 0) continue;
    const [left, right] = lines[index].split('-->');
    const start = parseTime(left), end = parseTime(right);
    const body = cleanText(lines.slice(index + 1).join('\n'));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !body) continue;
    cues.push({start: start + shift, end: end + shift, text: body});
  }
  return cues;
}

// Merge per-segment WebVTT files. Each segment's timestamp map is made relative
// to the first one (the media timeline usually starts at the first segment).
// `offset` additionally shifts everything, e.g. -rangeStart for partial saves.
export function mergeVttSegments(texts, {offset = 0} = {}) {
  let base = null;
  const seen = new Set(), cues = [];
  for (const text of texts) {
    const mapped = timestampMap(text);
    if (mapped !== null && base === null) base = mapped;
    const shift = (mapped !== null && base !== null ? mapped - base : 0) + offset;
    for (const cue of parseVtt(text, shift)) {
      const key = `${cue.start.toFixed(3)}|${cue.end.toFixed(3)}|${cue.text}`;
      if (seen.has(key) || cue.end <= 0) continue;
      seen.add(key);
      cues.push({...cue, start: Math.max(0, cue.start)});
    }
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function cuesToSrt(cues) {
  return cues.map((cue, index) => `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`).join('\n');
}
