import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  FileText,
  Layers,
  Link2,
  Maximize2,
  Mic,
  Minimize2,
  Minus,
  Moon,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Sun,
  Timer,
  Trash2,
  Unlink2,
  Upload,
  Video,
} from 'lucide-react';
import {
  buildScriptTimeline,
  findTimelinePosition,
  findWpmForDuration,
  formatScriptClock,
  remapTimeOnPaceChange,
  type ScriptTimeline,
} from '../utils/scriptTiming';
import VideoReferenceFrame, {
  parseVideoUrl,
  type VideoLayout,
  type VideoReferenceHandle,
  type VideoSource,
} from './VideoReferenceFrame';
import { extractAudioFromVideo, type ExtractedVideoAudio } from '../utils/videoAudio';

export type RecorderState = 'idle' | 'recording' | 'paused';
export type RecordMode = 'replace' | 'append' | 'overlay';

export interface ScriptTeleprompterProps {
  recorderState: RecorderState;
  recordingTime: number;
  hasAudio: boolean;
  onStartRecording: (mode?: RecordMode) => Promise<boolean>;
  onPauseRecording: () => void;
  onResumeRecording: () => void;
  onStopRecording: () => void;
  onSplitVideoAudioToTrack1: (blob: Blob, displayName: string) => void;
  onSplitVideoAudioToTrack2: (blob: Blob) => void;
  onExportVideoWithAudio: (
    videoUrl: string,
    videoLabel: string,
    cueStart: number,
    signal: AbortSignal,
    onProgress: (percent: number, elapsed: number, total: number) => void
  ) => Promise<void>;
  waveformPlaying?: boolean;
  waveformTime?: number;
  waveformSeekVersion?: number;
}

type PrompterMode = 'pacer' | 'scroll';
type ViewTab = 'edit' | 'read';

interface StoredScriptSettings {
  scriptText: string;
  wpm: number;
  paragraphPauseSec: number;
  smartPauses: boolean;
  prompterMode: PrompterMode;
  countdownSec: 0 | 3 | 5;
  fontSizeIndex: number;
  darkTheme: boolean;
  syncWithRecorder: boolean;
  isCollapsed: boolean;
  videoLayout: VideoLayout;
  syncWithVideo: boolean;
  savedVideoUrl: string;
}

const STORAGE_KEY = 'audio-studio.script-teleprompter.v1';

const DEFAULT_SETTINGS: StoredScriptSettings = {
  scriptText: '',
  wpm: 100,
  paragraphPauseSec: 1.2,
  smartPauses: true,
  prompterMode: 'pacer',
  countdownSec: 3,
  fontSizeIndex: 1,
  darkTheme: true,
  syncWithRecorder: true,
  isCollapsed: false,
  videoLayout: 'side',
  syncWithVideo: true,
  savedVideoUrl: '',
};

const PACE_PRESETS = [
  { label: 'Slow', wpm: 75 },
  { label: 'Calm', wpm: 100 },
  { label: 'Natural', wpm: 135 },
  { label: 'Brisk', wpm: 170 },
] as const;

const FONT_SIZES = [
  { label: 'S', className: 'text-lg md:text-xl leading-[1.8]' },
  { label: 'M', className: 'text-xl md:text-2xl leading-[1.75]' },
  { label: 'L', className: 'text-2xl md:text-3xl leading-[1.68]' },
  { label: 'XL', className: 'text-3xl md:text-4xl leading-[1.6]' },
] as const;

