import {diagnostic} from '../download-utils.mjs';
import {detectionCounts} from './model.mjs';

export function buildDetectionReport(tab, state, scanError) {
  const frames = Object.values(state.frames || {});
  const code = scanError || (state.items.length
    ? ''
    : frames.some(frame => frame.blob)
      ? 'BLOB_WITHOUT_PLAYLIST'
      : 'NO_MEDIA_DETECTED');
  return diagnostic(
    {url: tab?.url, kind: 'detection'},
    code,
    'scan',
    {
      frameCount: frames.length,
      ...detectionCounts(frames),
      detectedFiles: state.items.filter(item => item.kind === 'file').length,
      detectedHls: state.items.filter(item => item.kind === 'hls').length,
      detectedDash: state.items.filter(item => item.kind === 'dash').length,
      encrypted: frames.some(frame => frame.encrypted)
    }
  );
}
