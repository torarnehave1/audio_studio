import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  Film,
  Flag,
  Gauge,
  Layers,
  Link as LinkIcon,
  Link2,
  Loader2,
  Music,
  PanelLeft,
  PanelTop,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Unlink2,
  Upload,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { formatScriptClock } from '../utils/scriptTiming';

export type VideoSourceKind = 'file' | 'url' | 'youtube' | 'vimeo';
export type VideoLayout = 'side' | 'top';

export interface VideoSource {
  kind: VideoSourceKind;
  url: string;
  originalUrl?: string;
  label: string;
}

export interface VideoReferenceHandle {
  play: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  isBuffering: () => boolean;
  isNative: () => boolean;
}

/**
 * Parses a pasted video URL into either a direct HTML5 video source
 * or a YouTube/Vimeo embed source.
 */
export function parseVideoUrl(raw: string): VideoSource | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

  // YouTube (watch, youtu.be, shorts, embed)
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be') {
    let videoId: string | null = null;
    if (host === 'youtu.be') {
      videoId = parsed.pathname.split('/').filter(Boolean)[0] || null;
    } else if (parsed.pathname === '/watch') {
      videoId = parsed.searchParams.get('v');
    } else {
      const match = parsed.pathname.match(/^\/(?:embed|shorts|live)\/([^/?#]+)/);
      if (match) videoId = match[1];
    }
    if (videoId && /^[a-zA-Z0-9_-]{6,}$/.test(videoId)) {
      const originParam =
        typeof window !== 'undefined' && window.location.origin.startsWith('http')
          ? `&origin=${encodeURIComponent(window.location.origin)}`
          : '';
      return {
        kind: 'youtube',
        url: `https://www.youtube.com/embed/${videoId}?enablejsapi=1&rel=0&modestbranding=1&playsinline=1${originParam}`,
        originalUrl: trimmed,
        label: `YouTube (${videoId})`,
      };
    }
  }

  // Vimeo
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const match = parsed.pathname.match(/\/(?:video\/)?(\d+)/);
    if (match) {
      return {
        kind: 'vimeo',
        url: `https://player.vimeo.com/video/${match[1]}`,
        originalUrl: trimmed,
        label: `Vimeo (${match[1]})`,
      };
    }
  }

  // Direct HTML5 video URL (MP4, WebM, MOV, R2/Vegvisr/Vemotion links, etc.)
  const pathParts = parsed.pathname.split('/').filter(Boolean);
  const lastSegment = pathParts[pathParts.length - 1];
  let label = parsed.hostname;
  if (lastSegment) {
    try {
      label = decodeURIComponent(lastSegment);
    } catch {
      label = lastSegment;
    }
  }

  return {
    kind: 'url',
    url: trimmed,
    originalUrl: trimmed,
    label,
  };
}

