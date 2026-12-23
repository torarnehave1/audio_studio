import { audioBufferToWav } from './audio';

export interface ExtractedVideoAudio {
  blob: Blob;
  url: string;
  duration: number;
  sampleRate: number;
  channels: number;
  fileName: string;
}

/**
 * Extracts the audio track from a local or CORS-accessible video URL in the browser
 * using Web Audio decoding and encodes it as a standalone WAV Blob.
 */
export async function extractAudioFromVideo(
  videoUrl: string,
  videoLabel: string
): Promise<ExtractedVideoAudio> {
  let response: Response;
  try {
    response = await fetch(videoUrl);
  } catch {
    throw new Error(
      'Could not read video bytes (likely CORS restricted). Download the video and load it as a local file to split its audio.'
    );
  }

  if (!response.ok) {
    throw new Error(`Could not fetch video (${response.status}).`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtx();

  try {
    let audioBuffer: AudioBuffer;
    try {
      audioBuffer = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
    } catch {
      throw new Error(
        'No decodable audio track found in this video. The video may already be silent or use an unsupported audio codec.'
      );
    }

    if (audioBuffer.length === 0 || audioBuffer.duration <= 0) {
      throw new Error('The video audio track is empty.');
    }

    const wavBlob = audioBufferToWav(audioBuffer);
    const url = URL.createObjectURL(wavBlob);
    const baseName = videoLabel.replace(/\.[^.]+$/, '') || 'video';

    return {
      blob: wavBlob,
      url,
      duration: audioBuffer.duration,
      sampleRate: audioBuffer.sampleRate,
      channels: audioBuffer.numberOfChannels,
      fileName: `${baseName}-audio.wav`,
    };
  } finally {
    await audioCtx.close().catch(() => {
      /* ignore close errors */
    });
  }
}

export interface VideoExportOptions {
  videoUrl: string;
  videoLabel: string;
  /** AudioBuffer containing the replacement voiceover / mixed audio (null = export silent video). */
  audioBuffer: AudioBuffer | null;
  cueStart?: number;
  signal?: AbortSignal;
  onProgress?: (percent: number, elapsedSec: number, totalSec: number) => void;
}

export interface VideoExportResult {
  blob: Blob;
  fileName: string;
  mimeType: string;
}

function pickSupportedVideoMimeType(hasAudio: boolean): { mimeType: string; ext: string } {
  const candidates = hasAudio
    ? [
        { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
        { mimeType: 'video/mp4', ext: 'mp4' },
        { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
        { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
        { mimeType: 'video/webm', ext: 'webm' },
      ]
    : [
        { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
        { mimeType: 'video/mp4', ext: 'mp4' },
        { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
        { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
        { mimeType: 'video/webm', ext: 'webm' },
      ];

  for (const candidate of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate.mimeType)) {
      return candidate;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

/**
 * Renders the silent video frames onto an offscreen canvas and muxes them with `audioBuffer`
 * (or no audio if `audioBuffer` is null) using MediaRecorder. Runs at real-time playback speed.
 */
export async function exportVideoWithAudio({
  videoUrl,
  videoLabel,
  audioBuffer,
  cueStart = 0,
  signal,
  onProgress,
}: VideoExportOptions): Promise<VideoExportResult> {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Video export is not supported in this browser (MediaRecorder unavailable).');
  }

  const video = document.createElement('video');
  if (/^https?:/i.test(videoUrl)) {
    video.crossOrigin = 'anonymous';
  }
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = videoUrl;

  await new Promise<void>((resolve, reject) => {
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('Could not load video for export. If using a remote URL, try a local file.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('Export cancelled.'));
    };
    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    video.addEventListener('loadedmetadata', onLoaded);
    video.addEventListener('error', onErr);
    signal?.addEventListener('abort', onAbort);
  });

  if (signal?.aborted) {
    throw new Error('Export cancelled.');
  }

  const width = video.videoWidth || 1280;
  const height = video.videoHeight || 720;
  const startAt = Math.max(0, Math.min(video.duration || 0, cueStart));
  const totalDuration = Math.max(0.1, (video.duration || 0) - startAt);

  if (startAt > 0) {
    await new Promise<void>((resolve) => {
      const onSeeked = () => {
        video.removeEventListener('seeked', onSeeked);
        resolve();
      };
      video.addEventListener('seeked', onSeeked);
      video.currentTime = startAt;
    });
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize video canvas for export.');
  }

  // Test draw to catch tainted-canvas CORS errors before recording starts
  ctx.drawImage(video, 0, 0, width, height);
  try {
    canvas.captureStream(30);
  } catch {
    throw new Error('Browser blocked capturing frames from this remote video (CORS). Use a local video file.');
  }

  const canvasStream = canvas.captureStream(30);
  const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  let audioCtx: AudioContext | null = null;
  let audioSource: AudioBufferSourceNode | null = null;

  if (audioBuffer) {
    audioCtx = new AudioCtx();
    const dest = audioCtx.createMediaStreamDestination();
    audioSource = audioCtx.createBufferSource();
    audioSource.buffer = audioBuffer;
    audioSource.connect(dest);
    tracks.push(...dest.stream.getAudioTracks());
  }

  const combinedStream = new MediaStream(tracks);
  const { mimeType, ext } = pickSupportedVideoMimeType(Boolean(audioBuffer));
  const recorder = mimeType
    ? new MediaRecorder(combinedStream, { mimeType, videoBitsPerSecond: 4_000_000 })
    : new MediaRecorder(combinedStream);

  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  let rafId: number | null = null;
  let finished = false;

  const cleanupAll = () => {
    finished = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    video.pause();
    video.removeAttribute('src');
    video.load();
    try {
      audioSource?.stop();
    } catch {
      /* ignore if already stopped */
    }
    tracks.forEach((t) => t.stop());
    if (audioCtx) {
      void audioCtx.close().catch(() => {
        /* ignore */
      });
    }
  };

  return await new Promise<VideoExportResult>((resolve, reject) => {
    const onAbort = () => {
      if (recorder.state !== 'inactive') {
        recorder.onstop = () => {
          cleanupAll();
          reject(new Error('Export cancelled.'));
        };
        recorder.stop();
      } else {
        cleanupAll();
        reject(new Error('Export cancelled.'));
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    recorder.onerror = () => {
      signal?.removeEventListener('abort', onAbort);
      cleanupAll();
      reject(new Error('Video recording failed during export.'));
    };

    recorder.onstop = () => {
      signal?.removeEventListener('abort', onAbort);
      const outMime = recorder.mimeType || mimeType || `video/${ext}`;
      const blob = new Blob(chunks, { type: outMime });
      cleanupAll();
      onProgress?.(100, totalDuration, totalDuration);
      const baseName = videoLabel.replace(/\.[^.]+$/, '') || 'video';
      const suffix = audioBuffer ? 'voiceover' : 'muted';
      const outExt = outMime.includes('mp4') ? 'mp4' : 'webm';
      resolve({
        blob,
        fileName: `${baseName}-${suffix}.${outExt}`,
        mimeType: outMime,
      });
    };

    const drawLoop = () => {
      if (finished) return;
      ctx.drawImage(video, 0, 0, width, height);
      const elapsed = Math.max(0, video.currentTime - startAt);
      const pct = Math.min(99, Math.round((elapsed / totalDuration) * 100));
      onProgress?.(pct, elapsed, totalDuration);

      if (video.ended || elapsed >= totalDuration - 0.03) {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        }
        return;
      }
      rafId = requestAnimationFrame(drawLoop);
    };

    video.onended = () => {
      if (!finished && recorder.state !== 'inactive') {
        ctx.drawImage(video, 0, 0, width, height);
        recorder.stop();
      }
    };

    onProgress?.(0, 0, totalDuration);
    recorder.start(250);
    if (audioSource) {
      audioSource.start(0);
    }
    video
      .play()
      .then(() => {
        rafId = requestAnimationFrame(drawLoop);
      })
      .catch((err) => {
        signal?.removeEventListener('abort', onAbort);
        if (recorder.state !== 'inactive') recorder.stop();
        cleanupAll();
        reject(err instanceof Error ? err : new Error('Failed to start video playback for export.'));
      });
  });
}
