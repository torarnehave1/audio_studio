import { Mp3Encoder } from '@breezystack/lamejs';

export type SaveAudioFormat = 'mp3-compact' | 'mp3-standard' | 'wav';

export interface SaveAudioPreset {
  id: SaveAudioFormat;
  typeBadge: 'MP3' | 'WAV';
  label: string;
  detail: string;
  ext: 'mp3' | 'wav';
  mimeType: 'audio/mpeg' | 'audio/wav';
  audioFormat: 'mp3' | 'wav';
  kbps?: number;
  mono?: boolean;
}

export const SAVE_AUDIO_PRESETS: SaveAudioPreset[] = [
  {
    id: 'mp3-compact',
    typeBadge: 'MP3',
    label: 'Compact (Speech)',
    detail: '64 kbps mono · smallest file',
    ext: 'mp3',
    mimeType: 'audio/mpeg',
    audioFormat: 'mp3',
    kbps: 64,
    mono: true,
  },
  {
    id: 'mp3-standard',
    typeBadge: 'MP3',
    label: 'Standard',
    detail: '128 kbps · balanced quality & size',
    ext: 'mp3',
    mimeType: 'audio/mpeg',
    audioFormat: 'mp3',
    kbps: 128,
    mono: false,
  },
  {
    id: 'wav',
    typeBadge: 'WAV',
    label: 'Lossless PCM',
    detail: '16-bit uncompressed · largest file',
    ext: 'wav',
    mimeType: 'audio/wav',
    audioFormat: 'wav',
  },
];

export function estimateAudioSizeBytes(
  format: SaveAudioFormat,
  durationSec: number,
  sampleRate = 48000,
  channels = 2
): number {
  const safeDuration = Math.max(0, durationSec || 0);
  if (format === 'mp3-compact') {
    return Math.round((64 * 1000 / 8) * safeDuration);
  }
  if (format === 'mp3-standard') {
    return Math.round((128 * 1000 / 8) * safeDuration);
  }
  const ch = Math.max(1, channels || 2);
  const sr = Math.max(8000, sampleRate || 48000);
  return Math.round(safeDuration * sr * ch * 2 + 44);
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

function floatTo16BitPCM(input: Float32Array, start: number, length: number): Int16Array {
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const s = Math.max(-1, Math.min(1, input[start + i] || 0));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/**
 * Encodes an AudioBuffer to MP3 using lamejs in chunks so the browser UI stays responsive
 * and reports encoding progress for long recordings.
 */
export async function audioBufferToMp3(
  buffer: AudioBuffer,
  options: { kbps: number; mono?: boolean; onProgress?: (percent: number) => void }
): Promise<Blob> {
  const useMono = Boolean(options.mono) || buffer.numberOfChannels === 1;
  const channels = useMono ? 1 : 2;
  const sampleRate = buffer.sampleRate;
  const encoder = new Mp3Encoder(channels, sampleRate, options.kbps);

  const leftFloat = buffer.getChannelData(0);
  const rightFloat = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : leftFloat;

  // If downmixing stereo -> mono, average L and R once up front
  let monoFloat: Float32Array | null = null;
  if (useMono && buffer.numberOfChannels > 1) {
    monoFloat = new Float32Array(buffer.length);
    for (let i = 0; i < buffer.length; i++) {
      monoFloat[i] = (leftFloat[i] + rightFloat[i]) * 0.5;
    }
  }

  const blockSize = 1152;
  const mp3Parts: BlobPart[] = [];
  const totalSamples = buffer.length;
  let blocksSinceYield = 0;

  options.onProgress?.(0);

  for (let offset = 0; offset < totalSamples; offset += blockSize) {
    const len = Math.min(blockSize, totalSamples - offset);
    let encoded: Uint8Array;
    if (useMono) {
      const pcm = floatTo16BitPCM(monoFloat ?? leftFloat, offset, len);
      encoded = encoder.encodeBuffer(pcm);
    } else {
      const leftPcm = floatTo16BitPCM(leftFloat, offset, len);
      const rightPcm = floatTo16BitPCM(rightFloat, offset, len);
      encoded = encoder.encodeBuffer(leftPcm, rightPcm);
    }
    if (encoded.length > 0) {
      mp3Parts.push(new Uint8Array(encoded));
    }

    blocksSinceYield++;
    if (blocksSinceYield >= 400) {
      blocksSinceYield = 0;
      options.onProgress?.(Math.min(99, Math.round((offset / totalSamples) * 100)));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  const tail = encoder.flush();
  if (tail.length > 0) {
    mp3Parts.push(new Uint8Array(tail));
  }

  options.onProgress?.(100);
  return new Blob(mp3Parts, { type: 'audio/mpeg' });
}

/**
 * Utility to encode AudioBuffer to WAV format
 */
export function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numOfChan = buffer.numberOfChannels;
  const length = buffer.length * numOfChan * 2 + 44;
  const outBuffer = new ArrayBuffer(length);
  const view = new DataView(outBuffer);
  const channels = [];
  let i;
  let sample;
  let offset = 0;
  let pos = 0;

  // write WAVE header
  setUint32(0x46464952); // "RIFF"
  setUint32(length - 8); // file length - 8
  setUint32(0x45564157); // "WAVE"

  setUint32(0x20746d66); // "fmt " chunk
  setUint32(16); // length = 16
  setUint16(1); // PCM (uncompressed)
  setUint16(numOfChan);
  setUint32(buffer.sampleRate);
  setUint32(buffer.sampleRate * 2 * numOfChan); // avg. bytes/sec
  setUint16(numOfChan * 2); // block-align
  setUint16(16); // 16-bit (hardcoded in this verson)

  setUint32(0x61746164); // "data" - chunk
  setUint32(length - pos - 4); // chunk length

  // write interleaved data
  for (i = 0; i < buffer.numberOfChannels; i++) {
    channels.push(buffer.getChannelData(i));
  }

  while (pos < length) {
    for (i = 0; i < numOfChan; i++) {
      // interleave channels
      sample = Math.max(-1, Math.min(1, channels[i][offset])); // clamp
      sample = (sample < 0 ? sample * 0x8000 : sample * 0x7fff) | 0; // scale to 16-bit signed int
      view.setInt16(pos, sample, true); // write 16-bit sample
      pos += 2;
    }
    offset++; // next source sample
  }

  return new Blob([outBuffer], { type: 'audio/wav' });

  function setUint16(data: number) {
    view.setUint16(pos, data, true);
    pos += 2;
  }

  function setUint32(data: number) {
    view.setUint32(pos, data, true);
    pos += 4;
  }
}