export interface VideoReferenceFrameProps {
  source: VideoSource | null;
  layout: VideoLayout;
  isFullscreen: boolean;
  darkTheme: boolean;
  syncWithVideo: boolean;
  cueStart: number;
  hasScript: boolean;
  hasAudio: boolean;
  followWaveform: boolean;
  scriptDuration: number;
  muted: boolean;
  volume: number;
  onSelectFile: (file: File) => void;
  onLoadUrl: (rawUrl: string) => string | null;
  onClearVideo: () => void;
  onClosePanel: () => void;
  onToggleLayout: () => void;
  onToggleSyncWithVideo: () => void;
  onToggleFollowWaveform: () => void;
  onMutedChange: (muted: boolean) => void;
  onVolumeChange: (volume: number) => void;
  onCueStartChange: (seconds: number) => void;
  onFitPaceToVideo: () => void;
  onTogglePlay: () => void;
  onUserSeek: (seconds: number) => void;
  onDurationChange: (seconds: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onTimeUpdate: (seconds: number) => void;
  onEnded?: () => void;
  isSplittingAudio?: boolean;
  splitAudioInfo?: { duration: number; fileName: string } | null;
  splitAudioError?: string | null;
  isExportingVideo?: boolean;
  videoExportProgress?: { percent: number; elapsed: number; total: number } | null;
  videoExportError?: string | null;
  onSplitAudio?: () => void;
  onLoadSplitToTrack1?: () => void;
  onLoadSplitToTrack2?: () => void;
  onDownloadSplitAudio?: () => void;
  onExportVideoWithVoiceover?: () => void;
  onCancelVideoExport?: () => void;
}

const VideoReferenceFrame = forwardRef<VideoReferenceHandle, VideoReferenceFrameProps>(
  (
    {
      source,
      layout,
      isFullscreen,
      darkTheme,
      syncWithVideo,
      cueStart,
      hasScript,
      hasAudio,
      followWaveform,
      scriptDuration,
      muted,
      volume,
      onSelectFile,
      onLoadUrl,
      onClearVideo,
      onClosePanel,
      onToggleLayout,
      onToggleSyncWithVideo,
      onToggleFollowWaveform,
      onMutedChange,
      onVolumeChange,
      onCueStartChange,
      onFitPaceToVideo,
      onTogglePlay,
      onUserSeek,
      onDurationChange,
      onPlayingChange,
      onTimeUpdate,
      onEnded,
      isSplittingAudio = false,
      splitAudioInfo = null,
      splitAudioError = null,
      isExportingVideo = false,
      videoExportProgress = null,
      videoExportError = null,
      onSplitAudio,
      onLoadSplitToTrack1,
      onLoadSplitToTrack2,
      onDownloadSplitAudio,
      onExportVideoWithVoiceover,
      onCancelVideoExport,
    },
    ref
  ) => {
    const videoElRef = useRef<HTMLVideoElement | null>(null);
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const [urlDraft, setUrlDraft] = useState(source?.originalUrl || '');
    const [urlError, setUrlError] = useState<string | null>(null);
    const [mediaError, setMediaError] = useState<string | null>(null);
    const [showReplaceBar, setShowReplaceBar] = useState(false);
    const [isDragging, setIsDragging] = useState(false);

    const [duration, setDuration] = useState(0);
    const [currentTime, setCurrentTime] = useState(0);
    const [isPlaying, setIsPlaying] = useState(false);

    const isNative = source?.kind === 'file' || source?.kind === 'url';

    // Reset local media metadata when source changes
    useEffect(() => {
      setMediaError(null);
      setUrlError(null);
      setDuration(0);
      setCurrentTime(0);
      setIsPlaying(false);
      setShowReplaceBar(false);
      if (source?.originalUrl) {
        setUrlDraft(source.originalUrl);
      } else if (!source) {
        setUrlDraft('');
      }
    }, [source?.url, source?.originalUrl]);

    // Keep native video muted/volume properties imperatively in sync
    useEffect(() => {
      const el = videoElRef.current;
      if (!el || !isNative) return;
      el.muted = muted;
      el.volume = Math.max(0, Math.min(1, volume));
    }, [muted, volume, isNative, source?.url]);

    // Also attempt YouTube/Vimeo mute sync
    useEffect(() => {
      const frame = iframeRef.current;
      if (!frame?.contentWindow || !source) return;
      try {
        if (source.kind === 'youtube') {
          frame.contentWindow.postMessage(
            JSON.stringify({ event: 'command', func: muted ? 'mute' : 'unMute', args: [] }),
            '*'
          );
        } else if (source.kind === 'vimeo') {
          frame.contentWindow.postMessage(
            JSON.stringify({ method: 'setVolume', value: muted ? 0 : volume }),
            '*'
          );
        }
      } catch {
        /* cross-origin postMessage best effort */
      }
    }, [muted, volume, source]);

    useImperativeHandle(
      ref,
      () => ({
        play: () => {
          if (isNative && videoElRef.current) {
            void videoElRef.current.play().catch(() => {
              /* autoplay policy or interrupted play */
            });
          } else if (source?.kind === 'youtube' && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage(
              JSON.stringify({ event: 'command', func: 'playVideo', args: [] }),
              '*'
            );
            setIsPlaying(true);
            onPlayingChange(true);
          } else if (source?.kind === 'vimeo' && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage(JSON.stringify({ method: 'play' }), '*');
            setIsPlaying(true);
            onPlayingChange(true);
          }
        },
        pause: () => {
          if (isNative && videoElRef.current) {
            videoElRef.current.pause();
          } else if (source?.kind === 'youtube' && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage(
              JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }),
              '*'
            );
            setIsPlaying(false);
            onPlayingChange(false);
          } else if (source?.kind === 'vimeo' && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage(JSON.stringify({ method: 'pause' }), '*');
            setIsPlaying(false);
            onPlayingChange(false);
          }
        },
        seek: (seconds: number) => {
          const safeTarget = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
          if (isNative && videoElRef.current) {
            const maxDur = Number.isFinite(videoElRef.current.duration)
              ? videoElRef.current.duration
              : duration;
            const clamped = maxDur > 0 ? Math.min(maxDur, safeTarget) : safeTarget;
            try {
              videoElRef.current.currentTime = clamped;
              setCurrentTime(clamped);
            } catch {
              /* ignore before metadata is loaded */
            }
          } else if (source?.kind === 'youtube' && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage(
              JSON.stringify({ event: 'command', func: 'seekTo', args: [safeTarget, true] }),
              '*'
            );
          } else if (source?.kind === 'vimeo' && iframeRef.current?.contentWindow) {
            iframeRef.current.contentWindow.postMessage(
              JSON.stringify({ method: 'setCurrentTime', value: safeTarget }),
              '*'
            );
          }
        },
        getCurrentTime: () => {
          if (isNative && videoElRef.current) {
            return videoElRef.current.currentTime || 0;
          }
          return currentTime;
        },
        getDuration: () => {
          if (isNative && videoElRef.current && Number.isFinite(videoElRef.current.duration)) {
            return videoElRef.current.duration;
          }
          return duration;
        },
        isBuffering: () => {
          const el = videoElRef.current;
          if (!isNative || !el) return false;
          return el.readyState < 3 && !el.ended && !el.paused;
        },
        isNative: () => isNative,
      }),
      [isNative, source?.kind, duration, currentTime, onPlayingChange]
    );

