export function httpURL(value, base) {
  try {
    if (typeof value !== 'string' || value.length > 12000) return null;
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

export function classify(url, mime = '', fromPlayer = false) {
  const safe = httpURL(url);
  if (!safe) return null;
  const path = new URL(safe).pathname.toLowerCase();
  mime = mime.toLowerCase().split(';')[0].trim();
  if (/\.m3u8?$/.test(path) || /(?:vnd\.apple\.mpegurl|x-mpegurl)/.test(mime)) return 'hls';
  if (path.endsWith('.mpd') || mime === 'application/dash+xml') return 'dash';
  if (/\.(?:m4s|ts|aac|vtt|key)$/.test(path) || mime === 'video/mp2t') return null;
  if (/\.(?:mp4|webm|mov|m4v|ogv|ogg|mkv)$/.test(path) || mime.startsWith('video/') || fromPlayer) return 'file';
  return null;
}

export function fileName(title, url, mime = '', forcedExtension) {
  let leaf = '';
  try { leaf = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch {}
  const known = leaf.match(/\.(mp4|webm|mov|m4v|ogv|ogg|mkv|ts)$/i)?.[1]?.toLowerCase();
  const types = {'video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov','video/ogg':'ogv','video/x-matroska':'mkv'};
  const ext = forcedExtension || known || types[mime.split(';')[0]] || 'mp4';
  let stem = String(title || leaf || 'video').replace(/(?:\.(?:mp4|webm|mov|m4v|ogv|ogg|mkv|ts|zip))+$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/\.{2,}/g, '_')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim().replace(/^[. ]+|[. ]+$/g, '');
  stem = Array.from(stem).slice(0, 90).join('').replace(/[. ]+$/g,'') || 'video';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem)) stem = '_' + stem;
  return `${stem}.${ext}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '크기 미확인';
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 3);
  return `${(bytes / 1024 ** unit).toFixed(unit ? 1 : 0)} ${['B','KB','MB','GB'][unit]}`;
}

export function totalSize(headers) {
  const get = name => headers.find(h => h.name.toLowerCase() === name)?.value || '';
  const total = get('content-range').match(/\/(\d+)$/)?.[1];
  const size = Number(total || get('content-length'));
  return Number.isSafeInteger(size) && size > 0 ? size : 0;
}