function loadStoredSettings(): StoredScriptSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<StoredScriptSettings>;
    return {
      scriptText: typeof parsed.scriptText === 'string' ? parsed.scriptText : DEFAULT_SETTINGS.scriptText,
      wpm: typeof parsed.wpm === 'number' ? Math.max(40, Math.min(240, parsed.wpm)) : DEFAULT_SETTINGS.wpm,
      paragraphPauseSec:
        typeof parsed.paragraphPauseSec === 'number'
          ? Math.max(0, Math.min(3, parsed.paragraphPauseSec))
          : DEFAULT_SETTINGS.paragraphPauseSec,
      smartPauses: typeof parsed.smartPauses === 'boolean' ? parsed.smartPauses : DEFAULT_SETTINGS.smartPauses,
      prompterMode: parsed.prompterMode === 'scroll' ? 'scroll' : 'pacer',
      countdownSec:
        parsed.countdownSec === 0 || parsed.countdownSec === 3 || parsed.countdownSec === 5
          ? parsed.countdownSec
          : DEFAULT_SETTINGS.countdownSec,
      fontSizeIndex:
        typeof parsed.fontSizeIndex === 'number'
          ? Math.max(0, Math.min(FONT_SIZES.length - 1, Math.round(parsed.fontSizeIndex)))
          : DEFAULT_SETTINGS.fontSizeIndex,
      darkTheme: typeof parsed.darkTheme === 'boolean' ? parsed.darkTheme : DEFAULT_SETTINGS.darkTheme,
      syncWithRecorder:
        typeof parsed.syncWithRecorder === 'boolean' ? parsed.syncWithRecorder : DEFAULT_SETTINGS.syncWithRecorder,
      isCollapsed: typeof parsed.isCollapsed === 'boolean' ? parsed.isCollapsed : DEFAULT_SETTINGS.isCollapsed,
      videoLayout: parsed.videoLayout === 'top' ? 'top' : 'side',
      syncWithVideo:
        typeof parsed.syncWithVideo === 'boolean' ? parsed.syncWithVideo : DEFAULT_SETTINGS.syncWithVideo,
      savedVideoUrl:
        typeof parsed.savedVideoUrl === 'string' ? parsed.savedVideoUrl : DEFAULT_SETTINGS.savedVideoUrl,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export default function ScriptTeleprompter({
  recorderState,
  recordingTime,
  hasAudio,
  onStartRecording,
  onPauseRecording,
  onResumeRecording,
  onStopRecording,
  onSplitVideoAudioToTrack1,
  onSplitVideoAudioToTrack2,
  onExportVideoWithAudio,
  waveformPlaying = false,
  waveformTime = 0,
  waveformSeekVersion = 0,
}: ScriptTeleprompterProps) {
  const initial = useMemo(() => loadStoredSettings(), []);

  const [scriptText, setScriptText] = useState(initial.scriptText);
  const [wpm, setWpm] = useState(initial.wpm);
  const [paragraphPauseSec, setParagraphPauseSec] = useState(initial.paragraphPauseSec);
  const [smartPauses, setSmartPauses] = useState(initial.smartPauses);
  const [prompterMode, setPrompterMode] = useState<PrompterMode>(initial.prompterMode);
  const [countdownSec, setCountdownSec] = useState<0 | 3 | 5>(initial.countdownSec);
  const [fontSizeIndex, setFontSizeIndex] = useState(initial.fontSizeIndex);
  const [darkTheme, setDarkTheme] = useState(initial.darkTheme);
  const [syncWithRecorder, setSyncWithRecorder] = useState(initial.syncWithRecorder);
  const [isCollapsed, setIsCollapsed] = useState(initial.isCollapsed);

  // Reference video frame state
  const [videoSource, setVideoSource] = useState<VideoSource | null>(() =>
    initial.savedVideoUrl ? parseVideoUrl(initial.savedVideoUrl) : null
  );
  const [showVideoPanel, setShowVideoPanel] = useState<boolean>(() => Boolean(initial.savedVideoUrl));
  const [videoLayout, setVideoLayout] = useState<VideoLayout>(initial.videoLayout);
  const [syncWithVideo, setSyncWithVideo] = useState<boolean>(initial.syncWithVideo);
  const [videoMuted, setVideoMuted] = useState(true);
  const [videoVolume, setVideoVolume] = useState(0.8);
  const [videoDuration, setVideoDuration] = useState(0);
  const [videoIsPlaying, setVideoIsPlaying] = useState(false);
  const [videoCueStart, setVideoCueStart] = useState(0);
  const [followWaveform, setFollowWaveform] = useState(false);

  // Split audio & video+voiceover export state
  const [isSplittingAudio, setIsSplittingAudio] = useState(false);
  const [splitAudio, setSplitAudio] = useState<ExtractedVideoAudio | null>(null);
  const [splitAudioError, setSplitAudioError] = useState<string | null>(null);
  const [isExportingVideo, setIsExportingVideo] = useState(false);
  const [videoExportProgress, setVideoExportProgress] = useState<{
    percent: number;
    elapsed: number;
    total: number;
  } | null>(null);
  const [videoExportError, setVideoExportError] = useState<string | null>(null);
  const videoExportAbortRef = useRef<AbortController | null>(null);
  const splitAudioUrlRef = useRef<string | null>(null);

  const [viewTab, setViewTab] = useState<ViewTab>(
    initial.scriptText.trim() || initial.savedVideoUrl ? 'read' : 'edit'
  );
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Playback state
  const [isReading, setIsReading] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [countdownAction, setCountdownAction] = useState<'read' | RecordMode | null>(null);

  const elapsedRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number | null>(null);
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const videoRef = useRef<VideoReferenceHandle | null>(null);
  const videoObjectUrlRef = useRef<string | null>(null);
  const lastVideoDriftSyncRef = useRef<number>(0);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const tokenElsRef = useRef<Map<number, HTMLSpanElement>>(new Map());
  const lastScrolledTokenRef = useRef<number>(-1);
  const isProgrammaticScrollRef = useRef(false);

  const linkedToRecordingRef = useRef(false);
  const initiatedFromPrompterRef = useRef(false);
  const prevRecorderStateRef = useRef<RecorderState>(recorderState);
  const prevWaveformPlayingRef = useRef<boolean>(waveformPlaying);
  const prevWaveformSeekVersionRef = useRef<number>(waveformSeekVersion);

  const timeline = useMemo(
    () => buildScriptTimeline(scriptText, { wpm, paragraphPauseSec, smartPauses }),
    [scriptText, wpm, paragraphPauseSec, smartPauses]
  );

  const prevTimelineRef = useRef<ScriptTimeline>(timeline);
  const prevScriptTextRef = useRef(scriptText);

  const hasScript = timeline.tokens.length > 0;
  const hasVideo = videoSource !== null;
  const canRunPrompter = hasScript || hasVideo;
  const position = useMemo(() => findTimelinePosition(timeline, elapsedTime), [timeline, elapsedTime]);

  // Persist settings to localStorage
  useEffect(() => {
    try {
      const payload: StoredScriptSettings = {
        scriptText,
        wpm,
        paragraphPauseSec,
        smartPauses,
        prompterMode,
        countdownSec,
        fontSizeIndex,
        darkTheme,
        syncWithRecorder,
        isCollapsed,
        videoLayout,
        syncWithVideo,
        savedVideoUrl: videoSource?.originalUrl || '',
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      /* ignore quota / privacy errors */
    }
  }, [
    scriptText,
    wpm,
    paragraphPauseSec,
    smartPauses,
    prompterMode,
    countdownSec,
    fontSizeIndex,
    darkTheme,
    syncWithRecorder,
    isCollapsed,
    videoLayout,
    syncWithVideo,
    videoSource,
  ]);

  // Keep reading position stable when WPM / pause settings change live
  useEffect(() => {
    const oldTimeline = prevTimelineRef.current;
    const textChanged = prevScriptTextRef.current !== scriptText;

    if (oldTimeline !== timeline) {
      let nextTime = elapsedRef.current;
      if (textChanged) {
        nextTime = Math.max(0, Math.min(elapsedRef.current, timeline.totalDuration));
        if (timeline.tokens.length === 0) {
          setIsReading(false);
          nextTime = 0;
        }
      } else {
        nextTime = remapTimeOnPaceChange(oldTimeline, timeline, elapsedRef.current);
      }
      elapsedRef.current = nextTime;
      setElapsedTime(nextTime);
      prevTimelineRef.current = timeline;
      prevScriptTextRef.current = scriptText;
    }
  }, [timeline, scriptText]);

  const clearCountdown = useCallback(() => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setCountdown(null);
    setCountdownAction(null);
  }, []);

  const clearSplitAudioState = useCallback(() => {
    if (splitAudioUrlRef.current) {
      URL.revokeObjectURL(splitAudioUrlRef.current);
      splitAudioUrlRef.current = null;
    }
    setSplitAudio(null);
    setSplitAudioError(null);
    setVideoExportError(null);
    videoExportAbortRef.current?.abort();
    videoExportAbortRef.current = null;
  }, []);

  // Cleanup timers, video blob URL, and split audio blob URL on unmount
  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (countdownTimerRef.current) clearInterval(countdownTimerRef.current);
      if (videoObjectUrlRef.current) {
        URL.revokeObjectURL(videoObjectUrlRef.current);
        videoObjectUrlRef.current = null;
      }
      if (splitAudioUrlRef.current) {
        URL.revokeObjectURL(splitAudioUrlRef.current);
        splitAudioUrlRef.current = null;
      }
      videoExportAbortRef.current?.abort();
    };
  }, []);

  const handleSelectVideoFile = useCallback((file: File) => {
    clearSplitAudioState();
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    const objectUrl = URL.createObjectURL(file);
    videoObjectUrlRef.current = objectUrl;
    setVideoSource({
      kind: 'file',
      url: objectUrl,
      label: file.name,
    });
    setVideoCueStart(0);
    setVideoDuration(0);
    setVideoMuted(true);
    setShowVideoPanel(true);
    setIsCollapsed(false);
  }, [clearSplitAudioState]);

  const handleLoadVideoUrl = useCallback((rawUrl: string): string | null => {
    const parsed = parseVideoUrl(rawUrl);
    if (!parsed) {
      return 'Enter a valid http(s) video URL (.mp4, .webm, .mov, YouTube, or Vimeo).';
    }
    clearSplitAudioState();
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    setVideoSource(parsed);
    setVideoCueStart(0);
    setVideoDuration(0);
    setVideoMuted(true);
    setShowVideoPanel(true);
    setIsCollapsed(false);
    return null;
  }, [clearSplitAudioState]);

  const handleClearVideo = useCallback(() => {
    videoRef.current?.pause();
    clearSplitAudioState();
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    setVideoSource(null);
    setVideoDuration(0);
    setVideoIsPlaying(false);
    setVideoCueStart(0);
    setFollowWaveform(false);
    if (!hasScript) {
      setIsReading(false);
      setViewTab('edit');
    }
  }, [hasScript, clearSplitAudioState]);

  const handleSplitAudio = useCallback(async () => {
    if (!videoSource || (videoSource.kind !== 'file' && videoSource.kind !== 'url')) return;
    setIsSplittingAudio(true);
    setSplitAudioError(null);
    try {
      const extracted = await extractAudioFromVideo(videoSource.url, videoSource.label);
      if (splitAudioUrlRef.current) {
        URL.revokeObjectURL(splitAudioUrlRef.current);
      }
      splitAudioUrlRef.current = extracted.url;
      setSplitAudio(extracted);
      // Mute original video audio now that it has been split off
      setVideoMuted(true);
      setFollowWaveform(true);

      const baseName = videoSource.label.replace(/\.[^.]+$/, '') || 'Video';
      if (!hasAudio) {
        onSplitVideoAudioToTrack1(extracted.blob, `${baseName} (Video Audio)`);
      } else {
        onSplitVideoAudioToTrack2(extracted.blob);
      }
    } catch (err) {
      setSplitAudioError(err instanceof Error ? err.message : 'Failed to split audio from video.');
    } finally {
      setIsSplittingAudio(false);
    }
  }, [videoSource, hasAudio, onSplitVideoAudioToTrack1, onSplitVideoAudioToTrack2]);

  const handleLoadSplitToTrack1 = useCallback(() => {
    if (!splitAudio || !videoSource) return;
    const baseName = videoSource.label.replace(/\.[^.]+$/, '') || 'Video';
    onSplitVideoAudioToTrack1(splitAudio.blob, `${baseName} (Video Audio)`);
    setVideoMuted(true);
    setFollowWaveform(true);
  }, [splitAudio, videoSource, onSplitVideoAudioToTrack1]);

  const handleLoadSplitToTrack2 = useCallback(() => {
    if (!splitAudio) return;
    onSplitVideoAudioToTrack2(splitAudio.blob);
    setVideoMuted(true);
    setFollowWaveform(true);
  }, [splitAudio, onSplitVideoAudioToTrack2]);

  const handleDownloadSplitAudio = useCallback(() => {
    if (!splitAudio) return;
    const link = document.createElement('a');
    link.href = splitAudio.url;
    link.download = splitAudio.fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, [splitAudio]);

  const handleExportVideoWithVoiceover = useCallback(async () => {
    if (!videoSource || (videoSource.kind !== 'file' && videoSource.kind !== 'url') || !hasAudio) return;
    videoExportAbortRef.current?.abort();
    const controller = new AbortController();
    videoExportAbortRef.current = controller;
    setIsExportingVideo(true);
    setVideoExportError(null);
    setVideoExportProgress({ percent: 0, elapsed: 0, total: Math.max(0, videoDuration - videoCueStart) });

    try {
      await onExportVideoWithAudio(
        videoSource.url,
        videoSource.label,
        videoCueStart,
        controller.signal,
        (percent, elapsed, total) => setVideoExportProgress({ percent, elapsed, total })
      );
    } catch (err) {
      if (!controller.signal.aborted) {
        setVideoExportError(err instanceof Error ? err.message : 'Failed to export video with voiceover.');
      }
    } finally {
      if (videoExportAbortRef.current === controller) {
        videoExportAbortRef.current = null;
      }
      setIsExportingVideo(false);
      setVideoExportProgress(null);
    }
  }, [videoSource, hasAudio, videoDuration, videoCueStart, onExportVideoWithAudio]);

  const handleCancelVideoExport = useCallback(() => {
    videoExportAbortRef.current?.abort();
    videoExportAbortRef.current = null;
  }, []);

  const handleCueStartChange = useCallback((seconds: number) => {
    const nextCue = Math.max(0, seconds);
    setVideoCueStart(nextCue);
    elapsedRef.current = 0;
    setElapsedTime(0);
    lastScrolledTokenRef.current = -1;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: 'auto' });
    }
  }, []);

  const handleFitPaceToVideo = useCallback(() => {
    if (!hasScript || videoDuration <= 0) return;
    const span = Math.max(1, videoDuration - videoCueStart);
    const targetWpm = findWpmForDuration(scriptText, span, {
      paragraphPauseSec,
      smartPauses,
    });
    setWpm(targetWpm);
  }, [hasScript, videoDuration, videoCueStart, scriptText, paragraphPauseSec, smartPauses]);

  const handleUserSeekVideo = useCallback(
    (newVideoTime: number) => {
      if (!syncWithVideo) return;
      const mapped = Math.max(0, newVideoTime - videoCueStart);
      if (hasScript) {
        const clamped = Math.min(timeline.totalDuration, mapped);
        elapsedRef.current = clamped;
        setElapsedTime(clamped);
        lastScrolledTokenRef.current = -1;
        if (prompterMode === 'scroll' && scrollContainerRef.current && timeline.totalDuration > 0) {
          const maxScroll = Math.max(
            0,
            scrollContainerRef.current.scrollHeight - scrollContainerRef.current.clientHeight
          );
          isProgrammaticScrollRef.current = true;
          scrollContainerRef.current.scrollTop = (clamped / timeline.totalDuration) * maxScroll;
          requestAnimationFrame(() => {
            isProgrammaticScrollRef.current = false;
          });
        }
      } else {
        elapsedRef.current = mapped;
        setElapsedTime(mapped);
      }
    },
    [syncWithVideo, videoCueStart, hasScript, timeline.totalDuration, prompterMode]
  );

  // Lock body scroll in fullscreen focus mode
  useEffect(() => {
    if (!isFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isFullscreen]);

  // Animation loop driving reading clock, smooth scroll, and gentle video drift sync
  useEffect(() => {
    const canTrackClock = timeline.totalDuration > 0 || (hasVideo && syncWithVideo);
    if (!isReading || !canTrackClock) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastFrameRef.current = null;
      return;
    }

    const totalDur = timeline.totalDuration;
    lastFrameRef.current = performance.now();

    const tick = (now: number) => {
      const prev = lastFrameRef.current ?? now;
      lastFrameRef.current = now;

      // Pause advancing the teleprompter clock while a remote native video is actively buffering
      const vHandle = videoRef.current;
      const waitingOnVideo = Boolean(
        hasVideo && syncWithVideo && vHandle?.isNative() && vHandle.isBuffering()
      );

      let next = elapsedRef.current;
      if (!waitingOnVideo) {
        if (totalDur > 0) {
          const dt = Math.min(0.2, Math.max(0, (now - prev) / 1000));
          next = Math.min(totalDur, elapsedRef.current + dt);
        } else if (hasVideo && vHandle?.isNative()) {
          // Script-free video voiceover: follow the video clock directly
          next = Math.max(0, vHandle.getCurrentTime() - videoCueStart);
        } else {
          const dt = Math.min(0.2, Math.max(0, (now - prev) / 1000));
          next = elapsedRef.current + dt;
        }
        elapsedRef.current = next;
        setElapsedTime(next);
      }

      // Gently re-sync native video if drift exceeds 0.45s
      if (hasVideo && syncWithVideo && vHandle?.isNative() && !waitingOnVideo && totalDur > 0) {
        const vDur = vHandle.getDuration();
        const targetVideoTime = videoCueStart + next;
        if (vDur > 0 && targetVideoTime < vDur - 0.15) {
          const drift = Math.abs(vHandle.getCurrentTime() - targetVideoTime);
          if (drift > 0.45 && now - lastVideoDriftSyncRef.current > 650) {
            lastVideoDriftSyncRef.current = now;
            vHandle.seek(targetVideoTime);
          }
        }
      }

      if (prompterMode === 'scroll' && scrollContainerRef.current && totalDur > 0) {
        const container = scrollContainerRef.current;
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        isProgrammaticScrollRef.current = true;
        container.scrollTop = (next / totalDur) * maxScroll;
        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
      }

      if (totalDur > 0 && next >= totalDur) {
        setIsReading(false);
        if (hasVideo && syncWithVideo && recorderState === 'idle') {
          videoRef.current?.pause();
        }
        rafRef.current = null;
        return;
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);

    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isReading, timeline.totalDuration, prompterMode, hasVideo, syncWithVideo, videoCueStart, recorderState]);

  // Sync scroll position when switching between Word Pacer and Smooth Scroll modes
  useEffect(() => {
    if (viewTab !== 'read') return;
    if (prompterMode === 'scroll') {
      const id = requestAnimationFrame(() => {
        const container = scrollContainerRef.current;
        if (!container || timeline.totalDuration <= 0) return;
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        isProgrammaticScrollRef.current = true;
        container.scrollTop = (elapsedRef.current / timeline.totalDuration) * maxScroll;
        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
      });
      return () => cancelAnimationFrame(id);
    } else {
      lastScrolledTokenRef.current = -1;
    }
  }, [prompterMode, viewTab, timeline.totalDuration]);

  // Auto-scroll active token into the reading zone in Word Pacer mode
  useEffect(() => {
    if (viewTab !== 'read' || prompterMode !== 'pacer') return;
    if (position.tokenIndex < 0) return;
    if (position.tokenIndex === lastScrolledTokenRef.current && elapsedTime > 0) return;

    const container = scrollContainerRef.current;
    const el = tokenElsRef.current.get(position.tokenIndex);
    if (!container || !el) return;

    lastScrolledTokenRef.current = position.tokenIndex;

    const containerRect = container.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const elTopInContent = elRect.top - containerRect.top + container.scrollTop;
    const targetTop = Math.max(0, elTopInContent - container.clientHeight * 0.36);

    if (Math.abs(targetTop - container.scrollTop) > 16) {
      container.scrollTo({
        top: targetTop,
        behavior: elapsedTime === 0 ? 'auto' : 'smooth',
      });
    }
  }, [position.tokenIndex, prompterMode, viewTab, elapsedTime]);

  // Sync teleprompter & video state with VoiceRecorder transitions
  useEffect(() => {
    const prev = prevRecorderStateRef.current;
    prevRecorderStateRef.current = recorderState;
    if (prev === recorderState) return;

    if (prev === 'idle' && recorderState === 'recording') {
      const shouldLink = initiatedFromPrompterRef.current || (syncWithRecorder && canRunPrompter);
      initiatedFromPrompterRef.current = false;
      if (shouldLink && canRunPrompter) {
        linkedToRecordingRef.current = true;
        clearCountdown();
        setIsCollapsed(false);
        setViewTab('read');
        if (hasScript && elapsedRef.current >= timeline.totalDuration) {
          elapsedRef.current = 0;
          setElapsedTime(0);
          lastScrolledTokenRef.current = -1;
        }
        if (hasVideo && syncWithVideo) {
          videoRef.current?.seek(videoCueStart + elapsedRef.current);
          videoRef.current?.play();
        }
        setIsReading(true);
      }
    } else if (prev === 'recording' && recorderState === 'paused') {
      if (linkedToRecordingRef.current) {
        setIsReading(false);
        if (hasVideo && syncWithVideo) {
          videoRef.current?.pause();
        }
      }
    } else if (prev === 'paused' && recorderState === 'recording') {
      if (linkedToRecordingRef.current && canRunPrompter) {
        if (!hasScript || elapsedRef.current < timeline.totalDuration) {
          setIsReading(true);
        }
        if (hasVideo && syncWithVideo) {
          videoRef.current?.play();
        }
      }
    } else if ((prev === 'recording' || prev === 'paused') && recorderState === 'idle') {
      if (linkedToRecordingRef.current) {
        setIsReading(false);
        linkedToRecordingRef.current = false;
        if (hasVideo && syncWithVideo) {
          videoRef.current?.pause();
        }
      }
    }
  }, [
    recorderState,
    syncWithRecorder,
    canRunPrompter,
    hasScript,
    hasVideo,
    syncWithVideo,
    videoCueStart,
    timeline.totalDuration,
    clearCountdown,
  ]);

  // Optional review sync: follow WaveSurfer audio playback when idle
  useEffect(() => {
    const prevPlaying = prevWaveformPlayingRef.current;
    const prevSeek = prevWaveformSeekVersionRef.current;
    prevWaveformPlayingRef.current = waveformPlaying;
    prevWaveformSeekVersionRef.current = waveformSeekVersion;

    if (!followWaveform || !hasVideo || recorderState !== 'idle' || isReading) return;

    if (waveformSeekVersion !== prevSeek) {
      videoRef.current?.seek(videoCueStart + waveformTime);
    }
    if (!prevPlaying && waveformPlaying) {
      videoRef.current?.seek(videoCueStart + waveformTime);
      videoRef.current?.play();
    } else if (prevPlaying && !waveformPlaying) {
      videoRef.current?.pause();
    }
  }, [
    followWaveform,
    hasVideo,
    recorderState,
    isReading,
    waveformPlaying,
    waveformTime,
    waveformSeekVersion,
    videoCueStart,
  ]);

  const resetReading = useCallback(() => {
    clearCountdown();
    setIsReading(false);
    elapsedRef.current = 0;
    setElapsedTime(0);
    lastScrolledTokenRef.current = -1;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
    }
    if (hasVideo && syncWithVideo) {
      videoRef.current?.pause();
      videoRef.current?.seek(videoCueStart);
    }
  }, [clearCountdown, hasVideo, syncWithVideo, videoCueStart]);

  const beginActionAfterCountdown = useCallback(
    async (action: 'read' | RecordMode) => {
      if (!canRunPrompter) return;

      if (hasScript && elapsedRef.current >= timeline.totalDuration) {
        elapsedRef.current = 0;
        setElapsedTime(0);
        lastScrolledTokenRef.current = -1;
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({ top: 0, behavior: 'auto' });
        }
      } else if (!hasScript && hasVideo && videoDuration > 0 && videoCueStart + elapsedRef.current >= videoDuration - 0.15) {
        elapsedRef.current = 0;
        setElapsedTime(0);
      }

      if (hasVideo && syncWithVideo) {
        videoRef.current?.pause();
        videoRef.current?.seek(videoCueStart + elapsedRef.current);
      }

      const execute = async () => {
        if (action === 'read') {
          if (hasVideo && syncWithVideo) {
            videoRef.current?.seek(videoCueStart + elapsedRef.current);
            videoRef.current?.play();
          }
          setIsReading(true);
        } else {
          initiatedFromPrompterRef.current = true;
          const started = await onStartRecording(action);
          if (!started) {
            initiatedFromPrompterRef.current = false;
          }
        }
      };

      const shouldCountdown = countdownSec > 0 && elapsedRef.current === 0;
      if (!shouldCountdown) {
        await execute();
        return;
      }

      clearCountdown();
      setCountdownAction(action);
      let remaining = countdownSec;
      setCountdown(remaining);
      countdownTimerRef.current = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          clearCountdown();
          void execute();
        } else {
          setCountdown(remaining);
        }
      }, 1000);
    },
    [
      canRunPrompter,
      hasScript,
      hasVideo,
      videoDuration,
      videoCueStart,
      syncWithVideo,
      timeline.totalDuration,
      countdownSec,
      clearCountdown,
      onStartRecording,
    ]
  );

  const handleTogglePlay = useCallback(() => {
    if (!canRunPrompter) return;
    if (countdown !== null) {
      clearCountdown();
      return;
    }

    if (recorderState === 'recording') {
      onPauseRecording();
      return;
    }
    if (recorderState === 'paused') {
      onResumeRecording();
      return;
    }

    if (isReading) {
      setIsReading(false);
      if (hasVideo && syncWithVideo) {
        videoRef.current?.pause();
      }
    } else {
      void beginActionAfterCountdown('read');
    }
  }, [
    canRunPrompter,
    countdown,
    clearCountdown,
    recorderState,
    onPauseRecording,
    onResumeRecording,
    isReading,
    hasVideo,
    syncWithVideo,
    beginActionAfterCountdown,
  ]);

  const handleVideoTogglePlay = useCallback(() => {
    if (viewTab === 'read' && syncWithVideo) {
      handleTogglePlay();
      return;
    }
    if (videoIsPlaying) {
      videoRef.current?.pause();
    } else {
      videoRef.current?.play();
    }
  }, [viewTab, syncWithVideo, handleTogglePlay, videoIsPlaying]);

  const handleRecordAndRead = useCallback(
    (mode: RecordMode = 'replace') => {
      if (!canRunPrompter) return;
      setViewTab('read');
      if (recorderState !== 'idle') return;
      if (countdown !== null) {
        clearCountdown();
        return;
      }
      setIsReading(false);
      void beginActionAfterCountdown(mode);
    },
    [canRunPrompter, recorderState, countdown, clearCountdown, beginActionAfterCountdown]
  );

  const handleSeekToToken = useCallback(
    (tokenIndex: number) => {
      const tok = timeline.tokens[tokenIndex];
      if (!tok) return;
      elapsedRef.current = tok.startTime;
      setElapsedTime(tok.startTime);
      lastScrolledTokenRef.current = -1;
      if (prompterMode === 'scroll' && scrollContainerRef.current && timeline.totalDuration > 0) {
        const maxScroll = Math.max(0, scrollContainerRef.current.scrollHeight - scrollContainerRef.current.clientHeight);
        scrollContainerRef.current.scrollTop = (tok.startTime / timeline.totalDuration) * maxScroll;
      }
      if (hasVideo && syncWithVideo) {
        videoRef.current?.seek(videoCueStart + tok.startTime);
      }
    },
    [timeline, prompterMode, hasVideo, syncWithVideo, videoCueStart]
  );

  const handleManualScroll = useCallback(() => {
    if (prompterMode !== 'scroll' || isReading || isProgrammaticScrollRef.current) return;
    const container = scrollContainerRef.current;
    if (!container || timeline.totalDuration <= 0) return;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    if (maxScroll <= 0) return;
    const ratio = Math.max(0, Math.min(1, container.scrollTop / maxScroll));
    const nextTime = ratio * timeline.totalDuration;
    elapsedRef.current = nextTime;
    setElapsedTime(nextTime);
    if (hasVideo && syncWithVideo) {
      videoRef.current?.seek(videoCueStart + nextTime);
    }
  }, [prompterMode, isReading, timeline.totalDuration, hasVideo, syncWithVideo, videoCueStart]);

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      setScriptText(content);
      resetReading();
      if (content.trim()) {
        setViewTab('read');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const adjustWpm = useCallback((delta: number) => {
    setWpm((prev) => Math.max(40, Math.min(240, prev + delta)));
  }, []);

  // Keyboard shortcuts when reading (ignored while typing in form inputs)
  useEffect(() => {
    if (isCollapsed || viewTab !== 'read' || !canRunPrompter) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return;
      }

      if (e.key === 'Escape' && isFullscreen) {
        e.preventDefault();
        setIsFullscreen(false);
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.key === 'ArrowUp' && hasScript) {
        e.preventDefault();
        adjustWpm(5);
      } else if (e.key === 'ArrowDown' && hasScript) {
        e.preventDefault();
        adjustWpm(-5);
      } else if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey && recorderState === 'idle') {
        e.preventDefault();
        resetReading();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isCollapsed, viewTab, canRunPrompter, hasScript, isFullscreen, handleTogglePlay, adjustWpm, recorderState, resetReading]);

  const effectiveTotalDuration =
    timeline.totalDuration > 0
      ? timeline.totalDuration
      : hasVideo && videoDuration > 0
        ? Math.max(0, videoDuration - videoCueStart)
        : 0;
  const progressPct =
    effectiveTotalDuration > 0 ? Math.min(100, (elapsedTime / effectiveTotalDuration) * 100) : 0;
  const remainingSec = Math.max(0, effectiveTotalDuration - elapsedTime);
  const activeFont = FONT_SIZES[fontSizeIndex] ?? FONT_SIZES[1];

  const isRecActive = recorderState === 'recording' || recorderState === 'paused';

  const renderPrompterControls = () => (
    <div
      className={`border-b px-4 py-3 space-y-3 ${
        isFullscreen && darkTheme
          ? 'bg-zinc-900 border-zinc-800 text-zinc-100'
          : isFullscreen
            ? 'bg-white border-zinc-200 text-zinc-900'
            : 'bg-zinc-50/80 border-zinc-200 text-zinc-900'
      }`}
    >
      {/* Row 1: Transport & Recording + Display Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {/* Play / Pause (or Pause/Resume recording when active) */}
          {recorderState === 'idle' ? (
            <>
              <button
                type="button"
                onClick={handleTogglePlay}
                disabled={!canRunPrompter}
                className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-semibold transition-all disabled:opacity-40 ${
                  isReading
                    ? 'bg-amber-500 text-white hover:bg-amber-600'
                    : 'bg-indigo-600 text-white hover:bg-indigo-700'
                }`}
                title="Practice reading without recording (Space)"
              >
                {isReading ? <Pause size={15} /> : <Play size={15} />}
                {countdown !== null && countdownAction === 'read'
                  ? `Cancel (${countdown})`
                  : isReading
                    ? 'Pause'
                    : elapsedTime > 0 && !position.completed
                      ? 'Resume'
                      : 'Rehearse'}
              </button>

              <button
                type="button"
                onClick={() => handleRecordAndRead('replace')}
                disabled={!canRunPrompter}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-semibold bg-red-600 text-white hover:bg-red-700 transition-all disabled:opacity-40 shadow-sm"
                title={
                  hasVideo && syncWithVideo
                    ? 'Start a new voiceover recording (Track 1) synced with this video and script'
                    : 'Start voice recording synced with this script'
                }
              >
                <Mic size={15} />
                {countdown !== null && countdownAction === 'replace'
                  ? `Starting (${countdown})…`
                  : hasVideo && !hasScript
                    ? 'Record with Video'
                    : 'Record & Read'}
              </button>

              {hasAudio && (
                <>
                  <button
                    type="button"
                    onClick={() => handleRecordAndRead('overlay')}
                    disabled={!canRunPrompter}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 transition-all disabled:opacity-40"
                    title="Record your voiceover onto Track 2 (Overlay) while keeping Track 1 (e.g. split video audio) underneath"
                  >
                    <Layers size={13} />
                    {countdown !== null && countdownAction === 'overlay'
                      ? `Starting (${countdown})…`
                      : 'Voiceover (Track 2)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRecordAndRead('append')}
                    disabled={!canRunPrompter}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 transition-all disabled:opacity-40"
                    title="Append a new recorded take to the current audio while reading"
                  >
                    <Mic size={13} />
                    {countdown !== null && countdownAction === 'append'
                      ? `Starting (${countdown})…`
                      : 'Continue & Read'}
                  </button>
                </>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-red-50 border border-red-200 text-red-700">
              <span
                className={`w-2.5 h-2.5 rounded-full ${
                  recorderState === 'recording' ? 'bg-red-500 animate-pulse' : 'bg-amber-400'
                }`}
              />
              <span className="font-mono text-sm font-bold tabular-nums">
                {formatScriptClock(recordingTime)}
              </span>
              <span className="text-[11px] font-bold uppercase tracking-wider text-red-500">
                {recorderState === 'paused' ? 'Paused' : 'Rec'}
              </span>
              <div className="h-4 w-px bg-red-200 mx-1" />
              {recorderState === 'recording' ? (
                <button
                  type="button"
                  onClick={onPauseRecording}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-white text-amber-600 border border-amber-200 hover:bg-amber-50 text-xs font-semibold"
                  title="Pause recording & script (Space)"
                >
                  <Pause size={13} />
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onResumeRecording}
                  className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-white text-emerald-600 border border-emerald-200 hover:bg-emerald-50 text-xs font-semibold"
                  title="Resume recording & script (Space)"
                >
                  <Play size={13} />
                  Resume
                </button>
              )}
              <button
                type="button"
                onClick={onStopRecording}
                className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-red-600 text-white hover:bg-red-700 text-xs font-semibold"
                title="Stop recording and load into waveform editor"
              >
                <Square size={12} fill="currentColor" />
                Stop
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={resetReading}
            disabled={isRecActive || (elapsedTime === 0 && countdown === null)}
            className={`w-9 h-9 flex items-center justify-center rounded-lg border transition-colors disabled:opacity-40 ${
              isFullscreen && darkTheme
                ? 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100'
            }`}
            title="Reset to start (R)"
          >
            <RotateCcw size={15} />
          </button>
        </div>

        {/* Right: Mode + Theme + Font + Fullscreen */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Pacer vs Smooth Scroll */}
          <div
            className={`flex items-center p-0.5 rounded-lg border text-xs font-medium ${
              isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700'
                : 'bg-zinc-100 border-zinc-200'
            }`}
          >
            <button
              type="button"
              onClick={() => setPrompterMode('pacer')}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                prompterMode === 'pacer'
                  ? isFullscreen && darkTheme
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white text-zinc-900 shadow-sm'
                  : isFullscreen && darkTheme
                    ? 'text-zinc-400 hover:text-zinc-200'
                    : 'text-zinc-500 hover:text-zinc-700'
              }`}
              title="Highlight each word at your chosen pace"
            >
              Word Pacer
            </button>
            <button
              type="button"
              onClick={() => setPrompterMode('scroll')}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                prompterMode === 'scroll'
                  ? isFullscreen && darkTheme
                    ? 'bg-indigo-600 text-white'
                    : 'bg-white text-zinc-900 shadow-sm'
                  : isFullscreen && darkTheme
                    ? 'text-zinc-400 hover:text-zinc-200'
                    : 'text-zinc-500 hover:text-zinc-700'
              }`}
              title="Continuously scroll text at your chosen pace"
            >
              Smooth Scroll
            </button>
          </div>

          {/* Font size */}
          <div
            className={`flex items-center rounded-lg border ${
              isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700 text-zinc-200'
                : 'bg-white border-zinc-200 text-zinc-600'
            }`}
          >
            <button
              type="button"
              onClick={() => setFontSizeIndex((i) => Math.max(0, i - 1))}
              disabled={fontSizeIndex === 0}
              className="px-2 py-1.5 hover:text-indigo-500 disabled:opacity-30 text-xs font-bold"
              title="Smaller text"
            >
              A-
            </button>
            <span className="px-1.5 text-[11px] font-mono opacity-70">{activeFont.label}</span>
            <button
              type="button"
              onClick={() => setFontSizeIndex((i) => Math.min(FONT_SIZES.length - 1, i + 1))}
              disabled={fontSizeIndex === FONT_SIZES.length - 1}
              className="px-2 py-1.5 hover:text-indigo-500 disabled:opacity-30 text-xs font-bold"
              title="Larger text"
            >
              A+
            </button>
          </div>

          {/* Dark / Light prompter theme */}
          <button
            type="button"
            onClick={() => setDarkTheme((d) => !d)}
            className={`w-8 h-8 flex items-center justify-center rounded-lg border transition-colors ${
              isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700 text-amber-300 hover:bg-zinc-700'
                : 'bg-white border-zinc-200 text-zinc-600 hover:bg-zinc-100'
            }`}
            title={darkTheme ? 'Switch prompter to light background' : 'Switch prompter to dark studio background'}
          >
            {darkTheme ? <Sun size={15} /> : <Moon size={15} />}
          </button>

          {/* Fullscreen Focus mode */}
          <button
            type="button"
            onClick={() => setIsFullscreen((f) => !f)}
            className={`flex items-center gap-1.5 px-2.5 h-8 rounded-lg border text-xs font-medium transition-colors ${
              isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700 text-zinc-200 hover:bg-zinc-700'
                : 'bg-white border-zinc-200 text-zinc-600 hover:bg-zinc-100'
            }`}
            title={isFullscreen ? 'Exit focus mode (Esc)' : 'Expand to distraction-free focus mode'}
          >
            {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            <span className="hidden sm:inline">{isFullscreen ? 'Exit Focus' : 'Focus'}</span>
          </button>
        </div>
      </div>

      {/* Row 2: Pace (WPM) + Presets + Pause controls + Countdown + Sync */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
        {/* WPM Control */}
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="font-semibold uppercase tracking-wider opacity-60 whitespace-nowrap">Pace</span>
          <button
            type="button"
            onClick={() => adjustWpm(-5)}
            className={`w-6 h-6 shrink-0 flex items-center justify-center rounded border ${
              isFullscreen && darkTheme
                ? 'border-zinc-700 hover:bg-zinc-800'
                : 'border-zinc-200 bg-white hover:bg-zinc-100'
            }`}
            title="Slower (-5 WPM)"
          >
            <Minus size={12} />
          </button>
          <input
            type="range"
            min={40}
            max={240}
            step={1}
            value={wpm}
            onChange={(e) => setWpm(Number(e.target.value))}
            aria-label="Reading pace in words per minute"
            className="w-24 sm:w-28 min-w-0 h-1.5 bg-zinc-300 dark:bg-zinc-700 rounded-lg appearance-none cursor-pointer accent-indigo-600"
          />
          <button
            type="button"
            onClick={() => adjustWpm(5)}
            className={`w-6 h-6 shrink-0 flex items-center justify-center rounded border ${
              isFullscreen && darkTheme
                ? 'border-zinc-700 hover:bg-zinc-800'
                : 'border-zinc-200 bg-white hover:bg-zinc-100'
            }`}
            title="Faster (+5 WPM)"
          >
            <Plus size={12} />
          </button>
          <span className="font-mono font-bold text-indigo-500 whitespace-nowrap shrink-0 min-w-[56px] text-right tabular-nums">
            {wpm} WPM
          </span>
        </div>

        {/* Presets */}
        <div className="flex items-center gap-1 shrink-0">
          {PACE_PRESETS.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => setWpm(preset.wpm)}
              className={`px-2 py-1 rounded-md font-medium transition-colors ${
                wpm === preset.wpm
                  ? 'bg-indigo-600 text-white'
                  : isFullscreen && darkTheme
                    ? 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                    : 'bg-white border border-zinc-200 text-zinc-600 hover:bg-zinc-100'
              }`}
              title={`${preset.label} (${preset.wpm} WPM)`}
            >
              {preset.label}
            </button>
          ))}
        </div>

        {/* Paragraph pause */}
        <label className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
          <span className="opacity-65 font-medium">Para pause:</span>
          <select
            value={paragraphPauseSec}
            onChange={(e) => setParagraphPauseSec(Number(e.target.value))}
            className={`px-1.5 py-1 rounded-md border text-xs font-mono ${
              isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700 text-zinc-100'
                : 'bg-white border-zinc-200 text-zinc-700'
            }`}
            title="Breath pause between paragraphs"
          >
            <option value={0}>0.0s</option>
            <option value={0.6}>0.6s</option>
            <option value={1.0}>1.0s</option>
            <option value={1.2}>1.2s</option>
            <option value={1.6}>1.6s</option>
            <option value={2.0}>2.0s</option>
            <option value={2.5}>2.5s</option>
            <option value={3.0}>3.0s</option>
          </select>
        </label>

        {/* Smart punctuation pauses */}
        <button
          type="button"
          onClick={() => setSmartPauses((s) => !s)}
          className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors shrink-0 ${
            smartPauses
              ? isFullscreen && darkTheme
                ? 'bg-indigo-950/60 border-indigo-500/40 text-indigo-300'
                : 'bg-indigo-50 border-indigo-200 text-indigo-700'
              : isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700 text-zinc-400'
                : 'bg-white border-zinc-200 text-zinc-500'
          }`}
          title="Pause gently on em-dashes (—), commas, colons, and periods"
        >
          <Sparkles size={12} />
          Punctuation pauses
        </button>

        {/* Countdown selector */}
        <div className="flex items-center gap-1 shrink-0">
          <Timer size={13} className="opacity-60" />
          {([0, 3, 5] as const).map((sec) => (
            <button
              key={sec}
              type="button"
              onClick={() => setCountdownSec(sec)}
              className={`px-1.5 py-0.5 rounded font-mono transition-colors ${
                countdownSec === sec
                  ? 'bg-indigo-600 text-white'
                  : isFullscreen && darkTheme
                    ? 'bg-zinc-800 text-zinc-400 hover:text-zinc-200'
                    : 'bg-white border border-zinc-200 text-zinc-500 hover:text-zinc-800'
              }`}
              title={sec === 0 ? 'Start immediately (no countdown)' : `${sec}-second countdown before starting`}
            >
              {sec === 0 ? 'Off' : `${sec}s`}
            </button>
          ))}
        </div>

        {/* Auto-sync with VoiceRecorder */}
        <button
          type="button"
          onClick={() => setSyncWithRecorder((s) => !s)}
          className={`flex items-center gap-1 px-2 py-1 rounded-md border font-medium transition-colors shrink-0 ${
            syncWithRecorder
              ? isFullscreen && darkTheme
                ? 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
                : 'bg-emerald-50 border-emerald-200 text-emerald-700'
              : isFullscreen && darkTheme
                ? 'bg-zinc-800 border-zinc-700 text-zinc-400'
                : 'bg-white border-zinc-200 text-zinc-500'
          }`}
          title="Automatically start, pause, and stop reading when using the Voice Recorder"
        >
          {syncWithRecorder ? <Link2 size={12} /> : <Unlink2 size={12} />}
          Sync recorder
        </button>
      </div>
    </div>
  );

  return (
    <section
      className={
        isFullscreen
          ? `fixed inset-0 z-50 flex flex-col ${darkTheme ? 'bg-zinc-950 text-zinc-100' : 'bg-zinc-50 text-zinc-900'}`
          : 'bg-white rounded-2xl border border-zinc-200 shadow-sm overflow-hidden'
      }
    >
      {/* Card Header */}
      <div
        className={`flex flex-wrap items-center justify-between gap-3 px-6 py-4 ${
          !isCollapsed ? 'border-b' : ''
        } ${
          isFullscreen && darkTheme
            ? 'bg-zinc-900 border-zinc-800'
            : isFullscreen
              ? 'bg-white border-zinc-200'
              : 'border-zinc-100'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${
              isFullscreen && darkTheme
                ? 'bg-indigo-500/20 text-indigo-300'
                : 'bg-indigo-50 text-indigo-600'
            }`}
          >
            <FileText size={16} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-sm font-bold tracking-tight">Reading Script &amp; Teleprompter</h2>
              {hasScript && (
                <span
                  className={`text-[11px] font-mono px-2 py-0.5 rounded-full ${
                    isFullscreen && darkTheme
                      ? 'bg-zinc-800 text-zinc-300'
                      : 'bg-zinc-100 text-zinc-600'
                  }`}
                >
                  {timeline.wordCount} {timeline.wordCount === 1 ? 'word' : 'words'} &middot; ~
                  {formatScriptClock(timeline.totalDuration)} at {wpm} WPM
                </span>
              )}
              {hasVideo && (
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded-full ${
                    isFullscreen && darkTheme
                      ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-500/30'
                      : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                  }`}
                >
                  <Video size={11} />
                  {videoDuration > 0 ? formatScriptClock(videoDuration) : 'Video'}
                </span>
              )}
              {isReading && (
                <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700">
                  Reading
                </span>
              )}
            </div>
            {!isFullscreen && (
              <p className="text-xs text-zinc-400">
                Paste a script, optionally add a reference video, and speak along while recording
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Add / Toggle Video Frame */}
          <button
            type="button"
            onClick={() => {
              if (isCollapsed) {
                setIsCollapsed(false);
                setShowVideoPanel(true);
              } else {
                setShowVideoPanel((v) => !v);
              }
            }}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors ${
              showVideoPanel || hasVideo
                ? isFullscreen && darkTheme
                  ? 'bg-indigo-600/25 border-indigo-500/50 text-indigo-200 hover:bg-indigo-600/35'
                  : 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                : isFullscreen && darkTheme
                  ? 'bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700'
                  : 'bg-white border-zinc-200 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
            }`}
            title={
              showVideoPanel
                ? 'Hide reference video frame'
                : hasVideo
                  ? 'Show loaded reference video frame'
                  : 'Add a playable video frame to speak along with'
            }
          >
            <Video size={13} />
            {showVideoPanel ? 'Hide Video' : hasVideo ? 'Show Video' : 'Add Video'}
          </button>

          {/* Edit / Teleprompter switcher */}
          {!isCollapsed && (
            <div
              className={`flex items-center p-0.5 rounded-lg border text-xs font-semibold ${
                isFullscreen && darkTheme
                  ? 'bg-zinc-800 border-zinc-700'
                  : 'bg-zinc-100 border-zinc-200'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  if (isFullscreen) setIsFullscreen(false);
                  setViewTab('edit');
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md transition-colors ${
                  viewTab === 'edit'
                    ? isFullscreen && darkTheme
                      ? 'bg-zinc-700 text-white'
                      : 'bg-white text-zinc-900 shadow-sm'
                    : isFullscreen && darkTheme
                      ? 'text-zinc-400 hover:text-zinc-200'
                      : 'text-zinc-500 hover:text-zinc-700'
                }`}
              >
                <Edit3 size={13} />
                Edit Script
              </button>
              <button
                type="button"
                onClick={() => setViewTab('read')}
                disabled={!canRunPrompter}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md transition-colors disabled:opacity-40 ${
                  viewTab === 'read'
                    ? isFullscreen && darkTheme
                      ? 'bg-indigo-600 text-white'
                      : 'bg-white text-zinc-900 shadow-sm'
                    : isFullscreen && darkTheme
                      ? 'text-zinc-400 hover:text-zinc-200'
                      : 'text-zinc-500 hover:text-zinc-700'
                }`}
              >
                <BookOpen size={13} />
                Teleprompter
              </button>
            </div>
          )}

          {!isFullscreen && (
            <button
              type="button"
              onClick={() => setIsCollapsed((c) => !c)}
              className="w-8 h-8 flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 transition-colors"
              title={isCollapsed ? 'Expand script panel' : 'Collapse script panel'}
              aria-expanded={!isCollapsed}
            >
              {isCollapsed ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Body */}
      {!isCollapsed && (
        <div className={isFullscreen ? 'flex-1 flex flex-col min-h-0' : 'flex flex-col'}>
          {/* Prompter Controls & Progress Strip (Teleprompter view only) */}
          {viewTab === 'read' && (
            <>
              {renderPrompterControls()}

              {/* Progress strip + live clock */}
              <div
                className={`relative border-b ${
                  darkTheme ? 'bg-zinc-900 border-zinc-800 text-zinc-300' : 'bg-zinc-50 border-zinc-200 text-zinc-600'
                }`}
              >
                <div className="h-1 w-full bg-zinc-800/30 overflow-hidden">
                  <div
                    className="h-full bg-indigo-500 transition-[width] duration-75"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between px-4 py-1.5 text-[11px] font-mono">
                  <div className="flex items-center gap-3">
                    <span className="tabular-nums">
                      {formatScriptClock(elapsedTime)} / {formatScriptClock(effectiveTotalDuration)}
                    </span>
                    {effectiveTotalDuration > 0 && (
                      <span className="opacity-55 tabular-nums">
                        -{formatScriptClock(remainingSec)} left
                      </span>
                    )}
                    {hasScript && (
                      <span className="opacity-55 hidden sm:inline tabular-nums">
                        Word {Math.min(timeline.wordCount, position.wordsRead)}/{timeline.wordCount}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    {position.isPause && isReading && !position.completed && hasScript && (
                      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 text-[10px] font-sans font-semibold">
                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />
                        {position.token?.isParagraphEnd ? 'Paragraph breath' : 'Pause'}
                      </span>
                    )}
                    {hasScript && position.completed && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 text-[10px] font-sans font-semibold">
                        <Check size={11} />
                        {isRecActive
                          ? 'Script complete — press Stop when ready'
                          : 'Script complete'}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* Unified Stage: optional Video Reference Frame + (Edit Script OR Teleprompter Reading Stage) */}
          <div
            className={
              showVideoPanel
                ? videoLayout === 'side'
                  ? `flex flex-col md:flex-row ${
                      isFullscreen
                        ? 'flex-1 min-h-0'
                        : viewTab === 'read'
                          ? 'md:h-[440px]'
                          : ''
                    }`
                  : `flex flex-col ${isFullscreen ? 'flex-1 min-h-0' : ''}`
                : isFullscreen
                  ? 'flex-1 flex flex-col min-h-0'
                  : ''
            }
          >
            {showVideoPanel && (
              <VideoReferenceFrame
                ref={videoRef}
                source={videoSource}
                layout={videoLayout}
                isFullscreen={isFullscreen}
                darkTheme={viewTab === 'read' ? darkTheme : false}
                syncWithVideo={syncWithVideo}
                cueStart={videoCueStart}
                hasScript={hasScript}
                hasAudio={hasAudio}
                followWaveform={followWaveform}
                scriptDuration={timeline.totalDuration}
                muted={videoMuted}
                volume={videoVolume}
                onSelectFile={handleSelectVideoFile}
                onLoadUrl={handleLoadVideoUrl}
                onClearVideo={handleClearVideo}
                onClosePanel={() => setShowVideoPanel(false)}
                onToggleLayout={() => setVideoLayout((l) => (l === 'side' ? 'top' : 'side'))}
                onToggleSyncWithVideo={() => setSyncWithVideo((s) => !s)}
                onToggleFollowWaveform={() => setFollowWaveform((f) => !f)}
                onMutedChange={setVideoMuted}
                onVolumeChange={setVideoVolume}
                onCueStartChange={handleCueStartChange}
                onFitPaceToVideo={handleFitPaceToVideo}
                onTogglePlay={handleVideoTogglePlay}
                onUserSeek={handleUserSeekVideo}
                onDurationChange={setVideoDuration}
                onPlayingChange={setVideoIsPlaying}
                onTimeUpdate={() => {
                  /* live scrubber time is tracked internally by VideoReferenceFrame */
                }}
                onEnded={() => {
                  if (!hasScript && recorderState === 'idle') {
                    setIsReading(false);
                  }
                }}
                isSplittingAudio={isSplittingAudio}
                splitAudioInfo={
                  splitAudio ? { duration: splitAudio.duration, fileName: splitAudio.fileName } : null
                }
                splitAudioError={splitAudioError}
                isExportingVideo={isExportingVideo}
                videoExportProgress={videoExportProgress}
                videoExportError={videoExportError}
                onSplitAudio={() => {
                  void handleSplitAudio();
                }}
                onLoadSplitToTrack1={handleLoadSplitToTrack1}
                onLoadSplitToTrack2={handleLoadSplitToTrack2}
                onDownloadSplitAudio={handleDownloadSplitAudio}
                onExportVideoWithVoiceover={() => {
                  void handleExportVideoWithVoiceover();
                }}
                onCancelVideoExport={handleCancelVideoExport}
              />
            )}

            {viewTab === 'edit' ? (
              <div className="p-6 space-y-4 min-w-0 flex-1">
                <div className="relative">
                  <textarea
                    value={scriptText}
                    onChange={(e) => setScriptText(e.target.value)}
                    rows={8}
                    placeholder={`Paste or type your reading script here...\n\nSeparate paragraphs with blank lines for natural breath pauses.\nEm-dashes (—), commas, and periods automatically add gentle pauses. You can also insert custom pauses like [pause 2s].`}
                    className="w-full p-4 bg-zinc-50 border border-zinc-200 rounded-xl text-sm md:text-base text-zinc-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 resize-y min-h-[160px]"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 px-3 py-1.5 bg-zinc-100 hover:bg-zinc-200 text-zinc-700 rounded-lg text-xs font-medium cursor-pointer transition-colors">
                      <Upload size={13} />
                      Import .txt
                      <input
                        type="file"
                        accept=".txt,.md,text/plain,text/markdown"
                        className="hidden"
                        onChange={handleImportFile}
                      />
                    </label>
                    {!showVideoPanel && (
                      <button
                        type="button"
                        onClick={() => setShowVideoPanel(true)}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg text-xs font-medium transition-colors"
                      >
                        <Video size={13} />
                        {hasVideo ? 'Show Video Frame' : 'Add Video Frame'}
                      </button>
                    )}
                    {scriptText.trim() && (
                      <button
                        type="button"
                        onClick={() => {
                          setScriptText('');
                          resetReading();
                        }}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-zinc-500 hover:text-red-600 hover:bg-red-50 rounded-lg text-xs font-medium transition-colors"
                      >
                        <Trash2 size={13} />
                        Clear
                      </button>
                    )}
                    <span className="text-xs text-zinc-400">
                      {hasScript
                        ? `${timeline.wordCount} words · ${timeline.paragraphs.length} ${
                            timeline.paragraphs.length === 1 ? 'paragraph' : 'paragraphs'
                          } · ~${formatScriptClock(timeline.totalDuration)} at ${wpm} WPM`
                        : 'Tip: Use blank lines for paragraph pauses or [pause 2s] for custom beats'}
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Quick pace adjustment even while editing */}
                    <div className="hidden sm:flex items-center gap-2 px-3 py-1.5 bg-zinc-50 border border-zinc-200 rounded-lg text-xs">
                      <span className="text-zinc-400 font-medium">Pace</span>
                      <input
                        type="range"
                        min={40}
                        max={240}
                        step={1}
                        value={wpm}
                        onChange={(e) => setWpm(Number(e.target.value))}
                        aria-label="Reading pace WPM"
                        className="w-24 h-1 bg-zinc-200 rounded-lg appearance-none cursor-pointer accent-indigo-600"
                      />
                      <span className="font-mono font-bold text-indigo-600 min-w-[54px] text-right">
                        {wpm} WPM
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={!canRunPrompter}
                      onClick={() => {
                        resetReading();
                        setViewTab('read');
                      }}
                      className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors text-sm font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <BookOpen size={15} />
                      Open Teleprompter
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              /* Teleprompter Reading Stage */
              <div
                className={`relative min-w-0 flex-1 ${
                  isFullscreen
                    ? 'min-h-0'
                    : showVideoPanel && videoLayout === 'side'
                      ? 'h-[340px] md:h-full'
                      : 'h-[340px] md:h-[400px]'
                } ${darkTheme ? 'bg-zinc-950 text-zinc-100' : 'bg-white text-zinc-900'}`}
              >
                {/* Reading eye-line indicator */}
                {hasScript && (
                  <div
                    aria-hidden="true"
                    className={`pointer-events-none absolute inset-x-0 top-[36%] -translate-y-1/2 z-10 flex items-center ${
                      prompterMode === 'scroll' ? 'opacity-100' : 'opacity-45'
                    }`}
                  >
                    <div className="w-2.5 h-5 rounded-r bg-indigo-500" />
                    <div
                      className={`flex-1 border-t border-dashed ${
                        darkTheme ? 'border-indigo-400/25' : 'border-indigo-500/25'
                      }`}
                    />
                    <div className="w-2.5 h-5 rounded-l bg-indigo-500" />
                  </div>
                )}

                {/* Top & bottom subtle vignette fades */}
                {hasScript && (
                  <>
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-x-0 top-0 h-10 z-10 bg-gradient-to-b ${
                        darkTheme ? 'from-zinc-950 to-transparent' : 'from-white to-transparent'
                      }`}
                    />
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-x-0 bottom-0 h-12 z-10 bg-gradient-to-t ${
                        darkTheme ? 'from-zinc-950 to-transparent' : 'from-white to-transparent'
                      }`}
                    />
                  </>
                )}

                {/* Countdown Overlay */}
                {countdown !== null && (
                  <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/65 backdrop-blur-xs">
                    <p className="text-xs font-semibold uppercase tracking-widest text-indigo-300 mb-2">
                      {countdownAction === 'read'
                        ? hasVideo && syncWithVideo
                          ? 'Video & reading starts in'
                          : 'Reading starts in'
                        : hasVideo && syncWithVideo
                          ? 'Recording, video & reading starts in'
                          : 'Recording & reading starts in'}
                    </p>
                    <div className="text-7xl font-bold font-mono text-white tabular-nums">
                      {countdown}
                    </div>
                    <button
                      type="button"
                      onClick={clearCountdown}
                      className="mt-5 px-4 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 text-white text-xs font-medium transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {/* Scrollable Script Text (or script-free video prompt) */}
                {hasScript ? (
                  <div
                    ref={scrollContainerRef}
                    onScroll={handleManualScroll}
                    style={{ colorScheme: darkTheme ? 'dark' : 'light' }}
                    className={`h-full overflow-y-auto px-6 md:px-10 ${
                      prompterMode === 'scroll' ? 'pt-[28%] pb-[55%]' : 'pt-14 pb-44'
                    }`}
                  >
                    <div className={`max-w-3xl mx-auto space-y-6 ${activeFont.className}`}>
                      {timeline.paragraphs.map((para) => (
                        <p key={para.index} className="tracking-tight">
                          {para.lines.map((lineTokens, lineIdx) => (
                            <React.Fragment key={lineIdx}>
                              {lineTokens.map((tok, i) => {
                                const isCurrent =
                                  prompterMode === 'pacer' &&
                                  !position.completed &&
                                  position.tokenIndex === tok.index &&
                                  (isReading || elapsedTime > 0);
                                const isPast =
                                  prompterMode === 'pacer' &&
                                  (position.completed ||
                                    (elapsedTime > 0 && tok.index < position.tokenIndex));

                                const isActiveWord = isCurrent && !position.isPause && tok.kind === 'word';
                                const isActivePauseBeat =
                                  isCurrent && (position.isPause || tok.kind !== 'word');

                                let tokenClass = '';
                                if (prompterMode === 'pacer') {
                                  if (tok.kind === 'pause') {
                                    tokenClass = isActivePauseBeat
                                      ? 'inline-flex items-center px-2 py-0.5 rounded-md text-xs font-mono align-middle bg-amber-500/25 text-amber-300 ring-1 ring-amber-400/60'
                                      : darkTheme
                                        ? 'inline-flex items-center px-2 py-0.5 rounded-md text-xs font-mono align-middle bg-zinc-800 text-zinc-400'
                                        : 'inline-flex items-center px-2 py-0.5 rounded-md text-xs font-mono align-middle bg-zinc-100 text-zinc-500';
                                  } else if (tok.kind === 'dash') {
                                    tokenClass = isActivePauseBeat
                                      ? darkTheme
                                        ? 'rounded px-1 bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/50 transition-colors duration-100'
                                        : 'rounded px-1 bg-amber-100 text-amber-900 ring-1 ring-amber-300 transition-colors duration-100'
                                      : isPast
                                        ? darkTheme
                                          ? 'px-1 text-zinc-600'
                                          : 'px-1 text-zinc-400'
                                        : darkTheme
                                          ? 'px-1 text-zinc-400'
                                          : 'px-1 text-zinc-500';
                                  } else if (isActiveWord) {
                                    tokenClass = darkTheme
                                      ? 'rounded-md px-1 bg-indigo-500/35 text-white ring-1 ring-indigo-400/70 transition-colors duration-75'
                                      : 'rounded-md px-1 bg-indigo-100 text-indigo-950 ring-1 ring-indigo-300 transition-colors duration-75';
                                  } else if (isActivePauseBeat) {
                                    // Just finished speaking this word; holding punctuation or paragraph breath
                                    tokenClass = darkTheme
                                      ? 'rounded-md px-1 bg-indigo-500/15 text-indigo-200 transition-colors duration-100'
                                      : 'rounded-md px-1 bg-indigo-50 text-indigo-800 transition-colors duration-100';
                                  } else if (isPast) {
                                    tokenClass = darkTheme ? 'px-1 text-zinc-500' : 'px-1 text-zinc-400';
                                  } else {
                                    tokenClass = darkTheme ? 'px-1 text-zinc-100' : 'px-1 text-zinc-800';
                                  }
                                } else {
                                  tokenClass =
                                    tok.kind === 'pause'
                                      ? darkTheme
                                        ? 'inline-flex items-center px-2 py-0.5 rounded-md text-xs font-mono align-middle bg-zinc-800 text-zinc-400'
                                        : 'inline-flex items-center px-2 py-0.5 rounded-md text-xs font-mono align-middle bg-zinc-100 text-zinc-500'
                                      : darkTheme
                                        ? 'px-1 text-zinc-100'
                                        : 'px-1 text-zinc-800';
                                }

                                return (
                                  <React.Fragment key={tok.index}>
                                    <span
                                      ref={(node) => {
                                        if (node) tokenElsRef.current.set(tok.index, node);
                                        else tokenElsRef.current.delete(tok.index);
                                      }}
                                      onClick={() => handleSeekToToken(tok.index)}
                                      className={`cursor-pointer hover:underline decoration-indigo-400/50 underline-offset-4 ${tokenClass}`}
                                      title="Click to jump here"
                                    >
                                      {tok.text}
                                    </span>
                                    {isActivePauseBeat && tok.isParagraphEnd && (
                                      <span
                                        aria-hidden="true"
                                        className="inline-block ml-2 align-middle w-2 h-2 rounded-full bg-indigo-400 animate-pulse"
                                      />
                                    )}
                                    {i < lineTokens.length - 1 ? ' ' : ''}
                                  </React.Fragment>
                                );
                              })}
                              {lineIdx < para.lines.length - 1 && <br />}
                            </React.Fragment>
                          ))}
                        </p>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center p-8 text-center gap-3">
                    <FileText size={28} className={darkTheme ? 'text-zinc-600' : 'text-zinc-300'} />
                    <p className={`text-sm font-medium ${darkTheme ? 'text-zinc-300' : 'text-zinc-700'}`}>
                      No script pasted yet
                    </p>
                    <p className={`text-xs max-w-xs ${darkTheme ? 'text-zinc-500' : 'text-zinc-500'}`}>
                      You can speak along freely with the video right now, or paste a script to follow word-by-word.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        if (isFullscreen) setIsFullscreen(false);
                        setViewTab('edit');
                      }}
                      className="mt-1 flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-semibold transition-colors"
                    >
                      <Edit3 size={13} />
                      Add Script
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Compact Footer Hints (Teleprompter view only) */}
          {viewTab === 'read' && (
            <div
              className={`px-4 py-2 text-[11px] border-t flex flex-wrap items-center justify-between gap-2 ${
                darkTheme
                  ? 'bg-zinc-900 border-zinc-800 text-zinc-400'
                  : 'bg-zinc-50 border-zinc-200 text-zinc-500'
              }`}
            >
              <span>
                {hasScript ? (
                  <>
                    Click any word to jump &middot; <kbd className="font-mono">Space</kbd> play/pause &middot;{' '}
                    <kbd className="font-mono">&uarr;/&darr;</kbd> pace &plusmn;5 WPM &middot;{' '}
                    <kbd className="font-mono">R</kbd> reset
                  </>
                ) : (
                  <>
                    <kbd className="font-mono">Space</kbd> play/pause video &middot;{' '}
                    <kbd className="font-mono">R</kbd> reset to cue
                  </>
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  if (isFullscreen) setIsFullscreen(false);
                  setViewTab('edit');
                }}
                className="text-indigo-400 hover:text-indigo-300 font-medium"
              >
                {hasScript ? 'Edit text' : 'Add script'}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