    const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) {
        setUrlError(null);
        setMediaError(null);
        onSelectFile(file);
      }
      e.target.value = '';
    };

    const handleUrlFormSubmit = (e: React.FormEvent) => {
      e.preventDefault();
      const err = onLoadUrl(urlDraft);
      setUrlError(err);
      if (!err) {
        setShowReplaceBar(false);
      }
    };

    const handleDrop = (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files?.[0];
      if (file && file.type.startsWith('video/')) {
        setUrlError(null);
        setMediaError(null);
        onSelectFile(file);
      } else if (file) {
        setUrlError('Please drop a video file (MP4, MOV, WebM, etc.).');
      }
    };

    const handleScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
      const next = parseFloat(e.target.value);
      if (!Number.isFinite(next)) return;
      if (videoElRef.current) {
        videoElRef.current.currentTime = next;
      }
      setCurrentTime(next);
      onTimeUpdate(next);
      onUserSeek(next);
    };

    const handleJumpToCue = () => {
      const target = Math.max(0, Math.min(duration || cueStart, cueStart));
      if (videoElRef.current) {
        videoElRef.current.currentTime = target;
      }
      setCurrentTime(target);
      onTimeUpdate(target);
      onUserSeek(target);
    };

    const surfaceBg = darkTheme
      ? 'bg-zinc-900 text-zinc-100 border-zinc-800'
      : 'bg-zinc-50 text-zinc-900 border-zinc-200';

    const subtleBorder = darkTheme ? 'border-zinc-800' : 'border-zinc-200';
    const subtleBtn = darkTheme
      ? 'bg-zinc-800 border-zinc-700 text-zinc-200 hover:bg-zinc-700'
      : 'bg-white border-zinc-200 text-zinc-700 hover:bg-zinc-100';

    const effectiveVideoSpan = Math.max(0, duration - cueStart);
    const showDurationDelta = isNative && duration > 0 && hasScript && scriptDuration > 0;
    const durationDiff = showDurationDelta ? Math.round(scriptDuration - effectiveVideoSpan) : 0;

    return (
      <div
        className={`flex flex-col min-w-0 ${surfaceBg} ${
          layout === 'side'
            ? `border-b md:border-b-0 md:border-r ${subtleBorder} md:w-[46%] md:shrink-0`
            : `border-b ${subtleBorder}`
        } ${isFullscreen && layout === 'side' ? 'h-full min-h-0' : ''}`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="video/*"
          className="hidden"
          onChange={handleFileInput}
        />

        {/* Video Frame Header */}
        <div className={`flex items-center justify-between gap-2 px-3.5 py-2 border-b ${subtleBorder}`}>
          <div className="flex items-center gap-2 min-w-0">
            <Video size={14} className="text-indigo-500 flex-shrink-0" />
            <span className="text-xs font-semibold truncate">
              {source ? source.label : 'Reference Video Frame'}
            </span>
            {source && (
              <span
                className={`text-[10px] font-medium px-1.5 py-0.5 rounded flex-shrink-0 ${
                  darkTheme ? 'bg-zinc-800 text-zinc-400' : 'bg-zinc-200/70 text-zinc-600'
                }`}
              >
                {source.kind === 'file'
                  ? 'Local'
                  : source.kind === 'url'
                    ? 'Direct URL'
                    : source.kind === 'youtube'
                      ? 'YouTube'
                      : 'Vimeo'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            {source && (
              <button
                type="button"
                onClick={() => setShowReplaceBar((s) => !s)}
                className={`px-2 py-1 rounded-md border text-[11px] font-medium transition-colors ${subtleBtn}`}
                title="Load a different video file or URL"
              >
                Replace
              </button>
            )}

            <button
              type="button"
              onClick={onToggleLayout}
              className={`w-7 h-7 flex items-center justify-center rounded-md border transition-colors ${subtleBtn}`}
              title={
                layout === 'side'
                  ? 'Switch to stacked layout (video above script)'
                  : 'Switch to side-by-side layout (video beside script)'
              }
            >
              {layout === 'side' ? <PanelTop size={13} /> : <PanelLeft size={13} />}
            </button>

            {source ? (
              <button
                type="button"
                onClick={onClearVideo}
                className={`w-7 h-7 flex items-center justify-center rounded-md border transition-colors ${
                  darkTheme
                    ? 'border-zinc-700 text-zinc-400 hover:text-red-400 hover:bg-red-950/40'
                    : 'bg-white border-zinc-200 text-zinc-500 hover:text-red-600 hover:bg-red-50'
                }`}
                title="Remove video"
              >
                <X size={13} />
              </button>
            ) : (
              <button
                type="button"
                onClick={onClosePanel}
                className={`w-7 h-7 flex items-center justify-center rounded-md border transition-colors ${subtleBtn}`}
                title="Hide video panel"
              >
                <X size={13} />
              </button>
            )}
          </div>
        </div>

        {/* Optional inline Replace Bar when a video is already loaded */}
        {source && showReplaceBar && (
          <div className={`px-3.5 py-2.5 border-b ${subtleBorder} space-y-2`}>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-medium"
              >
                <Upload size={13} />
                Choose video file
              </button>
              <form onSubmit={handleUrlFormSubmit} className="flex-1 flex items-center gap-1.5 min-w-[200px]">
                <input
                  type="url"
                  value={urlDraft}
                  onChange={(e) => {
                    setUrlDraft(e.target.value);
                    setUrlError(null);
                  }}
                  placeholder="https://.../video.mp4, YouTube, or Vimeo URL"
                  className={`flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/30 ${
                    darkTheme
                      ? 'bg-zinc-950 border-zinc-700 text-zinc-100 placeholder:text-zinc-500'
                      : 'bg-white border-zinc-200 text-zinc-800 placeholder:text-zinc-400'
                  }`}
                />
                <button
                  type="submit"
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium ${subtleBtn}`}
                >
                  Load
                </button>
              </form>
            </div>
            {urlError && <p className="text-[11px] text-red-400">{urlError}</p>}
          </div>
        )}

        {/* Empty State Picker */}
        {!source ? (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`p-5 flex-1 flex flex-col items-center justify-center gap-4 text-center transition-colors ${
              isDragging
                ? darkTheme
                  ? 'bg-indigo-950/40'
                  : 'bg-indigo-50/70'
                : ''
            }`}
          >
            <div
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`w-full max-w-md px-5 py-6 rounded-xl border-2 border-dashed cursor-pointer transition-all ${
                isDragging
                  ? 'border-indigo-500 bg-indigo-500/10'
                  : darkTheme
                    ? 'border-zinc-700 hover:border-indigo-400 bg-zinc-950/60'
                    : 'border-zinc-300 hover:border-indigo-400 bg-white'
              }`}
            >
              <div
                className={`w-10 h-10 rounded-full mx-auto mb-2.5 flex items-center justify-center ${
                  darkTheme ? 'bg-indigo-500/20 text-indigo-300' : 'bg-indigo-50 text-indigo-600'
                }`}
              >
                <Film size={20} />
              </div>
              <p className="text-sm font-semibold">Drop a video file here or click to browse</p>
              <p className={`text-xs mt-1 ${darkTheme ? 'text-zinc-400' : 'text-zinc-500'}`}>
                MP4, MOV, WebM &middot; plays beside the teleprompter while you speak
              </p>
            </div>

            <form onSubmit={handleUrlFormSubmit} className="w-full max-w-md flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <LinkIcon
                  size={14}
                  className={`absolute left-3 top-1/2 -translate-y-1/2 ${
                    darkTheme ? 'text-zinc-500' : 'text-zinc-400'
                  }`}
                />
                <input
                  type="url"
                  value={urlDraft}
                  onChange={(e) => {
                    setUrlDraft(e.target.value);
                    setUrlError(null);
                  }}
                  placeholder="Or paste direct video URL (.mp4/.webm), YouTube, Vimeo"
                  className={`w-full pl-8 pr-3 py-2 rounded-lg border text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/30 ${
                    darkTheme
                      ? 'bg-zinc-950 border-zinc-700 text-zinc-100 placeholder:text-zinc-500'
                      : 'bg-white border-zinc-200 text-zinc-800 placeholder:text-zinc-400'
                  }`}
                />
              </div>
              <button
                type="submit"
                className="px-3.5 py-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-semibold flex-shrink-0"
              >
                Load URL
              </button>
            </form>

            {urlError && (
              <p className="text-xs text-red-500 flex items-center gap-1.5">
                <AlertCircle size={13} />
                {urlError}
              </p>
            )}

            <p className={`text-[11px] max-w-md ${darkTheme ? 'text-zinc-500' : 'text-zinc-400'}`}>
              Video starts muted by default so its sound will not bleed into your microphone. Use
              headphones if you unmute.
            </p>
          </div>
        ) : (
          <>
            {/* Playable Video Viewport */}
            <div
              className={`relative bg-black flex items-center justify-center overflow-hidden ${
                isFullscreen
                  ? layout === 'side'
                    ? 'flex-1 min-h-[200px]'
                    : 'h-[34vh] min-h-[190px]'
                  : layout === 'side'
                    ? 'flex-1 min-h-[200px] max-h-[290px] md:max-h-none'
                    : 'h-[220px] sm:h-[260px]'
              }`}
            >
              {isNative ? (
                <>
                  <video
                    ref={videoElRef}
                    src={source.url}
                    playsInline
                    preload="auto"
                    muted={muted}
                    onClick={onTogglePlay}
                    onLoadedMetadata={(e) => {
                      const d = e.currentTarget.duration;
                      const valid = Number.isFinite(d) ? d : 0;
                      setDuration(valid);
                      onDurationChange(valid);
                      e.currentTarget.muted = muted;
                      e.currentTarget.volume = volume;
                    }}
                    onTimeUpdate={(e) => {
                      const t = e.currentTarget.currentTime || 0;
                      setCurrentTime(t);
                      onTimeUpdate(t);
                    }}
                    onPlay={() => {
                      setIsPlaying(true);
                      onPlayingChange(true);
                    }}
                    onPause={() => {
                      setIsPlaying(false);
                      onPlayingChange(false);
                    }}
                    onEnded={() => {
                      setIsPlaying(false);
                      onPlayingChange(false);
                      onEnded?.();
                    }}
                    onError={() => {
                      setMediaError(
                        'Could not play this video. Check the URL, CORS access, or try a local MP4/WebM file.'
                      );
                    }}
                    className="w-full h-full object-contain cursor-pointer select-none"
                  />

                  {/* Subtle status overlay pills */}
                  {!mediaError && (
                    <div className="pointer-events-none absolute top-2.5 left-2.5 flex flex-wrap items-center gap-1.5">
                      {muted ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/65 text-zinc-200 text-[10px] font-medium backdrop-blur-xs">
                          <VolumeX size={11} className="text-emerald-400" />
                          {splitAudioInfo ? 'Audio split · Video silent' : 'Muted (clean mic)'}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/85 text-zinc-950 text-[10px] font-semibold backdrop-blur-xs">
                          <Volume2 size={11} />
                          Audio on (use headphones)
                        </span>
                      )}
                      {cueStart > 0.05 && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-600/85 text-white text-[10px] font-mono">
                          <Flag size={10} />
                          Cue {formatScriptClock(cueStart)}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Error overlay */}
                  {mediaError && (
                    <div className="absolute inset-0 bg-zinc-950/90 flex flex-col items-center justify-center p-5 text-center gap-2.5">
                      <AlertCircle size={24} className="text-red-400" />
                      <p className="text-xs text-zinc-200 max-w-xs">{mediaError}</p>
                      <button
                        type="button"
                        onClick={() => setShowReplaceBar(true)}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-medium"
                      >
                        Choose another video
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <iframe
                  ref={iframeRef}
                  src={source.url}
                  title={source.label}
                  allow="autoplay; encrypted-media; picture-in-picture"
                  allowFullScreen
                  className="w-full h-full border-0"
                />
              )}
            </div>

            {/* Video Transport & Voice-Over Sync Controls */}
            <div className={`px-3.5 py-2.5 border-t ${subtleBorder} space-y-2`}>
              {isNative ? (
                <>
                  {/* Scrubber & volume row */}
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={onTogglePlay}
                      className="w-7 h-7 flex items-center justify-center rounded-md bg-indigo-600 text-white hover:bg-indigo-700 flex-shrink-0 transition-colors"
                      title={
                        syncWithVideo
                          ? isPlaying
                            ? 'Pause video & teleprompter'
                            : 'Play video & teleprompter'
                          : isPlaying
                            ? 'Pause video'
                            : 'Play video'
                      }
                    >
                      {isPlaying ? <Pause size={13} /> : <Play size={13} className="ml-0.5" />}
                    </button>

                    <button
                      type="button"
                      onClick={handleJumpToCue}
                      className={`w-7 h-7 flex items-center justify-center rounded-md border flex-shrink-0 transition-colors ${subtleBtn}`}
                      title={cueStart > 0 ? `Jump to cue (${formatScriptClock(cueStart)})` : 'Jump to start (0:00)'}
                    >
                      <RotateCcw size={12} />
                    </button>

                    <span className="text-[11px] font-mono tabular-nums opacity-75 flex-shrink-0 min-w-[74px]">
                      {formatScriptClock(currentTime)} / {formatScriptClock(duration)}
                    </span>

                    <input
                      type="range"
                      min={0}
                      max={duration || 1}
                      step={0.05}
                      value={Math.min(currentTime, duration || 1)}
                      disabled={duration <= 0}
                      onChange={handleScrub}
                      aria-label="Video timeline position"
                      className="flex-1 min-w-[60px] h-1.5 bg-zinc-300 dark:bg-zinc-700 rounded-lg appearance-none cursor-pointer accent-indigo-600"
                    />

                    {/* Mute + Volume */}
                    <button
                      type="button"
                      onClick={() => onMutedChange(!muted)}
                      className={`w-7 h-7 flex items-center justify-center rounded-md border flex-shrink-0 transition-colors ${
                        muted
                          ? subtleBtn
                          : darkTheme
                            ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                            : 'bg-amber-50 border-amber-300 text-amber-700'
                      }`}
                      title={muted ? 'Unmute video (use headphones while recording)' : 'Mute video for clean mic recording'}
                    >
                      {muted || volume === 0 ? <VolumeX size={13} /> : <Volume2 size={13} />}
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={muted ? 0 : volume}
                      onChange={(e) => {
                        const v = parseFloat(e.target.value);
                        onVolumeChange(v);
                        if (v > 0 && muted) onMutedChange(false);
                        if (v === 0 && !muted) onMutedChange(true);
                      }}
                      aria-label="Video volume"
                      className="w-14 h-1 bg-zinc-300 dark:bg-zinc-700 rounded-lg appearance-none cursor-pointer accent-indigo-600 hidden sm:block"
                    />
                  </div>

                  {/* Sync, Cue & Fit-Pace row */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={onToggleSyncWithVideo}
                      className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors ${
                        syncWithVideo
                          ? darkTheme
                            ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                            : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                          : subtleBtn
                      }`}
                      title="Keep video playback, seeking, countdown, and reset synced with the teleprompter & voice recorder"
                    >
                      {syncWithVideo ? <Link2 size={11} /> : <Unlink2 size={11} />}
                      Sync prompter
                    </button>

                    {cueStart > 0.05 ? (
                      <div
                        className={`inline-flex items-center rounded-md border overflow-hidden ${
                          darkTheme
                            ? 'bg-indigo-950/60 border-indigo-500/40 text-indigo-300'
                            : 'bg-indigo-50 border-indigo-200 text-indigo-700'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={handleJumpToCue}
                          className="flex items-center gap-1 px-2 py-1 font-mono hover:bg-indigo-500/15"
                          title="Script 0:00 starts at this video timestamp — click to jump to cue"
                        >
                          <Flag size={10} />
                          Cue {formatScriptClock(cueStart)}
                        </button>
                        <button
                          type="button"
                          onClick={() => onCueStartChange(0)}
                          className="px-1.5 py-1 hover:bg-indigo-500/20"
                          title="Clear video start cue (reset to 0:00)"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onCueStartChange(currentTime)}
                        disabled={currentTime < 0.1}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors disabled:opacity-40 ${subtleBtn}`}
                        title="Mark the current video frame as where the script starts (0:00)"
                      >
                        <Flag size={11} />
                        Set cue here
                      </button>
                    )}

                    {hasScript && effectiveVideoSpan >= 1 && (
                      <button
                        type="button"
                        onClick={onFitPaceToVideo}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors ${
                          darkTheme
                            ? 'bg-indigo-950/50 border-indigo-500/40 text-indigo-300 hover:bg-indigo-900/60'
                            : 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                        }`}
                        title={`Adjust reading pace (WPM) so the script fits the ${formatScriptClock(effectiveVideoSpan)} video duration`}
                      >
                        <Gauge size={11} />
                        Fit pace
                        {showDurationDelta && Math.abs(durationDiff) >= 2 && (
                          <span className="font-mono opacity-80">
                            ({durationDiff > 0 ? `+${durationDiff}s` : `${durationDiff}s`})
                          </span>
                        )}
                      </button>
                    )}

                    {hasAudio && (
                      <button
                        type="button"
                        onClick={onToggleFollowWaveform}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors ${
                          followWaveform
                            ? darkTheme
                              ? 'bg-purple-950/60 border-purple-500/40 text-purple-300'
                              : 'bg-purple-50 border-purple-200 text-purple-700'
                            : subtleBtn
                        }`}
                        title="Play and seek this video automatically when playing your recorded audio in the waveform below"
                      >
                        <Music size={11} />
                        Follow waveform
                      </button>
                    )}

                    {/* Split audio track from imported video */}
                    {onSplitAudio && (
                      <button
                        type="button"
                        onClick={onSplitAudio}
                        disabled={isSplittingAudio || duration <= 0}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors disabled:opacity-40 ${
                          splitAudioInfo
                            ? darkTheme
                              ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-300 hover:bg-emerald-900/60'
                              : 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                            : darkTheme
                              ? 'bg-amber-950/50 border-amber-500/40 text-amber-300 hover:bg-amber-900/60'
                              : 'bg-amber-50 border-amber-200 text-amber-700 hover:bg-amber-100'
                        }`}
                        title="Split off the audio track from this video into the waveform editor and keep the video muted for voiceover"
                      >
                        {isSplittingAudio ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : splitAudioInfo ? (
                          <Check size={11} />
                        ) : (
                          <Scissors size={11} />
                        )}
                        {isSplittingAudio
                          ? 'Splitting…'
                          : splitAudioInfo
                            ? 'Audio Split'
                            : 'Split Audio'}
                      </button>
                    )}

                    {/* Export video with new voiceover / mixed audio replacing original sound */}
                    {hasAudio && onExportVideoWithVoiceover && duration > 0 && (
                      <button
                        type="button"
                        onClick={onExportVideoWithVoiceover}
                        disabled={isExportingVideo}
                        className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors disabled:opacity-40 ${
                          darkTheme
                            ? 'bg-indigo-600/25 border-indigo-500/50 text-indigo-200 hover:bg-indigo-600/40'
                            : 'bg-indigo-600 border-indigo-600 text-white hover:bg-indigo-700'
                        }`}
                        title="Download this video with your voiceover / editor audio replacing the original video audio"
                      >
                        {isExportingVideo ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <Download size={11} />
                        )}
                        {isExportingVideo ? 'Exporting…' : 'Export Video + Voiceover'}
                      </button>
                    )}
                  </div>

                  {/* Extracted Split Audio Quick Actions */}
                  {splitAudioInfo && (
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] ${
                        darkTheme
                          ? 'bg-emerald-950/30 border-emerald-500/25 text-emerald-200'
                          : 'bg-emerald-50/70 border-emerald-200 text-emerald-800'
                      }`}
                    >
                      <span className="font-medium">
                        Audio split ({formatScriptClock(splitAudioInfo.duration)}) &middot; video muted
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {onLoadSplitToTrack1 && (
                          <button
                            type="button"
                            onClick={onLoadSplitToTrack1}
                            className={`px-2 py-0.5 rounded border text-[10px] font-semibold transition-colors ${subtleBtn}`}
                            title="Load the extracted video audio into Track 1 (Main)"
                          >
                            Track 1
                          </button>
                        )}
                        {hasAudio && onLoadSplitToTrack2 && (
                          <button
                            type="button"
                            onClick={onLoadSplitToTrack2}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold transition-colors ${subtleBtn}`}
                            title="Load the extracted video audio as Track 2 (Overlay) underneath your voiceover"
                          >
                            <Layers size={10} />
                            Track 2
                          </button>
                        )}
                        {onDownloadSplitAudio && (
                          <button
                            type="button"
                            onClick={onDownloadSplitAudio}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold transition-colors ${subtleBtn}`}
                            title="Download extracted original audio as WAV"
                          >
                            <Download size={10} />
                            .wav
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Video Export Progress */}
                  {isExportingVideo && videoExportProgress && (
                    <div
                      className={`px-2.5 py-2 rounded-lg border space-y-1.5 text-[11px] ${
                        darkTheme
                          ? 'bg-zinc-950 border-zinc-800 text-zinc-200'
                          : 'bg-white border-zinc-200 text-zinc-700'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium tabular-nums">
                          Rendering video with voiceover… {videoExportProgress.percent}% (
                          {formatScriptClock(videoExportProgress.elapsed)} /{' '}
                          {formatScriptClock(videoExportProgress.total)})
                        </span>
                        {onCancelVideoExport && (
                          <button
                            type="button"
                            onClick={onCancelVideoExport}
                            className="text-red-500 hover:text-red-400 font-semibold"
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-zinc-700/30 overflow-hidden">
                        <div
                          className="h-full bg-indigo-500 transition-[width] duration-150"
                          style={{ width: `${videoExportProgress.percent}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {/* Split / Export Errors */}
                  {(splitAudioError || videoExportError) && (
                    <p className="text-[11px] text-red-500 flex items-start gap-1.5">
                      <AlertCircle size={12} className="mt-0.5 flex-shrink-0" />
                      <span>{splitAudioError || videoExportError}</span>
                    </p>
                  )}
                </>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={onToggleSyncWithVideo}
                    className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors ${
                      syncWithVideo
                        ? darkTheme
                          ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                          : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                        : subtleBtn
                    }`}
                  >
                    {syncWithVideo ? <Link2 size={11} /> : <Unlink2 size={11} />}
                    Sync prompter
                  </button>
                  <span className={darkTheme ? 'text-zinc-400' : 'text-zinc-500'}>
                    Embedded player — use a local file or direct MP4/WebM URL for exact scrubbing &amp; pace fitting
                  </span>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  }
);

VideoReferenceFrame.displayName = 'VideoReferenceFrame';

export default VideoReferenceFrame;
