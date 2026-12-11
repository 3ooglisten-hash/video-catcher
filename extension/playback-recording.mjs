// Serialized by chrome.scripting into the selected document's isolated world.
export function offerPlaybackRecording(url) {
  const video = [...document.querySelectorAll('video')].find(item => item.currentSrc === url);
  if (!video || video.mediaKeys || !Number.isFinite(video.duration) || video.duration <= 0)
    return '길이가 정해진 재생 가능한 영상에서 사용할 수 있습니다.';
  if (!video.captureStream || !globalThis.showSaveFilePicker || !globalThis.MediaRecorder)
    return '이 프레임에서는 재생 녹화를 지원하지 않습니다.';
  if (globalThis.__videoCatcherRecorder?.isConnected) return 'ready';
  const host = document.createElement('div');
  globalThis.__videoCatcherRecorder = host;
  host.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647;background:#18202b;color:white;padding:12px;border-radius:8px;font:14px sans-serif;max-width:360px';
  const root = host.attachShadow({mode:'closed'});
  const status = document.createElement('p');
  status.textContent = '영상을 처음부터 재생하며 WebM으로 녹화합니다. 끝날 때까지 이 탭을 열어 두세요.';
  const start = document.createElement('button'), cancel = document.createElement('button');
  start.textContent = '파일 선택 및 녹화';
  cancel.textContent = '닫기';
  cancel.onclick = () => host.remove();
  root.append(status, start, cancel);
  document.documentElement.append(host);
  start.focus();
  start.onclick = async event => {
    if (!event.isTrusted || start.disabled) return;
    start.disabled = cancel.disabled = true;
    const events = new AbortController();
    const options = {signal: events.signal};
    let writer, recorder, stream, failed = '', pending = Promise.resolve(), queued = 0, written = 0;
    const fail = reason => {
      failed ||= reason;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      events.abort();
    };
    try {
      const file = await showSaveFilePicker({suggestedName: (document.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0,120) || 'video') + '.webm',
        types: [{description:'WebM', accept:{'video/webm':['.webm']}}]});
      if (video.currentSrc !== url || video.mediaKeys) throw new Error('영상 소스가 변경되었습니다.');
      writer = await file.createWritable();
      cancel.disabled = false;
      cancel.textContent = '취소';
      cancel.onclick = () => fail('녹화를 취소했습니다.');
      video.addEventListener('encrypted', () => fail('보호된 영상은 녹화할 수 없습니다.'), options);
      video.addEventListener('emptied', () => fail('영상 소스가 변경되었습니다.'), options);
      video.addEventListener('error', () => fail('영상 재생 오류가 발생했습니다.'), options);
      video.pause();
      if (video.currentTime !== 0 || video.seeking) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => fail('영상 시작 위치를 찾지 못했습니다.'), 15000);
          events.signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error(failed)); }, {once:true});
          video.addEventListener('seeked', () => { clearTimeout(timer); resolve(); }, {...options, once:true});
          video.currentTime = 0;
        });
      }
      video.playbackRate = 1;
      stream = video.captureStream();
      if (!stream.getVideoTracks().length || !stream.getAudioTracks().length)
        throw new Error('영상과 음성 트랙을 모두 열 수 없습니다.');
      recorder = new MediaRecorder(stream, {mimeType:'video/webm'});
      recorder.ondataavailable = ({data}) => {
        if (!data.size || failed) return;
        queued += data.size;
        if (queued > 64 * 1024 ** 2) return fail('디스크 쓰기가 재생 속도를 따라가지 못했습니다.');
        pending = pending.then(async () => {
          if (failed) return;
          await writer.write(data);
          queued -= data.size;
          written += data.size;
          status.textContent = '녹화 중 · ' + Math.floor(video.currentTime) + '초 / ' + Math.ceil(video.duration) + '초';
        }).catch(() => fail('파일 쓰기에 실패했습니다.'));
      };
      recorder.onerror = () => fail('녹화 중 인코더 오류가 발생했습니다.');
      const stopped = new Promise(resolve => { recorder.onstop = resolve; });
      video.addEventListener('seeking', () => fail('재생 위치가 변경되어 녹화를 취소했습니다.'), options);
      video.addEventListener('ended', () => { if (recorder.state !== 'inactive') recorder.stop(); }, options);
      video.addEventListener('pause', () => { if (!video.ended && recorder.state === 'recording') recorder.pause(); }, options);
      video.addEventListener('playing', () => { if (recorder.state === 'paused') recorder.resume(); }, options);
      recorder.start(1000);
      status.textContent = '녹화 중';
      video.play().catch(() => fail('재생을 시작하지 못했습니다.'));
      await stopped;
      await pending;
      if (failed || !video.ended || !written) throw new Error(failed || '영상 끝까지 녹화하지 못했습니다.');
      cancel.disabled = true;
      await writer.close();
      writer = null;
      status.textContent = '영상과 음성을 WebM 파일로 저장했습니다.';
    } catch (error) {
      if (writer) await writer.abort().catch(() => {});
      status.textContent = failed || (error.name === 'AbortError' ? '저장을 취소했습니다.' : error.message);
    } finally {
      events.abort();
      stream?.getTracks().forEach(track => track.stop());
      start.disabled = cancel.disabled = false;
      cancel.textContent = '닫기';
      cancel.onclick = () => host.remove();
    }
  };
  return 'ready';
}
