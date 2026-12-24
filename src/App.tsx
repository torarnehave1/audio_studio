/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef, useState, useCallback, forwardRef, useImperativeHandle } from 'react';
import WaveSurfer from 'wavesurfer.js';
import RegionsPlugin from 'wavesurfer.js/dist/plugins/regions.js';
import TimelinePlugin from 'wavesurfer.js/dist/plugins/timeline.js';
import {
  Play,
  Pause,
  Scissors,
  Download,
  Upload,
  Zap,
  Sparkles,
  Link as LinkIcon,
  Volume2,
  VolumeX,
  RotateCcw,
  Trash2,
  Music,
  FileAudio,
  Loader2,
  ZoomIn,
  LogIn,
  LogOut,
  FolderOpen,
  Save,
  X,
  Search,
  ChevronRight,
  Mic,
  MicOff,
  Square,
  ScissorsLineDashed,
  Layers,
  Pencil,
  FileText,
  Globe,
  Copy
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import {
  audioBufferToWav,
  audioBufferToMp3,
  estimateAudioSizeBytes,
  formatFileSize,
  SAVE_AUDIO_PRESETS,
  type SaveAudioFormat,
} from './utils/audio';
import { exportVideoWithAudio } from './utils/videoAudio';
import { readStoredUser, persistUser, clearUser, sendMagicLink, verifyMagicToken, type AuthUser, type AuthStatus } from './lib/auth';
import ImpersonationBar from './components/ImpersonationBar';
import DeployBadge from './components/DeployBadge';
import ScriptTeleprompter, { type RecorderState, type RecordMode } from './components/ScriptTeleprompter';

const PORTFOLIO_API = 'https://audio-portfolio-worker.torarnehave.workers.dev';
const UPLOAD_API = 'https://norwegian-transcription-worker.torarnehave.workers.dev';

/**
 * Uploads a recording to R2 via chunked multipart (8MB parts) instead of one big POST — a
 * single-shot upload of a real recording hits Cloudflare's per-request body size limit and
 * fails with a bare CORS/"Failed to fetch" error (a 413 edge response carries no CORS headers,
 * so the browser reports both). Mirrors vegvisr-realtime's founder upload flow.
 */
async function uploadAudioToR2Chunked(
  blob: Blob,
  fileName: string,
  contentType: string,
  userEmail: string,
  onProgress?: (percent: number) => void
): Promise<{ r2Key: string; audioUrl: string | null }> {
  const initRes = await fetch(`${UPLOAD_API}/upload/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename: fileName, contentType, size: blob.size, userEmail }),
  });
  const initData = await initRes.json();
  if (!initRes.ok || !initData.success) throw new Error(initData.error || `Upload init failed with status ${initRes.status}`);
  const { uploadId, key } = initData as { uploadId: string; key: string };

  const chunkSize = 8 * 1024 * 1024;
  const parts: Array<{ partNumber: number; etag: string }> = [];
  const totalParts = Math.max(1, Math.ceil(blob.size / chunkSize));

  try {
    onProgress?.(0);
    for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
      const start = (partNumber - 1) * chunkSize;
      const chunk = blob.slice(start, Math.min(blob.size, start + chunkSize));
      const params = new URLSearchParams({ key, uploadId, partNumber: String(partNumber), userEmail });
      const partRes = await fetch(`${UPLOAD_API}/upload/part?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chunk,
      });
      const partData = await partRes.json();
      if (!partRes.ok || !partData.success || !partData.part?.etag) {
        throw new Error(partData.error || `Upload part ${partNumber} failed with status ${partRes.status}`);
      }
      parts.push({ partNumber: Number(partData.part.partNumber), etag: String(partData.part.etag) });
      onProgress?.(Math.round((partNumber / totalParts) * 100));
    }

    const completeRes = await fetch(`${UPLOAD_API}/upload/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, uploadId, parts, name: fileName, size: blob.size, contentType, userEmail }),
    });
    const completeData = await completeRes.json();
    if (!completeRes.ok || !completeData.success) {
      throw new Error(completeData.error || `Upload complete failed with status ${completeRes.status}`);
    }
    return { r2Key: completeData.r2Key, audioUrl: completeData.audioUrl || null };
  } catch (err) {
    await fetch(`${UPLOAD_API}/upload/abort`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, uploadId, userEmail }),
    }).catch(() => { /* best-effort cleanup */ });
    throw err;
  }
}

/** Mix two AudioBuffers together with per-track volume. Returns a new AudioBuffer. */
function mixTwoBuffers(
  audioCtx: AudioContext,
  buf1: AudioBuffer,
  buf2: AudioBuffer,
  vol1: number,
  vol2: number
): AudioBuffer {
  const sampleRate = buf1.sampleRate;
  const channels = Math.max(buf1.numberOfChannels, buf2.numberOfChannels);

  // Resample buf2 if needed
  let buf2Length = buf2.length;
  if (buf2.sampleRate !== sampleRate) {
    buf2Length = Math.round(buf2.length * sampleRate / buf2.sampleRate);
  }

  const outLength = Math.max(buf1.length, buf2Length);
  const mixed = audioCtx.createBuffer(channels, outLength, sampleRate);

  for (let ch = 0; ch < channels; ch++) {
    const out = mixed.getChannelData(ch);
    const ch1 = ch < buf1.numberOfChannels ? buf1.getChannelData(ch) : buf1.getChannelData(0);
    const ch2 = ch < buf2.numberOfChannels ? buf2.getChannelData(ch) : buf2.getChannelData(0);
    const ratio = buf2.sampleRate !== sampleRate ? buf2.sampleRate / sampleRate : 1;

    for (let i = 0; i < outLength; i++) {
      let s1 = i < buf1.length ? ch1[i] * vol1 : 0;
      let s2 = 0;
      if (ratio === 1 && i < buf2.length) {
        s2 = ch2[i] * vol2;
      } else if (ratio !== 1) {
        const srcIdx = i * ratio;
        const idx = Math.floor(srcIdx);
        if (idx < buf2.length) {
          const frac = srcIdx - idx;
          const a = ch2[idx];
          const b = idx + 1 < buf2.length ? ch2[idx + 1] : a;
          s2 = (a + frac * (b - a)) * vol2;
        }
      }
      out[i] = Math.max(-1, Math.min(1, s1 + s2));
    }
  }

  return mixed;
}

interface PortfolioRecording {
  id: string;
  recordingId?: string;
  displayName: string;
  duration: number;
  category: string;
  createdAt: string;
  audioUrl?: string;
  r2Url?: string;
  r2Key?: string;
  tags?: string[];
  transcriptionExcerpt?: string;
  transcriptionText?: string;
  /** Set by the worker's fields=light listing, which omits transcriptionText itself. */
  hasTranscript?: boolean;
  publicationState?: string;
  /** Owner of the recording — a Superadmin listing can include other users' recordings. */
  userEmail?: string;
}

/**
 * Resolves the URL that actually serves a portfolio recording's bytes.
 *
 * R2 keys are stored ALREADY percent-encoded: a file uploaded as "Method Creation.m4a" lands
 * under the key "…-Method%20Creation.m4a", where %20 is three literal characters. The stored
 * r2Url embeds that key verbatim, so audio.vegvisr.org decodes the path once and then looks
 * for a key containing a real space — which does not exist, hence 404 and a dead player for
 * every recording whose original filename had a space or a non-ASCII character. Re-encoding
 * each path segment escapes the literal '%' to '%25' (…%2520Creation.m4a), which decodes back
 * to the real key. Keys with nothing encoded pass through untouched.
 *
 * This mirrors recordingAudioUrl() in vegvisr-frontend's AudioPortfolio.vue — which is why
 * that portfolio plays files this one could not.
 */
const recordingAudioUrl = (
  rec: Pick<PortfolioRecording, 'audioUrl' | 'r2Url' | 'r2Key'>
): string | null => {
  if (rec.r2Key) {
    let origin = 'https://audio.vegvisr.org';
    if (rec.r2Url) {
      try { origin = new URL(rec.r2Url).origin; } catch { /* keep the default origin */ }
    }
    const encodedKey = rec.r2Key.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    return `${origin}/${encodedKey}`;
  }
  return rec.audioUrl || rec.r2Url || null;
};

/**
 * audio.vegvisr.org only sends Access-Control-Allow-Origin when the request has an Origin
 * header, and its responses are cacheable for 4 h without `Vary: Origin` on the header-less
 * variant. Any no-CORS load of a file from a vegvisr.org page (a plain <audio>, the download
 * link, the player on www.vegvisr.org) therefore leaves a cache entry that makes a later CORS
 * fetch of the same URL fail. `cache: 'reload'` skips that entry and replaces it with a
 * CORS-valid one.
 */
const AUDIO_FETCH_PARAMS: RequestInit = { cache: 'reload' };
const audioFetchParams = (url: string): RequestInit | undefined =>
  /^https?:/i.test(url) ? AUDIO_FETCH_PARAMS : undefined;

/** fetch() for audio bytes: uses the cache when it can, and goes around it when it is poisoned. */
const fetchAudio = async (url: string): Promise<Response> => {
  try {
    return await fetch(url);
  } catch (err) {
    const params = audioFetchParams(url);
    if (!params) throw err;
    return fetch(url, params);
  }
};

/* ── Portfolio Tab: full-width table with CRUD ── */
/**
 * Formats seconds as m:ss, or h:mm:ss once the audio passes an hour (87:40 → 1:27:40).
 * `decimals` keeps fractional seconds for the region inputs and save dialog.
 */
const formatClock = (sec: number, decimals = 0): string => {
  // Round once up front so 59.996s becomes 1:00.00, never 0:60.00.
  const factor = 10 ** decimals;
  const total = decimals > 0 ? Math.round(Math.max(0, sec || 0) * factor) / factor : Math.floor(Math.max(0, sec || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const rawS = total % 60;
  const sStr = decimals > 0
    ? rawS.toFixed(decimals).padStart(3 + decimals, '0')
    : Math.floor(rawS).toString().padStart(2, '0');
  return h > 0 ? `${h}:${m.toString().padStart(2, '0')}:${sStr}` : `${m}:${sStr}`;
};

type SortKey = 'name' | 'date' | 'duration';
type SummaryStage = 'transcribing' | 'summarizing' | null;

const PortfolioBrowser = ({ email, token, isSuperadmin, onSelect }: {
  email: string;
  /** audio-portfolio-worker's /update-publication-state is Superadmin-only; others get no publish controls. */
  isSuperadmin: boolean;
  // emailVerificationToken — audio-portfolio-worker requires it as X-API-Token on every
  // per-user route (list/get/update/delete/generate-summary) since 2026-11-14.
  token: string;
  onSelect: (rec: PortfolioRecording) => void;
}) => {
  const [recordings, setRecordings] = useState<PortfolioRecording[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('date');
  const [sortDesc, setSortDesc] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [summarizingId, setSummarizingId] = useState<string | null>(null);
  const [summaryStage, setSummaryStage] = useState<SummaryStage>(null);
  const [summaryError, setSummaryError] = useState<Record<string, string>>({});
  const [editingRecording, setEditingRecording] = useState<PortfolioRecording | null>(null);
  const [editName, setEditName] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [editTags, setEditTags] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [deletingRecording, setDeletingRecording] = useState<PortfolioRecording | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [viewingTranscript, setViewingTranscript] = useState<PortfolioRecording | null>(null);
  const [transcriptCopied, setTranscriptCopied] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [publishBusy, setPublishBusy] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  // Recordings saved before the upload path measured duration carry duration: 0, so the table
  // showed "--:--" for nearly every row. The file itself always knows: point an <audio> at it
  // with preload="metadata" and the browser reads just the container header. Measured values
  // are written back to KV so each recording is probed at most once, ever.
  const probedRef = useRef<Set<string>>(new Set());
  const probeCancelledRef = useRef(false);
  useEffect(() => () => { probeCancelledRef.current = true; }, []);

  const measureDuration = (url: string) =>
    new Promise<number>((resolve) => {
      const el = new Audio();
      let settled = false;
      const finish = (value: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeAttribute('src');
        el.load();
        resolve(value);
      };
      // A single unreachable or slow file must not stall the queue behind it.
      const timer = setTimeout(() => finish(0), 30000);
      // Without crossOrigin the request carries no Origin header, audio.vegvisr.org then omits
      // Access-Control-Allow-Origin, and Chrome caches THAT response (max-age 4 h, no Vary).
      // The editor's later CORS fetch of the same URL is answered from that cache entry and
      // blocked — "Failed to load audio" for every recording this probe had touched.
      el.crossOrigin = 'anonymous';
      el.preload = 'metadata';
      el.onloadedmetadata = () => finish(Number.isFinite(el.duration) ? el.duration : 0);
      el.onerror = () => finish(0);
      el.src = url;
    });

  const backfillDurations = useCallback(async (list: PortfolioRecording[]) => {
    const queue = list.filter((r) => {
      const key = r.recordingId || r.id;
      if (r.duration || probedRef.current.has(key)) return false;
      probedRef.current.add(key);
      return true;
    });
    if (queue.length === 0) return;

    const worker = async () => {
      for (;;) {
        const rec = queue.shift();
        if (!rec || probeCancelledRef.current) return;
        const url = recordingAudioUrl(rec);
        if (!url) continue;
        // The probe reads cross-origin (see measureDuration), and a <audio> cannot be told to
        // skip the HTTP cache. A file an earlier no-CORS load already cached without CORS
        // headers would be refused from cache for up to 4 h, logging one console error per
        // recording. The query string gives the probe its own cache key; the host ignores it.
        const probeUrl = /^https?:/i.test(url) ? `${url}${url.includes('?') ? '&' : '?'}probe=1` : url;
        const seconds = await measureDuration(probeUrl);
        if (probeCancelledRef.current || !seconds) continue;
        const recordingId = rec.recordingId || rec.id;
        setRecordings((prev) => prev.map((r) =>
          (r.recordingId || r.id) === recordingId ? { ...r, duration: seconds } : r
        ));
        // Best-effort persistence — the displayed value is already correct either way.
        fetch(
          `${PORTFOLIO_API}/update-recording?userEmail=${encodeURIComponent(email)}&recordingId=${encodeURIComponent(recordingId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
            body: JSON.stringify({ duration: Math.floor(seconds) }),
          }
        ).catch(() => { /* leave the DB stale; the next visit re-measures */ });
      }
    };

    // Four at a time: enough to clear a long list quickly without saturating the connection
    // pool that the rest of the app (waveform loads, edits) shares.
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  }, [email]);

  // A refresh while the tail of a previous load is still streaming must not interleave rows.
  const fetchRunRef = useRef(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [totalCount, setTotalCount] = useState(0);

  const fetchRecordings = useCallback(async () => {
    const run = ++fetchRunRef.current;
    try {
      setLoading(true);
      setError(null);
      // Role is resolved server-side from vegvisr_org.config by userEmail — the worker
      // no longer trusts a client-supplied role (see audio-portfolio-worker/index.js fix:
      // hardcoding Superadmin here used to leak every user's recordings to every caller).
      //
      // order=newest is the worker's paged newest-first listing for one owner; without it the
      // worker returns the OLDEST `limit` records after reading every KV value in sequence,
      // which froze this list at 3 Aug 2026 and took several seconds. fields=light drops the
      // transcript blobs (~4 MB for 263 recordings); the transcript viewer fetches its one
      // record from /get-recording instead.
      //
      // The newest FIRST_PAGE rows are what is wanted nearly every visit, so they render on
      // their own (~0.5 s) and the remainder streams in behind them — search, the category
      // list and the filters then cover the whole portfolio without holding up first paint.
      const FIRST_PAGE = 5;
      const REST_PAGE = 500;
      const loadPage = async (offset: number, limit: number) => {
        const params = new URLSearchParams({
          userEmail: email, order: 'newest', fields: 'light',
          offset: String(offset), limit: String(limit),
        });
        const res = await fetch(`${PORTFOLIO_API}/list-recordings?${params.toString()}`, {
          headers: { 'X-API-Token': token },
        });
        if (!res.ok) throw new Error('Failed to fetch recordings');
        return await res.json() as {
          recordings?: PortfolioRecording[]; total?: number; nextOffset?: number; hasMore?: boolean;
        };
      };

      const first = await loadPage(0, FIRST_PAGE);
      if (run !== fetchRunRef.current) return;
      const firstList = first.recordings || [];
      setRecordings(firstList);
      setTotalCount(first.total ?? firstList.length);
      setLoading(false);
      void backfillDurations(firstList); // runs in the background; the list renders immediately

      let offset = first.nextOffset ?? firstList.length;
      let hasMore = Boolean(first.hasMore);
      setLoadingMore(hasMore);
      while (hasMore) {
        const page = await loadPage(offset, REST_PAGE);
        if (run !== fetchRunRef.current) return;
        const more = page.recordings || [];
        setRecordings((prev) => {
          const seen = new Set(prev.map((r) => r.recordingId || r.id));
          return [...prev, ...more.filter((r) => !seen.has(r.recordingId || r.id))];
        });
        void backfillDurations(more);
        hasMore = Boolean(page.hasMore) && more.length > 0;
        offset = page.nextOffset ?? offset + more.length;
      }
    } catch (err) {
      if (run !== fetchRunRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load portfolio');
    } finally {
      if (run === fetchRunRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [email, backfillDurations]);

  useEffect(() => { fetchRecordings(); }, [fetchRecordings]);

  // The list carries no transcript text, so the viewer opens at once on the row and fills in
  // from /get-recording; the text is kept on the row so reopening it costs nothing.
  const openTranscript = async (rec: PortfolioRecording) => {
    if (!(rec.hasTranscript || rec.transcriptionText)) return;
    setTranscriptCopied(false);
    setViewingTranscript(rec);
    if (rec.transcriptionText) return;
    const recordingId = rec.recordingId || rec.id;
    try {
      const res = await fetch(
        `${PORTFOLIO_API}/get-recording?userEmail=${encodeURIComponent(email)}&recordingId=${encodeURIComponent(recordingId)}`,
        { headers: { 'X-API-Token': token } }
      );
      if (!res.ok) throw new Error('Failed to load transcript');
      const data = await res.json();
      const text: string = data.recording?.transcriptionText || '';
      setRecordings((prev) => prev.map((r) =>
        (r.recordingId || r.id) === recordingId ? { ...r, transcriptionText: text } : r
      ));
      setViewingTranscript((cur) =>
        cur && (cur.recordingId || cur.id) === recordingId ? { ...cur, transcriptionText: text } : cur
      );
    } catch {
      setViewingTranscript((cur) =>
        cur && (cur.recordingId || cur.id) === recordingId
          ? { ...cur, transcriptionText: 'Could not load the transcript. Close and try again.' }
          : cur
      );
    }
  };

  // Transcribes (Whisper, cached on repeat calls) and generates a summary/keywords/category
  // via Claude Haiku, then patches the recording in place so the list reflects it immediately.
  // The backend does this as one blocking call with no incremental progress, so the UI cycles
  // through honest stage labels ("Transcribing…" → "Generating summary…") instead of a bare
  // spinner or a fabricated percentage.
  const generateSummary = async (rec: PortfolioRecording, e: React.MouseEvent) => {
    e.stopPropagation();
    const recordingId = rec.recordingId || rec.id;
    setSummarizingId(recordingId);
    setSummaryStage(rec.transcriptionExcerpt ? 'summarizing' : 'transcribing');
    setSummaryError((prev) => { const n = { ...prev }; delete n[recordingId]; return n; });
    const stageTimer = rec.transcriptionExcerpt ? null : setTimeout(() => setSummaryStage('summarizing'), 4000);
    try {
      const res = await fetch(`${PORTFOLIO_API}/generate-summary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
        body: JSON.stringify({ userEmail: email, recordingId }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `Failed with status ${res.status}`);
      setRecordings((prev) => prev.map((r) =>
        (r.recordingId || r.id) === recordingId
          ? { ...r, category: data.category, tags: data.keywords, transcriptionExcerpt: data.summary, hasTranscript: true }
          : r
      ));
    } catch (err) {
      setSummaryError((prev) => ({ ...prev, [recordingId]: err instanceof Error ? err.message : 'Failed to generate summary' }));
    } finally {
      if (stageTimer) clearTimeout(stageTimer);
      setSummarizingId(null);
      setSummaryStage(null);
    }
  };

  const openEdit = (rec: PortfolioRecording, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingRecording(rec);
    setEditName(rec.displayName || '');
    setEditCategory(rec.category || '');
    setEditTags((rec.tags || []).join(', '));
  };

  const saveEdit = async () => {
    if (!editingRecording) return;
    const recordingId = editingRecording.recordingId || editingRecording.id;
    setSavingEdit(true);
    try {
      const tags = editTags.split(',').map((t) => t.trim()).filter(Boolean);
      const res = await fetch(
        `${PORTFOLIO_API}/update-recording?userEmail=${encodeURIComponent(email)}&recordingId=${encodeURIComponent(recordingId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
          body: JSON.stringify({ displayName: editName.trim(), category: editCategory.trim(), tags }),
        }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `Failed with status ${res.status}`);
      setRecordings((prev) => prev.map((r) =>
        (r.recordingId || r.id) === recordingId
          ? { ...r, displayName: editName.trim(), category: editCategory.trim(), tags }
          : r
      ));
      setEditingRecording(null);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Failed to save changes');
    } finally {
      setSavingEdit(false);
    }
  };

  const confirmDelete = async () => {
    if (!deletingRecording) return;
    const recordingId = deletingRecording.recordingId || deletingRecording.id;
    setDeleteBusy(true);
    const previous = recordings;
    setRecordings((prev) => prev.filter((r) => (r.recordingId || r.id) !== recordingId));
    try {
      const res = await fetch(
        `${PORTFOLIO_API}/delete-recording?userEmail=${encodeURIComponent(email)}&recordingId=${encodeURIComponent(recordingId)}`,
        { method: 'DELETE', headers: { 'X-API-Token': token } }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || `Failed with status ${res.status}`);
      setDeletingRecording(null);
    } catch (err) {
      setRecordings(previous); // rollback optimistic removal
      alert(err instanceof Error ? err.message : 'Failed to delete recording');
    } finally {
      setDeleteBusy(false);
    }
  };

  const toggleSelected = (recordingId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(recordingId)) next.delete(recordingId); else next.add(recordingId);
      return next;
    });
  };

  /** Sets draft/published on each recording, one request per recording; reports any that failed. */
  const setPublicationState = async (ids: string[], state: 'draft' | 'published') => {
    if (ids.length === 0) return;
    setPublishBusy(true);
    setPublishError(null);
    const failures: string[] = [];
    let index = 0;
    const worker = async () => {
      while (index < ids.length) {
        const recordingId = ids[index++];
        const rec = recordings.find((r) => (r.recordingId || r.id) === recordingId);
        try {
          const res = await fetch(`${PORTFOLIO_API}/update-publication-state`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Token': token },
            body: JSON.stringify({ userEmail: rec?.userEmail || email, recordingId, publicationState: state }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) throw new Error(data.error || `status ${res.status}`);
          setRecordings((prev) => prev.map((r) =>
            (r.recordingId || r.id) === recordingId ? { ...r, publicationState: state } : r
          ));
          setSelectedIds((prev) => { const next = new Set(prev); next.delete(recordingId); return next; });
        } catch (err) {
          failures.push(`${rec?.displayName || recordingId}: ${err instanceof Error ? err.message : 'failed'}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    if (failures.length) {
      setPublishError(`Could not change ${failures.length} of ${ids.length}: ${failures.join('; ')}`);
    }
    setPublishBusy(false);
  };

  const categories = Array.from(new Set(recordings.map((r) => r.category).filter(Boolean))).sort();

  const filtered = recordings
    .filter((r) =>
      (r.displayName?.toLowerCase().includes(searchTerm.toLowerCase()) ||
        r.category?.toLowerCase().includes(searchTerm.toLowerCase())) &&
      (!categoryFilter || r.category === categoryFilter) &&
      (!statusFilter || r.publicationState === statusFilter)
    )
    .sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'name') cmp = (a.displayName || '').localeCompare(b.displayName || '');
      else if (sortKey === 'duration') cmp = (a.duration || 0) - (b.duration || 0);
      else cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      return sortDesc ? -cmp : cmp;
    });

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDesc((d) => !d);
    else { setSortKey(key); setSortDesc(true); }
  };

  const formatDuration = (sec: number) => {
    if (!sec) return '--:--';
    return formatClock(sec);
  };

  const SortHeader = ({ label, sortKeyName }: { label: string; sortKeyName: SortKey }) => (
    <button
      onClick={() => toggleSort(sortKeyName)}
      className="flex items-center gap-1 text-[11px] font-bold uppercase tracking-wider text-zinc-400 hover:text-zinc-600"
    >
      {label}
      {sortKey === sortKeyName && <span className="text-indigo-500">{sortDesc ? '↓' : '↑'}</span>}
    </button>
  );

  return (
    <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }}>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" size={15} />
          <input
            type="text"
            placeholder="Search recordings..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-9 pr-4 py-2 bg-white border border-zinc-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
          />
        </div>
        <select
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="px-2.5 py-2 bg-white border border-zinc-200 rounded-lg text-sm text-zinc-600"
        >
          <option value="">All categories</option>
          {categories.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-2.5 py-2 bg-white border border-zinc-200 rounded-lg text-sm text-zinc-600"
        >
          <option value="">All statuses</option>
          <option value="draft">Draft</option>
          <option value="published">Published</option>
        </select>
      </div>

      {isSuperadmin && (selectedIds.size > 0 || publishError) && (
        <div className="flex flex-wrap items-center gap-2 mb-3 px-4 py-2.5 bg-indigo-50 border border-indigo-100 rounded-xl text-sm">
          {selectedIds.size > 0 && (
            <>
              <span className="font-medium text-indigo-700">{selectedIds.size} selected</span>
              <button
                type="button"
                disabled={publishBusy}
                onClick={() => setPublicationState([...selectedIds], 'published')}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 text-xs font-medium disabled:opacity-50"
              >
                {publishBusy ? <Loader2 size={13} className="animate-spin" /> : <Globe size={13} />}
                Publish
              </button>
              <button
                type="button"
                disabled={publishBusy}
                onClick={() => setPublicationState([...selectedIds], 'draft')}
                className="px-3 py-1.5 bg-white border border-zinc-200 text-zinc-600 rounded-lg hover:bg-zinc-50 text-xs font-medium disabled:opacity-50"
              >
                Set to draft
              </button>
              <button
                type="button"
                disabled={publishBusy}
                onClick={() => setSelectedIds(new Set())}
                className="px-2 py-1.5 text-zinc-500 hover:text-zinc-700 text-xs"
              >
                Clear selection
              </button>
            </>
          )}
          {publishError && (
            <p className="w-full text-xs text-red-600">
              {publishError}
              <button type="button" onClick={() => setPublishError(null)} className="ml-2 underline">Dismiss</button>
            </p>
          )}
        </div>
      )}

      <div className="bg-white border border-zinc-200 rounded-2xl shadow-sm overflow-hidden">
        {loading && (
          <div className="flex items-center justify-center py-14">
            <Loader2 size={20} className="animate-spin text-indigo-500" />
            <span className="ml-2 text-sm text-zinc-500">Loading recordings...</span>
          </div>
        )}

        {error && !loading && (
          <div className="text-center py-10 text-red-500 text-sm">{error}</div>
        )}

        {!loading && !error && filtered.length === 0 && (
          <div className="text-center py-14 text-zinc-400 text-sm">
            <FolderOpen size={28} className="mx-auto mb-2 text-zinc-300" />
            {recordings.length === 0 ? 'No recordings in your portfolio yet — upload your first file.' : loadingMore ? 'No match yet — still loading older recordings…' : 'No recordings match your filters.'}
          </div>
        )}

        {!loading && !error && filtered.length > 0 && (
          <>
            <div className="hidden sm:grid grid-cols-[1fr_140px_90px_110px_150px] gap-3 px-4 py-2.5 bg-zinc-50 border-b border-zinc-200">
              <div className="flex items-center gap-3">
                {isSuperadmin && (
                  <input
                    type="checkbox"
                    aria-label="Select all shown recordings"
                    className="w-4 h-4 accent-indigo-600 cursor-pointer"
                    checked={filtered.length > 0 && filtered.every((r) => selectedIds.has(r.recordingId || r.id))}
                    onChange={(e) => setSelectedIds(e.target.checked ? new Set(filtered.map((r) => r.recordingId || r.id)) : new Set())}
                  />
                )}
                <SortHeader label="Title" sortKeyName="name" />
              </div>
              <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400">Category</span>
              <SortHeader label="Duration" sortKeyName="duration" />
              <SortHeader label="Date" sortKeyName="date" />
              <span className="text-[11px] font-bold uppercase tracking-wider text-zinc-400 text-right">Actions</span>
            </div>
            <div className="divide-y divide-zinc-100">
              {filtered.map((rec) => {
                const recordingId = rec.recordingId || rec.id;
                const isSummarizing = summarizingId === recordingId;
                return (
                  <div key={recordingId} className="hover:bg-zinc-50 transition-colors">
                    <div className="grid grid-cols-[1fr_auto] sm:grid-cols-[1fr_140px_90px_110px_150px] gap-3 items-start px-4 py-3">
                      <div className="flex items-start gap-3 min-w-0">
                        {isSuperadmin && (
                          <input
                            type="checkbox"
                            aria-label={`Select ${rec.displayName || recordingId}`}
                            className="w-4 h-4 mt-2 accent-indigo-600 cursor-pointer flex-shrink-0"
                            checked={selectedIds.has(recordingId)}
                            onChange={() => toggleSelected(recordingId)}
                          />
                        )}
                        <div className="w-8 h-8 bg-indigo-100 rounded-lg flex items-center justify-center text-indigo-500 flex-shrink-0 mt-0.5">
                          <Music size={14} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-start gap-2">
                            <button
                              onClick={() => onSelect(rec)}
                              className="text-sm font-medium text-zinc-800 hover:text-indigo-600 hover:underline text-left break-words min-w-0"
                              title="Load in editor"
                            >
                              {rec.displayName || rec.id}
                            </button>
                            {isSuperadmin ? (
                              <button
                                type="button"
                                disabled={publishBusy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void setPublicationState([recordingId], rec.publicationState === 'published' ? 'draft' : 'published');
                                }}
                                title={rec.publicationState === 'published' ? 'Published: click to set back to draft' : 'Draft: click to publish'}
                                className={`text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 mt-0.5 rounded-full flex-shrink-0 transition-colors disabled:opacity-50 ${
                                  rec.publicationState === 'published'
                                    ? 'bg-emerald-50 text-emerald-600 hover:bg-emerald-100'
                                    : 'bg-zinc-100 text-zinc-500 hover:bg-indigo-100 hover:text-indigo-600'
                                }`}
                              >
                                {rec.publicationState || 'draft'}
                              </button>
                            ) : (
                              <span className={`text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 mt-0.5 rounded-full flex-shrink-0 ${
                                rec.publicationState === 'published' ? 'bg-emerald-50 text-emerald-600' : 'bg-zinc-100 text-zinc-500'
                              }`}>
                                {rec.publicationState || 'draft'}
                              </span>
                            )}
                          </div>
                          {isSummarizing ? (
                            <p className="text-xs text-purple-600 flex items-center gap-1.5 mt-0.5">
                              <span className="w-1.5 h-1.5 rounded-full bg-purple-500 animate-pulse" />
                              {summaryStage === 'transcribing'
                                ? 'Transcribing audio (long recordings can take a minute or two)…'
                                : 'Generating summary…'}
                            </p>
                          ) : rec.transcriptionExcerpt ? (
                            <p className="text-xs text-zinc-500 italic mt-1 leading-relaxed whitespace-pre-line">
                              {rec.transcriptionExcerpt}
                              {rec.tags && rec.tags.length > 0 && (
                                <span className="ml-1 not-italic text-zinc-400">— {rec.tags.join(', ')}</span>
                              )}
                            </p>
                          ) : null}
                          {summaryError[recordingId] && (
                            <p className="text-xs text-red-500 mt-0.5">{summaryError[recordingId]}</p>
                          )}
                          <p className="sm:hidden text-xs text-zinc-400 mt-0.5">
                            {rec.category || 'Uncategorized'} &middot; {formatDuration(rec.duration)} &middot; {new Date(rec.createdAt).toLocaleDateString()}
                          </p>
                        </div>
                      </div>
                      <div className="hidden sm:block pt-0.5">
                        <span className="inline-block text-xs font-medium px-2 py-1 rounded-md bg-zinc-100 text-zinc-500">
                          {rec.category || 'Uncategorized'}
                        </span>
                      </div>
                      <div className="hidden sm:block pt-1.5 text-xs text-zinc-500 tabular-nums">{formatDuration(rec.duration)}</div>
                      <div className="hidden sm:block pt-1.5 text-xs text-zinc-500 tabular-nums">{new Date(rec.createdAt).toLocaleDateString()}</div>
                      <div className="flex items-center justify-end gap-0.5 -mt-1">
                        <button
                          onClick={(e) => generateSummary(rec, e)}
                          disabled={isSummarizing}
                          title="Generate summary, keywords & category (Whisper + AI)"
                          className="p-1.5 text-zinc-400 hover:text-purple-600 hover:bg-purple-50 rounded-lg transition-colors disabled:opacity-40"
                        >
                          {isSummarizing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); void openTranscript(rec); }}
                          disabled={!(rec.hasTranscript || rec.transcriptionText)}
                          title={(rec.hasTranscript || rec.transcriptionText) ? 'View full transcript' : 'No transcript yet — generate a summary first'}
                          className="p-1.5 text-zinc-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-zinc-400"
                        >
                          <FileText size={14} />
                        </button>
                        <button
                          onClick={(e) => openEdit(rec, e)}
                          title="Edit name, category & tags"
                          className="p-1.5 text-zinc-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                        >
                          <Pencil size={14} />
                        </button>
                        {recordingAudioUrl(rec) && (
                          <a
                            href={recordingAudioUrl(rec)!}
                            download
                            onClick={(e) => e.stopPropagation()}
                            title="Download"
                            className="p-1.5 text-zinc-400 hover:text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors"
                          >
                            <Download size={14} />
                          </a>
                        )}
                        <button
                          onClick={(e) => { e.stopPropagation(); setDeletingRecording(rec); }}
                          title="Delete"
                          className="p-1.5 text-zinc-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {loadingMore && !loading && !error && (
          <div className="flex items-center justify-center py-3 border-t border-zinc-100 text-xs text-zinc-400">
            <Loader2 size={12} className="animate-spin mr-2" />
            Loading older recordings… {recordings.length} of {totalCount}
          </div>
        )}
      </div>

      {/* Edit modal */}
      <AnimatePresence>
        {editingRecording && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
            onClick={() => setEditingRecording(null)}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-md"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 className="text-lg font-bold mb-1">Edit Recording</h3>
              <p className="text-xs text-zinc-400 mb-4">Updates name, category, and tags for this recording.</p>
              <div className="space-y-3 mb-5">
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">Name</label>
                  <input
                    type="text" value={editName} onChange={(e) => setEditName(e.target.value)}
                    className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">Category</label>
                  <input
                    type="text" value={editCategory} onChange={(e) => setEditCategory(e.target.value)}
                    className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">Tags (comma-separated)</label>
                  <input
                    type="text" value={editTags} onChange={(e) => setEditTags(e.target.value)}
                    className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                  />
                </div>
              </div>
              <div className="flex items-center gap-3 justify-end">
                <button type="button" onClick={() => setEditingRecording(null)} className="px-4 py-2 text-zinc-500 hover:text-zinc-700 text-sm font-medium">Cancel</button>
                <button
                  type="button" onClick={saveEdit} disabled={savingEdit}
                  className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors text-sm font-medium disabled:opacity-50"
                >
                  {savingEdit ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                  {savingEdit ? 'Saving...' : 'Save changes'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Delete confirm modal */}
      <AnimatePresence>
        {deletingRecording && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
            onClick={() => setDeletingRecording(null)}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-sm"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 className="text-lg font-bold mb-2">Delete recording?</h3>
              <p className="text-sm text-zinc-500 mb-5">
                Delete <span className="font-semibold text-zinc-700">"{deletingRecording.displayName || deletingRecording.id}"</span>?
                This removes it from your portfolio and cannot be undone.
              </p>
              <div className="flex items-center gap-3 justify-end">
                <button type="button" onClick={() => setDeletingRecording(null)} className="px-4 py-2 text-zinc-500 hover:text-zinc-700 text-sm font-medium">Cancel</button>
                <button
                  type="button" onClick={confirmDelete} disabled={deleteBusy}
                  className="flex items-center gap-2 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-colors text-sm font-medium disabled:opacity-50"
                >
                  {deleteBusy ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}
                  {deleteBusy ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Transcript viewer modal */}
      <AnimatePresence>
        {viewingTranscript && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
            onClick={() => setViewingTranscript(null)}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[80vh] flex flex-col"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-100 flex-shrink-0">
                <div className="min-w-0">
                  <h3 className="text-lg font-bold truncate">{viewingTranscript.displayName || 'Transcript'}</h3>
                  <p className="text-xs text-zinc-400">Full transcript — generated via Whisper</p>
                </div>
                <button onClick={() => setViewingTranscript(null)} className="text-zinc-400 hover:text-zinc-600 flex-shrink-0 ml-4">
                  <X size={20} />
                </button>
              </div>
              <div className="px-6 py-4 overflow-y-auto flex-1">
                {viewingTranscript.transcriptionText ? (
                  <p className="text-sm text-zinc-700 whitespace-pre-wrap leading-relaxed">{viewingTranscript.transcriptionText}</p>
                ) : (
                  <div className="flex items-center text-sm text-zinc-400">
                    <Loader2 size={14} className="animate-spin mr-2" /> Loading transcript…
                  </div>
                )}
              </div>
              <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-zinc-100 flex-shrink-0">
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(viewingTranscript.transcriptionText || '');
                    setTranscriptCopied(true);
                    setTimeout(() => setTranscriptCopied(false), 2000);
                  }}
                  className="flex items-center gap-2 px-4 py-2 bg-zinc-100 text-zinc-700 rounded-lg hover:bg-zinc-200 transition-colors text-sm font-medium"
                >
                  <Copy size={16} />
                  {transcriptCopied ? 'Copied!' : 'Copy transcript'}
                </button>
                <button type="button" onClick={() => setViewingTranscript(null)} className="px-4 py-2 text-zinc-500 hover:text-zinc-700 text-sm font-medium">
                  Close
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
};

/* ── Voice Recorder ── */
interface VoiceRecorderHandle {
  start: (mode?: RecordMode) => Promise<boolean>;
  pause: () => void;
  resume: () => void;
  stop: () => void;
}

const VoiceRecorder = forwardRef<VoiceRecorderHandle, {
  onRecordingComplete: (blob: Blob) => void;
  hasAudio: boolean;
  onAppendRecording: (blob: Blob) => void;
  onOverlayRecording: (blob: Blob) => void;
  onStateChange?: (state: RecorderState) => void;
  onTimeChange?: (seconds: number) => void;
}>(({ onRecordingComplete, hasAudio, onAppendRecording, onOverlayRecording, onStateChange, onTimeChange }, ref) => {
  const [recorderState, setRecorderState] = useState<RecorderState>('idle');
  const [recordingTime, setRecordingTime] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const [recordMode, setRecordMode] = useState<RecordMode>('replace');
  const recordModeRef = useRef<RecordMode>('replace');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  useEffect(() => {
    onStateChange?.(recorderState);
  }, [recorderState, onStateChange]);

  useEffect(() => {
    onTimeChange?.(recordingTime);
  }, [recordingTime, onTimeChange]);

  const formatRecTime = (sec: number) => formatClock(sec);

  const startTimer = () => {
    stopTimer();
    timerRef.current = setInterval(() => {
      setRecordingTime((prev) => prev + 1);
    }, 1000);
  };

  const stopTimer = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  };

  const startRecording = async (mode: RecordMode = 'replace'): Promise<boolean> => {
    try {
      setMicError(null);
      recordModeRef.current = mode;
      setRecordMode(mode);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';

      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      audioChunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.onstop = () => {
        stopTimer();
        const blob = new Blob(audioChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        // Stop all mic tracks
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        const finishedMode = recordModeRef.current;
        recordModeRef.current = 'replace';
        setRecorderState('idle');
        setRecordingTime(0);
        setRecordMode('replace');
        if (finishedMode === 'append') {
          onAppendRecording(blob);
        } else if (finishedMode === 'overlay') {
          onOverlayRecording(blob);
        } else {
          onRecordingComplete(blob);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start(250); // collect data every 250ms for smooth pause/resume
      setRecorderState('recording');
      setRecordingTime(0);
      startTimer();
      return true;
    } catch (err) {
      console.error('Mic access error:', err);
      recordModeRef.current = 'replace';
      setRecordMode('replace');
      setMicError('Microphone access denied. Please allow mic permissions.');
      return false;
    }
  };

  const pauseRecording = () => {
    if (mediaRecorderRef.current?.state === 'recording') {
      mediaRecorderRef.current.pause();
      stopTimer();
      setRecorderState('paused');
    }
  };

  const resumeRecording = () => {
    if (mediaRecorderRef.current?.state === 'paused') {
      mediaRecorderRef.current.resume();
      startTimer();
      setRecorderState('recording');
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  useImperativeHandle(ref, () => ({
    start: (mode: RecordMode = 'replace') => startRecording(mode),
    pause: pauseRecording,
    resume: resumeRecording,
    stop: stopRecording,
  }));

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopTimer();
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  if (recorderState === 'idle') {
    return (
      <div>
        <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-2">Record Voice</label>
        <button
          type="button"
          onClick={() => { void startRecording('replace'); }}
          className="flex items-center justify-center w-full h-11 px-4 bg-zinc-50 border-2 border-dashed border-zinc-200 rounded-lg cursor-pointer hover:border-red-400 hover:bg-red-50/30 transition-all group"
        >
          <div className="flex items-center gap-2 text-zinc-500 group-hover:text-red-600">
            <Mic size={18} />
            <span className="text-sm font-medium">New Recording</span>
          </div>
        </button>
        {hasAudio && (
          <div className="grid grid-cols-2 gap-1.5 mt-2">
            <button
              type="button"
              onClick={() => { void startRecording('overlay'); }}
              className="flex items-center justify-center h-9 px-2.5 bg-emerald-50 border border-emerald-200 rounded-lg cursor-pointer hover:bg-emerald-100 transition-all group"
              title="Record voiceover on Track 2 (Overlay) over Track 1"
            >
              <div className="flex items-center gap-1.5 text-emerald-600 group-hover:text-emerald-700">
                <Layers size={13} />
                <span className="text-xs font-medium truncate">Voiceover (T2)</span>
              </div>
            </button>
            <button
              type="button"
              onClick={() => { void startRecording('append'); }}
              className="flex items-center justify-center h-9 px-2.5 bg-indigo-50 border border-indigo-200 rounded-lg cursor-pointer hover:bg-indigo-100 transition-all group"
              title="Append new recording to the end of Track 1"
            >
              <div className="flex items-center gap-1.5 text-indigo-500 group-hover:text-indigo-700">
                <Mic size={13} />
                <span className="text-xs font-medium truncate">Continue</span>
              </div>
            </button>
          </div>
        )}
        {micError && (
          <div className="mt-2 flex items-center gap-1 text-xs text-red-500">
            <MicOff size={12} /> {micError}
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-2">Recording</label>
      <div className="flex items-center gap-3 h-11 px-4 bg-red-50 border border-red-200 rounded-lg">
        {/* Animated recording dot */}
        <div className={`w-3 h-3 rounded-full ${recorderState === 'recording' ? 'bg-red-500 animate-pulse' : 'bg-amber-400'}`} />
        {/* Timer */}
        <span className="font-mono text-sm font-bold text-red-700 min-w-[48px]">
          {formatRecTime(recordingTime)}
        </span>
        <span className="text-xs text-red-400 uppercase font-semibold">
          {recorderState === 'paused'
            ? 'Paused'
            : recordMode === 'append'
              ? 'Appending'
              : recordMode === 'overlay'
                ? 'Track 2'
                : 'Recording'}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {recorderState === 'recording' ? (
            <button
              type="button"
              onClick={pauseRecording}
              className="w-8 h-8 flex items-center justify-center bg-white text-amber-600 rounded-lg hover:bg-amber-50 transition-colors border border-amber-200"
              title="Pause recording"
            >
              <Pause size={16} />
            </button>
          ) : (
            <button
              type="button"
              onClick={resumeRecording}
              className="w-8 h-8 flex items-center justify-center bg-white text-emerald-600 rounded-lg hover:bg-emerald-50 transition-colors border border-emerald-200"
              title="Resume recording"
            >
              <Play size={16} />
            </button>
          )}
          <button
            type="button"
            onClick={stopRecording}
            className="w-8 h-8 flex items-center justify-center bg-white text-red-600 rounded-lg hover:bg-red-100 transition-colors border border-red-200"
            title="Stop recording"
          >
            <Square size={14} fill="currentColor" />
          </button>
        </div>
      </div>
    </div>
  );
});

interface ClippingControlsProps {
  activeRegion: { start: number; end: number } | null;
  duration: number;
  isExporting: boolean;
  isSaving: boolean;
  isCutting: boolean;
  isPlaying: boolean;
  isLoggedIn: boolean;
  onPlayRegion: () => void;
  onManualChange: (type: 'start' | 'end', value: string) => void;
  onDownload: () => void;
  onSaveToPortfolio: () => void;
  onCutRegion: () => void;
  onClear: () => void;
  onAdd: () => void;
}

const TimeInput = ({ value, onChange, label, max }: { value: number, onChange: (val: string) => void, label: string, max: number }) => {
  const [localValue, setLocalValue] = useState("");
  const [isFocused, setIsFocused] = useState(false);

  const format = (val: number) => formatClock(val, 2);

  useEffect(() => {
    if (!isFocused) {
      setLocalValue(format(value));
    }
  }, [value, isFocused]);

  return (
    <div className="flex flex-col">
      <span className="text-[10px] uppercase font-bold text-indigo-400 leading-none mb-1">{label}</span>
      <input 
        type="text"
        value={localValue}
        onFocus={() => setIsFocused(true)}
        onBlur={() => {
          setIsFocused(false);
          setLocalValue(format(value));
        }}
        onChange={(e) => {
          setLocalValue(e.target.value);
          onChange(e.target.value);
        }}
        className="text-sm font-mono font-bold text-indigo-700 bg-transparent border-none focus:ring-0 w-28 p-0"
        placeholder="0:00.00"
      />
    </div>
  );
};

const ClippingControls = React.memo(({
  activeRegion,
  duration,
  isExporting,
  isSaving,
  isCutting,
  isPlaying,
  isLoggedIn,
  onPlayRegion,
  onManualChange,
  onDownload,
  onSaveToPortfolio,
  onCutRegion,
  onClear,
  onAdd
}: ClippingControlsProps) => {
  if (!activeRegion) {
    return (
      <button 
        onClick={onAdd}
        className="flex items-center gap-2 px-4 py-2 bg-zinc-900 text-white rounded-lg hover:bg-zinc-800 transition-all text-sm font-medium"
      >
        <Scissors size={16} />
        Create Clip Region
      </button>
    );
  }

  return (
    <div className="flex items-center gap-2">
      <div className="bg-indigo-50 border border-indigo-100 px-3 py-2 rounded-lg flex items-center gap-4 mr-2">
        <TimeInput 
          label="Start"
          value={activeRegion.start}
          max={activeRegion.end - 0.01}
          onChange={(val) => onManualChange('start', val)}
        />
        <div className="w-px h-6 bg-indigo-200" />
        <TimeInput 
          label="End"
          value={activeRegion.end}
          max={duration}
          onChange={(val) => onManualChange('end', val)}
        />
      </div>
      <button 
        onClick={onPlayRegion}
        className="w-9 h-9 flex items-center justify-center bg-indigo-100 text-indigo-600 hover:bg-indigo-200 rounded-lg transition-all mr-1"
        title="Play Region"
      >
        {isPlaying ? <Pause size={18} /> : <Play size={18} />}
      </button>
      <button
        onClick={onDownload}
        disabled={isExporting}
        className="flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition-all text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isExporting ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
        {isExporting ? 'Exporting...' : 'Export Clip'}
      </button>
      <button
        onClick={onCutRegion}
        disabled={isCutting}
        className="flex items-center gap-2 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition-all text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
        title="Remove selected region from the audio"
      >
        {isCutting ? <Loader2 size={16} className="animate-spin" /> : <ScissorsLineDashed size={16} />}
        {isCutting ? 'Cutting...' : 'Cut Out'}
      </button>
      {isLoggedIn && (
        <button
          onClick={onSaveToPortfolio}
          disabled={isSaving}
          className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-all text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
          title="Save the selected region to your Vegvisr audio portfolio"
        >
          {isSaving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
          {isSaving ? 'Saving...' : 'Save Region'}
        </button>
      )}
      <button
        onClick={onClear}
        className="w-9 h-9 flex items-center justify-center text-zinc-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-all"
        title="Clear region"
      >
        <Trash2 size={18} />
      </button>
    </div>
  );
});

export default function App() {
  const waveformRef = useRef<HTMLDivElement>(null);
  const wavesurfer = useRef<WaveSurfer | null>(null);
  const regions = useRef<any>(null);
  const currentRegionRef = useRef<any>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [zoom, setZoom] = useState(10);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [waveformSeekVersion, setWaveformSeekVersion] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [inputUrl, setInputUrl] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isCutting, setIsCutting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeRegion, setActiveRegion] = useState<{ start: number; end: number } | null>(null);

  // Auth state
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>('checking');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginMessage, setLoginMessage] = useState('');
  const [loginError, setLoginError] = useState('');
  const loginInputRef = useRef<HTMLInputElement>(null);

  // Top-level tab: Editor (waveform + upload) or Portfolio (own full-width view)
  const [activeTab, setActiveTab] = useState<'editor' | 'portfolio'>('editor');

  // Portfolio state
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [loadedRecordingId, setLoadedRecordingId] = useState<string | null>(null);
  const [loadedRecordingName, setLoadedRecordingName] = useState<string | null>(null);

  // Save dialog state
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [saveStage, setSaveStage] = useState<'decoding' | 'encoding' | 'uploading' | null>(null);
  const [saveFormat, setSaveFormat] = useState<SaveAudioFormat>('mp3-standard');
  const [audioMeta, setAudioMeta] = useState<{ sampleRate: number; channels: number }>({ sampleRate: 48000, channels: 2 });
  const [clipName, setClipName] = useState('');
  const [clipCategory, setClipCategory] = useState('clip');
  const [directUploadFile, setDirectUploadFile] = useState<File | null>(null);
  // What the save dialog saves: the selected region, or the whole clip in the editor.
  const [saveScope, setSaveScope] = useState<'region' | 'full'>('full');
  // The local file behind the editor's current audio, kept so "Save whole clip" can upload
  // the original bytes as-is instead of decoding + re-encoding the entire file to WAV.
  const [sourceFile, setSourceFile] = useState<{ file: File; url: string } | null>(null);

  // Track 2 (overlay) state
  const waveformRef2 = useRef<HTMLDivElement>(null);
  const wavesurfer2 = useRef<WaveSurfer | null>(null);
  const [track2Url, setTrack2Url] = useState<string | null>(null);
  const [track2Volume, setTrack2Volume] = useState(1);
  const [track2Muted, setTrack2Muted] = useState(false);
  const [track2Loading, setTrack2Loading] = useState(false);

  // Voice recorder sync state for the script teleprompter
  const voiceRecorderRef = useRef<VoiceRecorderHandle | null>(null);
  const [recorderState, setRecorderState] = useState<RecorderState>('idle');
  const [recordingTime, setRecordingTime] = useState(0);

  const handleStartSyncedRecording = useCallback(async (mode: RecordMode = 'replace') => {
    return (await voiceRecorderRef.current?.start(mode)) ?? false;
  }, []);

  const handlePauseSyncedRecording = useCallback(() => {
    voiceRecorderRef.current?.pause();
  }, []);

  const handleResumeSyncedRecording = useCallback(() => {
    voiceRecorderRef.current?.resume();
  }, []);

  const handleStopSyncedRecording = useCallback(() => {
    voiceRecorderRef.current?.stop();
  }, []);

  // Bootstrap auth from localStorage + handle magic token in URL
  useEffect(() => {
    const stored = readStoredUser();
    if (stored) {
      setAuthUser(stored);
      setAuthStatus('authed');
    } else {
      setAuthStatus('anonymous');
    }

    // Check for magic token in URL
    const url = new URL(window.location.href);
    const magic = url.searchParams.get('magic');
    if (magic) {
      setAuthStatus('checking');
      verifyMagicToken(magic)
        .then((user) => {
          setAuthUser(user);
          setAuthStatus('authed');
          url.searchParams.delete('magic');
          window.history.replaceState({}, '', url.toString());
        })
        .catch(() => {
          setAuthStatus('anonymous');
        });
    }
  }, []);

  // The magic link opens in a new tab and stores the user in localStorage there; pick that up
  // here so this tab becomes logged in without a reload — the audio loaded in it stays loaded.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== 'user') return;
      const stored = readStoredUser();
      if (stored) {
        setAuthUser(stored);
        setAuthStatus('authed');
        setLoginMessage('');
        setLoginError('');
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  /** Saving needs an account. Logged out: say so and put the cursor in the email field. */
  const requireLogin = (): boolean => {
    if (authStatus === 'authed' && authUser) return true;
    setLoginError('');
    setLoginMessage('Log in to save to your portfolio: enter your email above and click Login. Open the link from the email, then come back to this tab. Your audio stays loaded.');
    loginInputRef.current?.focus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return false;
  };

  const handleSendMagicLink = async () => {
    if (!loginEmail.trim()) return;
    setLoginError('');
    setLoginMessage('');
    setLoginLoading(true);
    try {
      await sendMagicLink(loginEmail);
      setLoginMessage('Magic link sent. Check your email, open the link, then come back to this tab.');
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Failed to send magic link.');
    } finally {
      setLoginLoading(false);
    }
  };

  const handleLogout = () => {
    clearUser();
    setAuthUser(null);
    setAuthStatus('anonymous');
    setActiveTab('editor');
  };

  const handlePortfolioSelect = (rec: PortfolioRecording) => {
    const url = recordingAudioUrl(rec);
    if (url) {
      setAudioUrl(url);
      setLoadedRecordingId(rec.recordingId || rec.id);
      setLoadedRecordingName(rec.displayName || 'Untitled');
      // Switching tabs first mounts the waveform container; initWaveSurfer needs that DOM
      // node to exist (it no-ops silently if waveformRef.current is null), so it must run
      // AFTER React commits the Editor tab's markup, not before — hence the rAF deferral.
      setActiveTab('editor');
      requestAnimationFrame(() => initWaveSurfer(url));
    } else {
      setError('This portfolio recording has no playable audio URL. Try saving it again from Audio Portfolio.');
    }
  };

  const handleRecordingComplete = (blob: Blob) => {
    const url = URL.createObjectURL(blob);
    setAudioUrl(url);
    setSourceFile(null);
    setLoadedRecordingId(null);
    setLoadedRecordingName('Voice Recording');
    initWaveSurfer(url);
  };

  const loadTrack2FromUrl = useCallback((url: string) => {
    if (wavesurfer2.current) {
      wavesurfer2.current.destroy();
      wavesurfer2.current = null;
    }
    setTrack2Url(url);
    setTrack2Volume(1);
    setTrack2Muted(false);
  }, []);

  const handleOverlayRecording = (blob: Blob) => {
    if (!audioUrl) {
      handleRecordingComplete(blob);
      return;
    }
    const url = URL.createObjectURL(blob);
    loadTrack2FromUrl(url);
  };

  const handleAppendRecording = async (newBlob: Blob) => {
    if (!audioUrl) {
      // No existing audio — treat as new recording
      handleRecordingComplete(newBlob);
      return;
    }

    try {
      setIsLoading(true);
      setError(null);

      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();

      // Decode existing audio
      const existingResponse = await fetchAudio(audioUrl);
      const existingArrayBuffer = await existingResponse.arrayBuffer();
      const existingBuffer = await audioCtx.decodeAudioData(existingArrayBuffer);

      // Decode new recording
      const newArrayBuffer = await newBlob.arrayBuffer();
      const newBuffer = await audioCtx.decodeAudioData(newArrayBuffer);

      // Concatenate: use existing sample rate, mono or match channels
      const sampleRate = existingBuffer.sampleRate;
      const channels = Math.max(existingBuffer.numberOfChannels, newBuffer.numberOfChannels);
      const totalLength = existingBuffer.length + Math.round(newBuffer.length * sampleRate / newBuffer.sampleRate);

      const combined = audioCtx.createBuffer(channels, totalLength, sampleRate);

      for (let ch = 0; ch < channels; ch++) {
        const outData = combined.getChannelData(ch);
        // Copy existing
        const existCh = ch < existingBuffer.numberOfChannels ? existingBuffer.getChannelData(ch) : existingBuffer.getChannelData(0);
        outData.set(existCh, 0);

        // Copy new (resample if needed)
        const newCh = ch < newBuffer.numberOfChannels ? newBuffer.getChannelData(ch) : newBuffer.getChannelData(0);
        if (newBuffer.sampleRate === sampleRate) {
          outData.set(newCh, existingBuffer.length);
        } else {
          // Simple linear resample
          const ratio = newBuffer.sampleRate / sampleRate;
          const newLen = totalLength - existingBuffer.length;
          for (let i = 0; i < newLen; i++) {
            const srcIdx = i * ratio;
            const idx = Math.floor(srcIdx);
            const frac = srcIdx - idx;
            const s0 = newCh[idx] || 0;
            const s1 = newCh[idx + 1] || s0;
            outData[existingBuffer.length + i] = s0 + frac * (s1 - s0);
          }
        }
      }

      // Encode to WAV and reload
      const wavBlob = audioBufferToWav(combined);
      audioCtx.close();

      const combinedUrl = URL.createObjectURL(wavBlob);
      setAudioUrl(combinedUrl);
      setLoadedRecordingName(loadedRecordingName || 'Voice Recording');
      initWaveSurfer(combinedUrl);
    } catch (err) {
      console.error('Append recording error:', err);
      setError('Failed to append recording. The new recording will be loaded separately.');
      // Fallback: just load the new recording
      handleRecordingComplete(newBlob);
    } finally {
      setIsLoading(false);
    }
  };

  const applySaveScope = (scope: 'region' | 'full') => {
    const isClip = scope === 'region' && !!activeRegion;
    setSaveScope(isClip ? 'region' : 'full');
    const defaultName = isClip
      ? (loadedRecordingName ? `Clip of ${loadedRecordingName}` : `Clip ${Math.floor(activeRegion!.start)}s-${Math.floor(activeRegion!.end)}s`)
      : (loadedRecordingName || 'Untitled Recording');
    setClipName(defaultName);
    setClipCategory(isClip ? 'clip' : 'recording');
  };

  const openSaveDialog = (scope: 'region' | 'full') => {
    if (!requireLogin()) return;
    applySaveScope(scope);
    const targetSec =
      scope === 'region' && activeRegion
        ? Math.max(0, activeRegion.end - activeRegion.start)
        : duration;
    const stdBytes = estimateAudioSizeBytes('mp3-standard', targetSec, audioMeta.sampleRate, audioMeta.channels);
    setSaveFormat(stdBytes > 20 * 1024 * 1024 ? 'mp3-compact' : 'mp3-standard');
    setShowSaveDialog(true);
  };

  // Whole clip of an untouched local upload (no cut, no append, no overlay track): the original
  // file is exactly what is on screen, so it can be uploaded without re-encoding.
  const canSaveOriginalFile = !!sourceFile && sourceFile.url === audioUrl && !track2Url;

  const initWaveSurfer = useCallback((url: string) => {
    if (!waveformRef.current) return;

    // Cleanup previous instance
    if (wavesurfer.current) {
      wavesurfer.current.destroy();
    }

    setIsLoading(true);
    setError(null);
    setZoom(10); // Reset zoom on new load
    currentRegionRef.current = null;
    setActiveRegion(null);

    const ws = WaveSurfer.create({
      container: waveformRef.current,
      waveColor: '#4f46e5',
      progressColor: '#818cf8',
      cursorColor: '#312e81',
      barWidth: 2,
      barRadius: 3,
      height: 128,
      normalize: true,
      url: url,
      fetchParams: audioFetchParams(url),
      minPxPerSec: 10,
      autoCenter: true,
    });

    const regionsPlugin = ws.registerPlugin(RegionsPlugin.create());
    regions.current = regionsPlugin;

    ws.registerPlugin(TimelinePlugin.create({
      height: 20,
      style: {
        fontSize: '10px',
        color: '#4f46e5',
      },
    }));

    ws.on('ready', () => {
      setIsLoading(false);
      setDuration(ws.getDuration());
      const decoded = ws.getDecodedData();
      if (decoded) {
        setAudioMeta({ sampleRate: decoded.sampleRate, channels: decoded.numberOfChannels });
      }
    });

    ws.on('play', () => setIsPlaying(true));
    ws.on('pause', () => setIsPlaying(false));
    ws.on('timeupdate', (time) => setCurrentTime(time));
    ws.on('seeking', (time) => {
      setCurrentTime(time);
      setWaveformSeekVersion((v) => v + 1);
      // Sync Track 2 position when user seeks on Track 1
      if (wavesurfer2.current) {
        wavesurfer2.current.setTime(time);
      }
    });

    ws.on('error', (err) => {
      console.error('WaveSurfer error:', err);
      // A superseded instance is destroyed mid-load and reports that as an AbortError; that is
      // not a failure of the audio now on screen, so it must not paint an error over it.
      if (wavesurfer.current !== ws) return;
      // Show the underlying cause: "check the URL or file format" alone cannot tell a network
      // or CORS failure from a codec this browser cannot decode (e.g. WebM/Opus in Safari).
      const media = ws.getMediaElement()?.error;
      const cause = err instanceof Error
        ? `${err.name}: ${err.message}`
        : media ? `MediaError ${media.code}${media.message ? `: ${media.message}` : ''}` : String(err);
      setError(`Failed to load audio. Please check the URL or file format. (${cause})`);
      setIsLoading(false);
    });

    wavesurfer.current = ws;
  }, []);

  const handleSplitVideoAudioToTrack1 = useCallback((blob: Blob, displayName: string) => {
    const url = URL.createObjectURL(blob);
    setAudioUrl(url);
    setSourceFile(null);
    setLoadedRecordingId(null);
    setLoadedRecordingName(displayName);
    initWaveSurfer(url);
    setSaveMessage('Audio split from video into Track 1 (Main).');
    setTimeout(() => setSaveMessage(null), 3500);
  }, [initWaveSurfer]);

  const handleSplitVideoAudioToTrack2 = useCallback((blob: Blob) => {
    const url = URL.createObjectURL(blob);
    loadTrack2FromUrl(url);
    setSaveMessage('Audio split from video into Track 2 (Overlay).');
    setTimeout(() => setSaveMessage(null), 3500);
  }, [loadTrack2FromUrl]);

  const handleExportVideoWithAudio = useCallback(
    async (
      videoUrl: string,
      videoLabel: string,
      cueStart: number,
      signal: AbortSignal,
      onProgress: (percent: number, elapsed: number, total: number) => void
    ) => {
      if (!audioUrl) throw new Error('Load or record audio before exporting video with voiceover.');

      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      const audioCtx: AudioContext = new AudioCtx();
      let finalBuffer: AudioBuffer | null = null;

      try {
        const res1 = await fetchAudio(audioUrl);
        const ab1 = await res1.arrayBuffer();
        const buf1 = await audioCtx.decodeAudioData(ab1);
        const vol1 = isMuted ? 0 : volume;

        if (track2Url) {
          const res2 = await fetchAudio(track2Url);
          const ab2 = await res2.arrayBuffer();
          const buf2 = await audioCtx.decodeAudioData(ab2);
          const vol2 = track2Muted ? 0 : track2Volume;
          finalBuffer = mixTwoBuffers(audioCtx, buf1, buf2, vol1, vol2);
        } else if (vol1 <= 0) {
          finalBuffer = null;
        } else if (vol1 !== 1) {
          const scaled = audioCtx.createBuffer(buf1.numberOfChannels, buf1.length, buf1.sampleRate);
          for (let ch = 0; ch < buf1.numberOfChannels; ch++) {
            const src = buf1.getChannelData(ch);
            const dst = scaled.getChannelData(ch);
            for (let i = 0; i < buf1.length; i++) {
              dst[i] = Math.max(-1, Math.min(1, src[i] * vol1));
            }
          }
          finalBuffer = scaled;
        } else {
          finalBuffer = buf1;
        }
      } finally {
        await audioCtx.close().catch(() => { /* ignore */ });
      }

      const result = await exportVideoWithAudio({
        videoUrl,
        videoLabel,
        audioBuffer: finalBuffer,
        cueStart,
        signal,
        onProgress,
      });

      const downloadUrl = URL.createObjectURL(result.blob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = result.fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 5000);

      setSaveMessage(`Exported ${result.fileName}`);
      setTimeout(() => setSaveMessage(null), 4000);
    },
    [audioUrl, track2Url, isMuted, volume, track2Muted, track2Volume]
  );

  const initWaveSurfer2 = useCallback((url: string) => {
    if (!waveformRef2.current) return;

    if (wavesurfer2.current) {
      wavesurfer2.current.destroy();
    }

    setTrack2Loading(true);

    const ws2 = WaveSurfer.create({
      container: waveformRef2.current,
      waveColor: '#059669',
      progressColor: '#34d399',
      cursorColor: '#064e3b',
      barWidth: 2,
      barRadius: 3,
      height: 80,
      normalize: true,
      url: url,
      fetchParams: audioFetchParams(url),
      minPxPerSec: 10,
      autoCenter: true,
    });

    ws2.on('ready', () => {
      setTrack2Loading(false);
      // Sync zoom with Track 1
      ws2.zoom(zoom);
    });

    ws2.on('seeking', (time) => {
      // Sync Track 1 position when user seeks on Track 2
      if (wavesurfer.current) {
        wavesurfer.current.setTime(time);
      }
    });

    ws2.on('error', (err) => {
      console.error('WaveSurfer Track 2 error:', err);
      setTrack2Loading(false);
    });

    wavesurfer2.current = ws2;
  }, [zoom]);

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (inputUrl.trim()) {
      setAudioUrl(inputUrl);
      initWaveSurfer(inputUrl);
    }
  };

  // Reads just the duration from a file's metadata — fast (browser parses the container header
  // only), unlike decodeAudioData which pulls the entire file into memory as raw PCM.
  const getFileDuration = (file: File): Promise<number> =>
    new Promise((resolve) => {
      const audio = document.createElement('audio');
      const url = URL.createObjectURL(file);
      audio.preload = 'metadata';
      audio.src = url;
      audio.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(audio.duration || 0); };
      audio.onerror = () => { URL.revokeObjectURL(url); resolve(0); };
    });

  // Direct-to-portfolio upload: skips the waveform editor entirely, so the file is never
  // decoded to raw PCM and re-encoded to WAV first. For an already-compressed source (MP3, M4A)
  // that re-encode was both slow (CPU-bound decode/encode on the whole file) and wasteful
  // (uncompressed WAV runs 5-10x the size of the source) — this uploads the original bytes as-is.
  const handleDirectFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setDirectUploadFile(file);
    setClipName(file.name.replace(/\.[^.]+$/, ''));
    setClipCategory('recording');
    setShowSaveDialog(true);
    e.target.value = '';
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const url = URL.createObjectURL(file);
      setAudioUrl(url);
      setSourceFile({ file, url });
      setLoadedRecordingId(null);
      setLoadedRecordingName(file.name.replace(/\.[^.]+$/, ''));
      initWaveSurfer(url);
    }
    e.target.value = '';
  };

  const handleTrack2FileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const url = URL.createObjectURL(file);
      loadTrack2FromUrl(url);
    }
    e.target.value = '';
  };

  // Initialize Track 2 WaveSurfer after the DOM has rendered the container
  useEffect(() => {
    if (track2Url && waveformRef2.current && !wavesurfer2.current) {
      initWaveSurfer2(track2Url);
    }
  }, [track2Url, initWaveSurfer2]);

  const removeTrack2 = () => {
    if (wavesurfer2.current) {
      wavesurfer2.current.destroy();
      wavesurfer2.current = null;
    }
    setTrack2Url(null);
    setTrack2Volume(1);
    setTrack2Muted(false);
  };

  const togglePlay = () => {
    if (!wavesurfer.current) return;

    if (currentRegionRef.current && !isPlaying) {
      currentRegionRef.current.play();
      // Also play Track 2 from region start
      if (wavesurfer2.current) {
        wavesurfer2.current.setTime(currentRegionRef.current.start);
        wavesurfer2.current.play();
      }
    } else {
      wavesurfer.current.playPause();
      // Sync Track 2
      if (wavesurfer2.current) {
        if (wavesurfer.current.isPlaying()) {
          // Track 1 just started playing, so play Track 2 too
          wavesurfer2.current.play();
        } else {
          wavesurfer2.current.pause();
        }
      }
    }
  };

  const stopAudio = () => {
    wavesurfer.current?.stop();
    wavesurfer2.current?.stop();
    setCurrentTime(0);
    setWaveformSeekVersion((v) => v + 1);
  };

  const toggleMute = () => {
    if (wavesurfer.current) {
      const newMute = !isMuted;
      setIsMuted(newMute);
      wavesurfer.current.setMuted(newMute);
    }
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    wavesurfer.current?.setVolume(val);
  };

  const handleTrack2VolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setTrack2Volume(val);
    wavesurfer2.current?.setVolume(val);
  };

  const toggleTrack2Mute = () => {
    if (wavesurfer2.current) {
      const newMute = !track2Muted;
      setTrack2Muted(newMute);
      wavesurfer2.current.setMuted(newMute);
    }
  };

  const handleZoomChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseInt(e.target.value);
    setZoom(val);
    wavesurfer.current?.zoom(val);
    wavesurfer2.current?.zoom(val);
  };

  const addRegion = () => {
    if (!regions.current || !wavesurfer.current) return;
    
    // Clear existing regions first
    regions.current.clearRegions();
    
    const duration = wavesurfer.current.getDuration();
    const span = Math.min(10, duration);
    const mid = duration / 2;
    const start = Math.max(0, mid - span / 2);
    const end = Math.min(duration, start + span);

    const region = regions.current.addRegion({
      start,
      end,
      color: 'rgba(79, 70, 229, 0.2)',
      drag: true,
      resize: true,
    });

    currentRegionRef.current = region;
    setActiveRegion({ start: region.start, end: region.end });

    // Seek and scroll to the start of the region
    wavesurfer.current.setTime(start);

    // Use update for real-time feedback
    region.on('update', () => {
      setActiveRegion({ start: region.start, end: region.end });
    });
  };

  const handleRegionManualChange = (type: 'start' | 'end', value: string) => {
    if (!currentRegionRef.current || !wavesurfer.current) return;
    
    let numValue: number;
    
    // Parse mm:ss or mm.ss or ss.ss
    const parts = value.split(/[:]/);
    if (parts.length === 3) {
      numValue = (parseInt(parts[0]) || 0) * 3600 + (parseInt(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
    } else if (parts.length === 2) {
      numValue = (parseInt(parts[0]) || 0) * 60 + (parseFloat(parts[1]) || 0);
    } else {
      // Handle mm.ss if user uses dot as minute separator
      const dotParts = value.split('.');
      if (dotParts.length >= 2 && value.includes('.') && !value.startsWith('.') && !value.endsWith('.')) {
        // If it looks like mm.ss (e.g. 1.30) and not just a float with leading/trailing dot
        // We'll try to guess if it's minutes or just seconds.
        // But since the user specifically asked for mm.ss, let's treat it as minutes if it has a dot.
        // To avoid breaking normal floats, we only do this if it's clearly intended as mm.ss
        // For now, let's stick to a more robust parser.
        numValue = (parseInt(dotParts[0]) || 0) * 60 + (parseFloat(dotParts.slice(1).join('.')) || 0);
      } else {
        numValue = parseFloat(value);
      }
    }

    if (isNaN(numValue)) return;

    const duration = wavesurfer.current.getDuration();
    let newStart = activeRegion?.start ?? 0;
    let newEnd = activeRegion?.end ?? duration;

    if (type === 'start') {
      newStart = Math.max(0, Math.min(numValue, newEnd - 0.01));
    } else {
      newEnd = Math.min(duration, Math.max(numValue, newStart + 0.01));
    }

    currentRegionRef.current.setOptions({
      start: newStart,
      end: newEnd
    });
    setActiveRegion({ start: newStart, end: newEnd });
  };

  const clearRegion = () => {
    regions.current?.clearRegions();
    currentRegionRef.current = null;
    setActiveRegion(null);
  };

  const formatTime = (time: number) => formatClock(time);

  const playRegion = () => {
    if (currentRegionRef.current) {
      currentRegionRef.current.play();
    }
  };

  const downloadClip = async () => {
    if (!activeRegion || !audioUrl || !wavesurfer.current) return;

    try {
      setIsExporting(true);

      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();

      // Decode Track 1
      const response = await fetchAudio(audioUrl);
      const arrayBuffer = await response.arrayBuffer();
      const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

      // Extract the clip segment from Track 1
      const startSample = Math.floor(activeRegion.start * audioBuffer.sampleRate);
      const endSample = Math.floor(activeRegion.end * audioBuffer.sampleRate);
      const frameCount = endSample - startSample;

      const clipBuffer = audioCtx.createBuffer(
        audioBuffer.numberOfChannels,
        frameCount,
        audioBuffer.sampleRate
      );

      for (let i = 0; i < audioBuffer.numberOfChannels; i++) {
        const channelData = audioBuffer.getChannelData(i);
        const newChannelData = clipBuffer.getChannelData(i);
        for (let j = 0; j < frameCount; j++) {
          newChannelData[j] = channelData[startSample + j];
        }
      }

      let finalBuffer = clipBuffer;

      // Mix with Track 2 if loaded
      if (track2Url) {
        const res2 = await fetchAudio(track2Url);
        const ab2 = await res2.arrayBuffer();
        const buf2Full = await audioCtx.decodeAudioData(ab2);

        // Extract same time range from Track 2
        const sr2 = buf2Full.sampleRate;
        const start2 = Math.floor(activeRegion.start * sr2);
        const end2 = Math.min(Math.floor(activeRegion.end * sr2), buf2Full.length);
        const len2 = Math.max(0, end2 - start2);

        if (len2 > 0) {
          const clip2 = audioCtx.createBuffer(buf2Full.numberOfChannels, len2, sr2);
          for (let ch = 0; ch < buf2Full.numberOfChannels; ch++) {
            const src = buf2Full.getChannelData(ch);
            const dst = clip2.getChannelData(ch);
            for (let j = 0; j < len2; j++) {
              dst[j] = src[start2 + j];
            }
          }
          finalBuffer = mixTwoBuffers(audioCtx, clipBuffer, clip2, volume, track2Volume);
        }
      }

      audioCtx.close();
      const wavBlob = audioBufferToWav(finalBuffer);

      const url = URL.createObjectURL(wavBlob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `clip-${Math.floor(activeRegion.start)}-${Math.floor(activeRegion.end)}.wav`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);

      setIsExporting(false);
    } catch (err) {
      console.error('Export error:', err);
      alert('Failed to export clip. This might be due to CORS restrictions on the source URL or an unsupported audio format.');
      setIsExporting(false);
    }
  };

  const cutRegion = async () => {
    if (!activeRegion || !audioUrl || !wavesurfer.current) return;

    try {
      setIsCutting(true);

      // 1. Fetch and decode the full audio
      const response = await fetchAudio(audioUrl);
      const arrayBuffer = await response.arrayBuffer();
      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

      // 2. Calculate samples for before + after the cut region
      const startSample = Math.floor(activeRegion.start * audioBuffer.sampleRate);
      const endSample = Math.floor(activeRegion.end * audioBuffer.sampleRate);
      const beforeLength = startSample;
      const afterLength = audioBuffer.length - endSample;
      const newLength = beforeLength + afterLength;

      if (newLength <= 0) {
        alert('Cannot cut the entire audio.');
        setIsCutting(false);
        return;
      }

      // 3. Create new buffer without the selected region
      const newBuffer = audioCtx.createBuffer(
        audioBuffer.numberOfChannels,
        newLength,
        audioBuffer.sampleRate
      );

      for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
        const oldData = audioBuffer.getChannelData(ch);
        const newData = newBuffer.getChannelData(ch);
        // Copy before region
        for (let i = 0; i < beforeLength; i++) {
          newData[i] = oldData[i];
        }
        // Copy after region
        for (let i = 0; i < afterLength; i++) {
          newData[beforeLength + i] = oldData[endSample + i];
        }
      }

      // 4. Encode to WAV and reload
      const wavBlob = audioBufferToWav(newBuffer);
      audioCtx.close();

      const newUrl = URL.createObjectURL(wavBlob);
      setAudioUrl(newUrl);
      initWaveSurfer(newUrl);
      // Region is gone after the cut
      clearRegion();
    } catch (err) {
      console.error('Cut error:', err);
      alert('Failed to cut region. This might be due to CORS restrictions or an unsupported format.');
    } finally {
      setIsCutting(false);
    }
  };

  const saveClipToPortfolio = async () => {
    const useRegion = !!activeRegion && saveScope === 'region';
    const originalFile = directUploadFile ?? (!useRegion && canSaveOriginalFile ? sourceFile!.file : null);
    if (originalFile) {
      if (!authUser) return;
      try {
        setIsSaving(true);
        setSaveMessage(null);
        setSaveStage('uploading');
        setUploadProgress(0);
        const file = originalFile;
        const duration = await getFileDuration(file);
        const { r2Key, audioUrl: r2Url } = await uploadAudioToR2Chunked(
          file, file.name, file.type || 'audio/mpeg', authUser.email, setUploadProgress
        );
        const recordingData = {
          userEmail: authUser.email,
          fileName: file.name,
          displayName: clipName || file.name.replace(/\.[^.]+$/, ''),
          fileSize: file.size,
          duration: Math.round(duration),
          r2Key,
          r2Url,
          transcriptionText: '',
          category: clipCategory || 'recording',
          tags: directUploadFile ? ['audio-studio', 'direct-upload'] : ['audio-studio', 'full-audio', 'original-file'],
          audioFormat: (file.name.split('.').pop() || 'mp3').toLowerCase(),
          aiService: 'none',
          aiModel: 'none',
          processingTime: 0,
        };
        const metaRes = await fetch(`${PORTFOLIO_API}/save-recording`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-User-Email': authUser.email, 'X-API-Token': authUser.emailVerificationToken || '' },
          body: JSON.stringify(recordingData),
        });
        if (!metaRes.ok) throw new Error(`Save failed: ${metaRes.status}`);

        setShowSaveDialog(false);
        setDirectUploadFile(null);
        setSaveMessage(`Audio saved to portfolio (${formatFileSize(file.size)})!`);
        setTimeout(() => setSaveMessage(null), 3000);
      } catch (err) {
        console.error('Direct upload error:', err);
        setSaveMessage(`Error: ${err instanceof Error ? err.message : 'Failed to save'}`);
        setTimeout(() => setSaveMessage(null), 5000);
      } finally {
        setIsSaving(false);
        setSaveStage(null);
        setUploadProgress(null);
      }
      return;
    }

    if (!audioUrl || !wavesurfer.current || !authUser) return;

    try {
      setIsSaving(true);
      setSaveMessage(null);
      setSaveStage('decoding');
      setUploadProgress(0);

      const response = await fetchAudio(audioUrl);
      const arrayBuffer = await response.arrayBuffer();
      const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
      const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);

      // Optionally decode Track 2 for mixing
      let track2Buffer: AudioBuffer | null = null;
      if (track2Url) {
        const res2 = await fetchAudio(track2Url);
        const ab2 = await res2.arrayBuffer();
        track2Buffer = await audioCtx.decodeAudioData(ab2);
      }

      let finalBuf: AudioBuffer;
      let saveDuration: number;

      if (useRegion && activeRegion) {
        // Extract clip from selected region
        const startSample = Math.floor(activeRegion.start * audioBuffer.sampleRate);
        const endSample = Math.floor(activeRegion.end * audioBuffer.sampleRate);
        const frameCount = endSample - startSample;
        const clipBuf = audioCtx.createBuffer(audioBuffer.numberOfChannels, frameCount, audioBuffer.sampleRate);
        for (let i = 0; i < audioBuffer.numberOfChannels; i++) {
          const channelData = audioBuffer.getChannelData(i);
          const newChannelData = clipBuf.getChannelData(i);
          for (let j = 0; j < frameCount; j++) {
            newChannelData[j] = channelData[startSample + j];
          }
        }

        finalBuf = clipBuf;
        if (track2Buffer) {
          const sr2 = track2Buffer.sampleRate;
          const s2 = Math.floor(activeRegion.start * sr2);
          const e2 = Math.min(Math.floor(activeRegion.end * sr2), track2Buffer.length);
          const len2 = Math.max(0, e2 - s2);
          if (len2 > 0) {
            const clip2 = audioCtx.createBuffer(track2Buffer.numberOfChannels, len2, sr2);
            for (let ch = 0; ch < track2Buffer.numberOfChannels; ch++) {
              const src = track2Buffer.getChannelData(ch);
              const dst = clip2.getChannelData(ch);
              for (let j = 0; j < len2; j++) dst[j] = src[s2 + j];
            }
            finalBuf = mixTwoBuffers(audioCtx, clipBuf, clip2, volume, track2Volume);
          }
        }

        saveDuration = activeRegion.end - activeRegion.start;
      } else {
        // Save full audio (mixed if Track 2 present)
        finalBuf = track2Buffer
          ? mixTwoBuffers(audioCtx, audioBuffer, track2Buffer, volume, track2Volume)
          : audioBuffer;
        saveDuration = finalBuf.duration;
      }
      audioCtx.close();

      const preset = SAVE_AUDIO_PRESETS.find((p) => p.id === saveFormat) ?? SAVE_AUDIO_PRESETS[1];
      let outBlob: Blob;
      if (preset.audioFormat === 'mp3') {
        setSaveStage('encoding');
        setUploadProgress(0);
        outBlob = await audioBufferToMp3(finalBuf, {
          kbps: preset.kbps || 128,
          mono: preset.mono,
          onProgress: setUploadProgress,
        });
      } else {
        outBlob = audioBufferToWav(finalBuf);
      }

      // Upload to R2 — chunked so it lands in the founder's own bucket when configured
      // (vegvisr_org.config) without hitting the per-request body size limit on large files.
      setSaveStage('uploading');
      setUploadProgress(0);
      const fileName = `${useRegion ? 'clip' : 'audio'}-${Date.now()}.${preset.ext}`;
      const { r2Key, audioUrl: r2Url } = await uploadAudioToR2Chunked(outBlob, fileName, preset.mimeType, authUser.email, setUploadProgress);

      // Save metadata to portfolio
      const tags = [useRegion ? 'clip' : 'full-audio', 'audio-studio'];
      if (track2Url) tags.push('mixed-2-tracks');
      if (loadedRecordingId) tags.push(`${useRegion ? 'clipped' : 'saved'}-from:${loadedRecordingId}`);

      const recordingData = {
        userEmail: authUser.email,
        fileName,
        displayName: clipName || (useRegion ? `Clip of ${loadedRecordingName || 'Untitled'}` : loadedRecordingName || 'Untitled'),
        fileSize: outBlob.size,
        duration: Math.round(saveDuration),
        r2Key,
        r2Url,
        transcriptionText: '',
        category: clipCategory || (useRegion ? 'clip' : 'recording'),
        tags,
        audioFormat: preset.audioFormat,
        aiService: 'none',
        aiModel: 'none',
        processingTime: 0,
      };

      const metaRes = await fetch(`${PORTFOLIO_API}/save-recording`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-User-Email': authUser.email,
          'X-API-Token': authUser.emailVerificationToken || '',
        },
        body: JSON.stringify(recordingData),
      });
      if (!metaRes.ok) throw new Error(`Save failed: ${metaRes.status}`);

      setShowSaveDialog(false);
      setSaveMessage(
        `${useRegion ? 'Clip' : 'Audio'} saved to portfolio as ${preset.typeBadge} (${formatFileSize(outBlob.size)})!`
      );
      setTimeout(() => setSaveMessage(null), 4000);
    } catch (err) {
      console.error('Save to portfolio error:', err);
      setSaveMessage(`Error: ${err instanceof Error ? err.message : 'Failed to save'}`);
      setTimeout(() => setSaveMessage(null), 5000);
    } finally {
      setIsSaving(false);
      setSaveStage(null);
      setUploadProgress(null);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-50 text-zinc-900 font-sans">
      {/* System Owner "Login as…" control + impersonation banner */}
      <ImpersonationBar />
      <DeployBadge />
      <div className={`${activeTab === 'portfolio' ? 'max-w-7xl' : 'max-w-5xl'} mx-auto p-4 md:p-8`}>
        {/* Header */}
        <header className="mb-8 flex items-center justify-between flex-wrap gap-4">
          <div className="flex items-center gap-4">
            <img
              src="https://favicons.vegvisr.org/favicons/1772389497421-1-1772573382892-512x512.png"
              alt="Vegvisr logo"
              width={100}
              height={100}
              className="rounded-xl shadow-lg"
            />
            <div>
              <h1 className="text-2xl font-bold tracking-tight">Audio Studio <span className="ml-2 px-2 py-0.5 text-xs font-semibold uppercase tracking-wider bg-amber-100 text-amber-700 rounded-full align-middle">Beta</span></h1>
              <p className="text-zinc-500 text-sm italic">Visualize, play, and trim your audio</p>
            </div>
          </div>

          {authStatus === 'authed' && authUser && (
            <div className="flex items-center gap-0.5 bg-zinc-100 border border-zinc-200 rounded-xl p-1">
              <button
                type="button"
                onClick={() => setActiveTab('editor')}
                className={`px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${
                  activeTab === 'editor' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'
                }`}
              >
                Editor
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('portfolio')}
                className={`flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-sm font-semibold transition-colors ${
                  activeTab === 'portfolio' ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'
                }`}
              >
                <FolderOpen size={14} />
                Portfolio
              </button>
            </div>
          )}

          {/* Auth Controls */}
          <div className="flex items-center gap-3">
            {authStatus === 'checking' && (
              <div className="flex items-center gap-2 text-zinc-400 text-sm">
                <Loader2 size={16} className="animate-spin" /> Checking...
              </div>
            )}
            {authStatus === 'authed' && authUser && (
              <>
                <span className="text-xs text-zinc-500">{authUser.email}</span>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="flex items-center gap-1 px-3 py-2 text-zinc-500 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors text-sm"
                  title="Log out"
                >
                  <LogOut size={16} />
                </button>
              </>
            )}
            {authStatus === 'anonymous' && (
              <div className="flex items-center gap-2">
                <input
                  ref={loginInputRef}
                  type="email"
                  placeholder="email@example.com"
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSendMagicLink()}
                  className="px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-sm w-48 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
                <button
                  type="button"
                  onClick={handleSendMagicLink}
                  disabled={loginLoading}
                  className="flex items-center gap-1 px-3 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors text-sm font-medium disabled:opacity-50"
                >
                  {loginLoading ? <Loader2 size={14} className="animate-spin" /> : <LogIn size={14} />}
                  Login
                </button>
              </div>
            )}
          </div>
        </header>

        {/* Login feedback */}
        {(loginMessage || loginError) && (
          <div className={`mb-4 px-4 py-2 rounded-lg text-sm ${loginError ? 'bg-red-50 text-red-600' : 'bg-green-50 text-green-600'}`}>
            {loginError || loginMessage}
          </div>
        )}

        {/* Save feedback */}
        <AnimatePresence>
          {saveMessage && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className={`mb-4 px-4 py-2 rounded-lg text-sm ${saveMessage.startsWith('Error') ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-600'}`}
            >
              {saveMessage}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Save to Portfolio Dialog */}
        <AnimatePresence>
          {showSaveDialog && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
              onClick={() => { setShowSaveDialog(false); setDirectUploadFile(null); }}
            >
              <motion.div
                initial={{ scale: 0.95, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.95, opacity: 0 }}
                className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-md"
                onClick={(e) => e.stopPropagation()}
              >
                <h3 className="text-lg font-bold mb-4">
                  {directUploadFile ? 'Upload File to Portfolio' : `Save ${activeRegion && saveScope === 'region' ? 'Region' : 'Whole Clip'} to Portfolio`}
                </h3>
                <div className="space-y-3 mb-5">
                  {!directUploadFile && activeRegion && (
                    <div className="grid grid-cols-2 gap-1 p-1 bg-zinc-100 rounded-lg" role="radiogroup" aria-label="What to save">
                      {(['region', 'full'] as const).map((scope) => (
                        <button
                          key={scope}
                          type="button"
                          role="radio"
                          aria-checked={saveScope === scope}
                          disabled={isSaving}
                          onClick={() => applySaveScope(scope)}
                          className={`px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                            saveScope === scope ? 'bg-white text-zinc-900 shadow-sm' : 'text-zinc-500 hover:text-zinc-700'
                          }`}
                        >
                          {scope === 'region' ? 'Selected region' : 'Whole clip'}
                        </button>
                      ))}
                    </div>
                  )}
                  <div>
                    <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">Name</label>
                    <input
                      type="text"
                      value={clipName}
                      onChange={(e) => setClipName(e.target.value)}
                      className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                      placeholder="e.g. Intro segment"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1">Category</label>
                    <input
                      type="text"
                      value={clipCategory}
                      onChange={(e) => setClipCategory(e.target.value)}
                      className="w-full px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                      placeholder="e.g. clip, podcast, music"
                    />
                  </div>
                  {directUploadFile ? (
                    <div className="px-3 py-2.5 rounded-lg bg-zinc-50 border border-zinc-200 text-xs text-zinc-600 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="inline-block font-bold uppercase text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 mr-1.5">
                          {(directUploadFile.name.split('.').pop() || 'audio').toUpperCase()}
                        </span>
                        <span className="truncate">{directUploadFile.name}</span>
                        <span className="text-zinc-400"> · original file, no re-encoding</span>
                      </div>
                      <span className="font-mono font-semibold text-zinc-800 shrink-0">
                        {formatFileSize(directUploadFile.size)}
                      </span>
                    </div>
                  ) : !(activeRegion && saveScope === 'region') && canSaveOriginalFile ? (
                    <div className="px-3 py-2.5 rounded-lg bg-zinc-50 border border-zinc-200 text-xs text-zinc-600 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="inline-block font-bold uppercase text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 mr-1.5">
                          {(sourceFile!.file.name.split('.').pop() || 'audio').toUpperCase()}
                        </span>
                        <span>Whole clip ({formatClock(duration, 1)}) · original file, no re-encoding</span>
                      </div>
                      <span className="font-mono font-semibold text-zinc-800 shrink-0">
                        {formatFileSize(sourceFile!.file.size)}
                      </span>
                    </div>
                  ) : (
                    (() => {
                      const targetSec =
                        activeRegion && saveScope === 'region'
                          ? Math.max(0, activeRegion.end - activeRegion.start)
                          : duration;
                      return (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between">
                            <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400">
                              Format &amp; File Size
                            </label>
                            <span className="text-xs text-zinc-400 tabular-nums">
                              {activeRegion && saveScope === 'region'
                                ? `Region ${formatClock(activeRegion.start, 1)} – ${formatClock(activeRegion.end, 1)} (${formatClock(targetSec, 1)})`
                                : `Whole clip · ${formatClock(targetSec, 1)}${track2Url ? ' · mixed' : ''}`}
                            </span>
                          </div>
                          <div className="space-y-1.5" role="radiogroup" aria-label="Output format and file size">
                            {SAVE_AUDIO_PRESETS.map((preset) => {
                              const estBytes = estimateAudioSizeBytes(
                                preset.id,
                                targetSec,
                                audioMeta.sampleRate,
                                audioMeta.channels
                              );
                              const selected = saveFormat === preset.id;
                              return (
                                <button
                                  key={preset.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={selected}
                                  disabled={isSaving}
                                  onClick={() => setSaveFormat(preset.id)}
                                  className={`w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg border text-left transition-all disabled:opacity-50 ${
                                    selected
                                      ? 'border-indigo-500 bg-indigo-50/70 ring-1 ring-indigo-500/30'
                                      : 'border-zinc-200 bg-zinc-50/60 hover:border-zinc-300 hover:bg-zinc-50'
                                  }`}
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className={`text-[10px] font-bold uppercase px-1.5 py-0.5 rounded shrink-0 ${
                                        preset.typeBadge === 'MP3'
                                          ? 'bg-emerald-100 text-emerald-700'
                                          : 'bg-amber-100 text-amber-700'
                                      }`}
                                    >
                                      {preset.typeBadge}
                                    </span>
                                    <div className="min-w-0">
                                      <div className="text-xs font-semibold text-zinc-800">{preset.label}</div>
                                      <div className="text-[11px] text-zinc-500 truncate">{preset.detail}</div>
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    {estBytes > 20 * 1024 * 1024 && (
                                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-50 text-red-600 border border-red-200">
                                        &gt; 20 MB
                                      </span>
                                    )}
                                    <span className="font-mono text-xs font-bold text-zinc-800 tabular-nums">
                                      ~{formatFileSize(estBytes)}
                                    </span>
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()
                  )}
                  {isSaving && uploadProgress !== null && (
                    <div>
                      <div className="h-1.5 rounded-full bg-zinc-100 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-gradient-to-r from-indigo-600 to-purple-600 transition-all duration-200"
                          style={{ width: `${saveStage === 'decoding' ? 100 : uploadProgress}%` }}
                        />
                      </div>
                      <p className="text-xs text-zinc-400 mt-1 tabular-nums">
                        {saveStage === 'decoding'
                          ? 'Decoding audio…'
                          : saveStage === 'encoding'
                            ? `Encoding MP3… ${uploadProgress}%`
                            : uploadProgress < 100
                              ? `Uploading… ${uploadProgress}%`
                              : 'Finishing up…'}
                      </p>
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-3 justify-end">
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => { setShowSaveDialog(false); setDirectUploadFile(null); }}
                    className="px-4 py-2 text-zinc-500 hover:text-zinc-700 text-sm font-medium disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={saveClipToPortfolio}
                    disabled={isSaving}
                    className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition-colors text-sm font-medium disabled:opacity-50"
                  >
                    {isSaving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                    {isSaving
                      ? saveStage === 'decoding'
                        ? 'Decoding…'
                        : saveStage === 'encoding'
                          ? `Encoding… ${uploadProgress ?? 0}%`
                          : uploadProgress !== null
                            ? `Uploading… ${uploadProgress}%`
                            : 'Saving...'
                      : 'Save'}
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>

        <main className="grid gap-6">
        {activeTab === 'portfolio' && authUser ? (
          <PortfolioBrowser email={authUser.email} token={authUser.emailVerificationToken || ''} isSuperadmin={(authUser.role || '').toLowerCase() === 'superadmin'} onSelect={handlePortfolioSelect} />
        ) : (
          <>
          {/* Input Section */}
          <section className="bg-white p-6 rounded-2xl border border-zinc-200 shadow-sm">
            <div className="grid md:grid-cols-3 gap-6">
              {/* URL Input */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-2">Load from URL</label>
                <form onSubmit={handleUrlSubmit} className="flex gap-2">
                  <div className="relative flex-1">
                    <LinkIcon className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" size={18} />
                    <input
                      type="url"
                      placeholder="https://example.com/audio.mp3"
                      className="w-full pl-10 pr-4 py-2 bg-zinc-50 border border-zinc-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 transition-all"
                      value={inputUrl}
                      onChange={(e) => setInputUrl(e.target.value)}
                    />
                  </div>
                  <button
                    type="submit"
                    className="px-4 py-2 bg-indigo-600 text-white rounded-lg font-medium hover:bg-indigo-700 transition-colors flex items-center gap-2"
                  >
                    Load
                  </button>
                </form>
              </div>

              {/* File Upload */}
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-2">Upload Local File</label>
                <label className="flex items-center justify-center w-full h-11 px-4 bg-zinc-50 border-2 border-dashed border-zinc-200 rounded-lg cursor-pointer hover:border-indigo-400 hover:bg-indigo-50/30 transition-all group">
                  <div className="flex items-center gap-2 text-zinc-500 group-hover:text-indigo-600">
                    <Upload size={18} />
                    <span className="text-sm font-medium">Choose audio file</span>
                  </div>
                  <input type="file" className="hidden" accept="audio/*" onChange={handleFileUpload} />
                </label>
                {!authUser && authStatus === 'anonymous' && (
                  <button
                    type="button"
                    onClick={requireLogin}
                    className="mt-2 flex items-center justify-center gap-2 w-full h-9 px-4 bg-amber-50 border-2 border-dashed border-amber-200 rounded-lg hover:border-amber-400 hover:bg-amber-100/50 transition-all text-amber-600 hover:text-amber-700"
                    title="Log in to upload straight to your portfolio"
                  >
                    <Zap size={16} />
                    <span className="text-xs font-medium">Quick upload to portfolio (no editing)</span>
                  </button>
                )}
                {authUser && (
                  <label
                    className="mt-2 flex items-center justify-center w-full h-9 px-4 bg-amber-50 border-2 border-dashed border-amber-200 rounded-lg cursor-pointer hover:border-amber-400 hover:bg-amber-100/50 transition-all group"
                    title="Upload straight to your portfolio — original file bytes, no waveform editing, no re-encoding to WAV. Much faster for large files."
                  >
                    <div className="flex items-center gap-2 text-amber-600 group-hover:text-amber-700">
                      <Zap size={16} />
                      <span className="text-xs font-medium">Quick upload to portfolio (no editing)</span>
                    </div>
                    <input type="file" className="hidden" accept="audio/*" onChange={handleDirectFileUpload} />
                  </label>
                )}
              </div>

              {/* Voice Recorder */}
              <VoiceRecorder
                ref={voiceRecorderRef}
                onRecordingComplete={handleRecordingComplete}
                hasAudio={!!audioUrl}
                onAppendRecording={handleAppendRecording}
                onOverlayRecording={handleOverlayRecording}
                onStateChange={setRecorderState}
                onTimeChange={setRecordingTime}
              />
            </div>
          </section>

          {/* Reading Script & Teleprompter Section */}
          <ScriptTeleprompter
            recorderState={recorderState}
            recordingTime={recordingTime}
            hasAudio={!!audioUrl}
            onStartRecording={handleStartSyncedRecording}
            onPauseRecording={handlePauseSyncedRecording}
            onResumeRecording={handleResumeSyncedRecording}
            onStopRecording={handleStopSyncedRecording}
            onSplitVideoAudioToTrack1={handleSplitVideoAudioToTrack1}
            onSplitVideoAudioToTrack2={handleSplitVideoAudioToTrack2}
            onExportVideoWithAudio={handleExportVideoWithAudio}
            waveformPlaying={isPlaying}
            waveformTime={currentTime}
            waveformSeekVersion={waveformSeekVersion}
          />

          {/* Waveform Section */}
          <section className="bg-white p-6 rounded-2xl border border-zinc-200 shadow-sm min-h-[300px] flex flex-col overflow-hidden">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2 text-zinc-400">
                <FileAudio size={18} />
                <span className="text-xs font-semibold uppercase tracking-wider">Waveform Visualization</span>
              </div>
              {audioUrl && (
                <div className="text-sm font-mono text-indigo-600 bg-indigo-50 px-3 py-1 rounded-full">
                  {formatTime(currentTime)} / {formatTime(duration)}
                </div>
              )}
            </div>

            {/* Track 1 (Main) */}
            <div className="flex-1 flex flex-col justify-center relative">
              {!audioUrl && !isLoading && (
                <div className="text-center py-12">
                  <div className="w-16 h-16 bg-zinc-100 rounded-full flex items-center justify-center mx-auto mb-4 text-zinc-400">
                    <Music size={32} />
                  </div>
                  <p className="text-zinc-400">Load an audio file to start editing</p>
                </div>
              )}

              {isLoading && (
                <div className="absolute inset-0 flex items-center justify-center bg-white/80 z-10">
                  <div className="flex flex-col items-center gap-3">
                    <div className="w-8 h-8 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
                    <p className="text-sm font-medium text-zinc-500">Processing audio...</p>
                  </div>
                </div>
              )}

              {error && (
                <div className="text-center py-12 text-red-500">
                  <p>{error}</p>
                </div>
              )}

              {/* Track 1 header with per-track volume */}
              {audioUrl && (
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-indigo-500">Track 1 — Main</span>
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={toggleMute} className="text-zinc-400 hover:text-zinc-600 transition-colors" title="Mute/unmute Track 1">
                      {isMuted || volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
                    </button>
                    <input
                      type="range" min="0" max="1" step="0.01" value={volume}
                      onChange={handleVolumeChange}
                      title="Track 1 volume"
                      className="w-24 h-1 bg-zinc-200 rounded-lg appearance-none cursor-pointer accent-indigo-600"
                    />
                  </div>
                </div>
              )}

              <div ref={waveformRef} className="w-full min-h-[148px] rounded-lg overflow-hidden border border-zinc-100 bg-zinc-50/50" />
            </div>

            {/* Track 2 (Overlay) */}
            {audioUrl && (
              <div className="mt-4">
                {!track2Url ? (
                  <label className="flex items-center justify-center w-full h-10 px-4 bg-emerald-50 border-2 border-dashed border-emerald-200 rounded-lg cursor-pointer hover:border-emerald-400 hover:bg-emerald-100/50 transition-all group">
                    <div className="flex items-center gap-2 text-emerald-500 group-hover:text-emerald-700">
                      <Layers size={16} />
                      <span className="text-xs font-medium">Add Overlay Track</span>
                    </div>
                    <input type="file" className="hidden" accept="audio/*" onChange={handleTrack2FileUpload} />
                  </label>
                ) : (
                  <div className="relative">
                    {/* Track 2 header */}
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-emerald-600">Track 2 — Overlay</span>
                      <div className="flex items-center gap-2">
                        <label className="flex items-center gap-1 px-2 py-1 text-emerald-500 hover:text-emerald-700 hover:bg-emerald-50 rounded cursor-pointer transition-colors" title="Replace overlay audio">
                          <Upload size={14} />
                          <input type="file" className="hidden" accept="audio/*" onChange={handleTrack2FileUpload} title="Replace overlay audio file" />
                        </label>
                        <button type="button" onClick={toggleTrack2Mute} className="text-zinc-400 hover:text-zinc-600 transition-colors" title="Mute/unmute Track 2">
                          {track2Muted || track2Volume === 0 ? <VolumeX size={16} /> : <Volume2 size={16} />}
                        </button>
                        <input
                          type="range" min="0" max="1" step="0.01" value={track2Volume}
                          onChange={handleTrack2VolumeChange}
                          title="Track 2 volume"
                          className="w-24 h-1 bg-zinc-200 rounded-lg appearance-none cursor-pointer accent-emerald-600"
                        />
                        <button
                          type="button"
                          onClick={removeTrack2}
                          className="w-6 h-6 flex items-center justify-center text-zinc-400 hover:text-red-500 hover:bg-red-50 rounded transition-colors"
                          title="Remove overlay track"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </div>

                    {track2Loading && (
                      <div className="absolute inset-0 flex items-center justify-center bg-white/80 z-10 rounded-lg">
                        <Loader2 size={20} className="animate-spin text-emerald-500" />
                      </div>
                    )}

                    <div ref={waveformRef2} className="w-full min-h-[100px] rounded-lg overflow-hidden border border-emerald-100 bg-emerald-50/30" />
                  </div>
                )}
              </div>
            )}

            {/* Controls */}
            {audioUrl && (
              <div className="mt-6 pt-6 border-t border-zinc-100 flex flex-wrap items-center justify-between gap-6">
                {/* Playback Controls */}
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={togglePlay}
                    className="w-12 h-12 bg-indigo-600 text-white rounded-full flex items-center justify-center hover:bg-indigo-700 shadow-lg shadow-indigo-200 transition-all active:scale-95"
                    title={isPlaying ? 'Pause' : 'Play'}
                  >
                    {isPlaying ? <Pause size={24} fill="currentColor" /> : <Play size={24} className="ml-1" fill="currentColor" />}
                  </button>
                  <button
                    type="button"
                    onClick={stopAudio}
                    className="w-10 h-10 bg-zinc-100 text-zinc-600 rounded-full flex items-center justify-center hover:bg-zinc-200 transition-all"
                    title="Stop and reset"
                  >
                    <RotateCcw size={20} />
                  </button>
                </div>

                {/* Clipping Controls */}
                <div className="flex items-center gap-2">
                  <ClippingControls
                    activeRegion={activeRegion}
                    duration={duration}
                    isExporting={isExporting}
                    isSaving={isSaving}
                    isCutting={isCutting}
                    isPlaying={isPlaying}
                    isLoggedIn={authStatus !== 'checking'}
                    onPlayRegion={playRegion}
                    onManualChange={handleRegionManualChange}
                    onDownload={downloadClip}
                    onSaveToPortfolio={() => openSaveDialog('region')}
                    onCutRegion={cutRegion}
                    onClear={clearRegion}
                    onAdd={addRegion}
                  />
                  {/* Save the whole clip to portfolio — available with or without a region selected */}
                  {authStatus !== 'checking' && (
                    <button
                      type="button"
                      onClick={() => openSaveDialog('full')}
                      disabled={isSaving}
                      className={`flex items-center gap-2 px-4 py-2 rounded-lg transition-all text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed ${
                        activeRegion ? 'bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100' : 'bg-indigo-600 text-white hover:bg-indigo-700'
                      }`}
                      title="Save the whole clip to your Vegvisr audio portfolio"
                    >
                      {isSaving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                      {isSaving ? 'Saving...' : 'Save Whole Clip'}
                    </button>
                  )}
                </div>

                {/* Zoom Control */}
                <div className="flex items-center gap-3 min-w-[200px]">
                  <ZoomIn size={18} className="text-zinc-400" />
                  <input
                    type="range"
                    min="10"
                    max="500"
                    step="1"
                    value={zoom}
                    onChange={handleZoomChange}
                    title="Zoom level"
                    className="flex-1 h-1.5 bg-zinc-200 rounded-lg appearance-none cursor-pointer accent-indigo-600"
                  />
                </div>
              </div>
            )}
          </section>

          {/* Info Section */}
          <section className="grid md:grid-cols-3 gap-6">
            <div className="bg-white p-5 rounded-2xl border border-zinc-200 shadow-sm">
              <h3 className="text-sm font-bold mb-2 flex items-center gap-2">
                <div className="w-6 h-6 rounded bg-indigo-100 text-indigo-600 flex items-center justify-center"><Music size={14} /></div>
                Visual Editor
              </h3>
              <p className="text-xs text-zinc-500 leading-relaxed">
                High-precision waveform visualization allows you to see the dynamics of your audio in real-time.
              </p>
            </div>
            <div className="bg-white p-5 rounded-2xl border border-zinc-200 shadow-sm">
              <h3 className="text-sm font-bold mb-2 flex items-center gap-2">
                <div className="w-6 h-6 rounded bg-emerald-100 text-emerald-600 flex items-center justify-center"><Scissors size={14} /></div>
                Smart Clipping
              </h3>
              <p className="text-xs text-zinc-500 leading-relaxed">
                Drag and resize the selection region to precisely define the segment you want to extract.
              </p>
            </div>
            <div className="bg-white p-5 rounded-2xl border border-zinc-200 shadow-sm">
              <h3 className="text-sm font-bold mb-2 flex items-center gap-2">
                <div className="w-6 h-6 rounded bg-amber-100 text-amber-600 flex items-center justify-center"><Upload size={14} /></div>
                Universal Input
              </h3>
              <p className="text-xs text-zinc-500 leading-relaxed">
                Load audio from any public URL or upload directly from your local device storage.
              </p>
            </div>
          </section>
          </>
        )}
        </main>

        <footer className="mt-12 text-center text-zinc-400 text-xs">
          <p>&copy; 2024 Audio Studio &mdash; Vegvisr. Built with WaveSurfer.js</p>
        </footer>
      </div>
    </div>
  );
}
