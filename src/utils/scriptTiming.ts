export type ScriptTokenKind = 'word' | 'dash' | 'pause';

export interface ScriptToken {
  index: number;
  kind: ScriptTokenKind;
  text: string;
  paragraphIndex: number;
  lineIndex: number;
  /** 1-based spoken word counter (0 for non-word tokens like dashes/explicit pauses). */
  wordNumber: number;
  /** Start time in seconds from beginning of script. */
  startTime: number;
  /** End of spoken portion in seconds (equals startTime for pure pauses/dashes). */
  speakEndTime: number;
  /** End time in seconds including any trailing punctuation or paragraph breath pause. */
  endTime: number;
  /** Trailing or pure pause duration in seconds. */
  pauseDuration: number;
  /** True when a paragraph breath follows this token. */
  isParagraphEnd: boolean;
  /** True when a line break (single newline inside paragraph) follows this token. */
  isLineEnd: boolean;
}

export interface ScriptParagraph {
  index: number;
  lines: ScriptToken[][];
}

export interface ScriptTimeline {
  tokens: ScriptToken[];
  paragraphs: ScriptParagraph[];
  wordCount: number;
  totalDuration: number;
}

export interface PaceOptions {
  wpm: number;
  paragraphPauseSec: number;
  smartPauses: boolean;
}

export interface TimelinePosition {
  tokenIndex: number;
  token: ScriptToken | null;
  /** True while holding a dash, explicit pause, punctuation beat, or paragraph breath. */
  isPause: boolean;
  /** 0..1 progress through the current pause beat (0 if not in pause). */
  pauseProgress: number;
  /** 0..1 progress through the current spoken word. */
  wordProgress: number;
  /** Completed spoken word count so far (0..wordCount). */
  wordsRead: number;
  completed: boolean;
}

interface RawToken {
  kind: ScriptTokenKind;
  text: string;
  paragraphIndex: number;
  lineIndex: number;
  explicitPauseSec?: number;
  isParagraphEnd: boolean;
  isLineEnd: boolean;
}

const EXPLICIT_PAUSE_RE = /^\[(?:pause\s*)?(\d+(?:\.\d+)?)\s*s?\]$/i;
const STANDALONE_DASH_RE = /^(?:—|–|--+|\.{3}|…)$/;
const INLINE_SPLIT_RE = /(\[(?:pause\s*)?\d+(?:\.\d+)?\s*s?\]|—|–|--)/gi;

/** Count Unicode letters/digits in a word so punctuation does not skew weight. */
function letterCount(word: string): number {
  const matches = word.match(/[\p{L}\p{N}]/gu);
  return matches ? matches.length : word.length;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/** Trailing punctuation pause in seconds (at 100 WPM baseline) before pace scaling. */
function basePunctuationPause(word: string): number {
  const trimmed = word.replace(/["'”’»)\]]+$/g, '');
  if (!trimmed) return 0;
  if (/(?:\.\.\.|…)$/.test(trimmed)) return 0.55;
  const last = trimmed[trimmed.length - 1];
  if (last === '.' || last === '!' || last === '?') return 0.5;
  if (last === ';' || last === ':') return 0.34;
  if (last === ',') return 0.26;
  return 0;
}

/** Parse raw script text into structured paragraphs and raw tokens. */
function tokenizeScript(script: string): { rawTokens: RawToken[]; wordCount: number } {
  const normalized = script.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { rawTokens: [], wordCount: 0 };

  const rawParagraphs = normalized
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const rawTokens: RawToken[] = [];
  let wordCount = 0;

  rawParagraphs.forEach((paragraphText, paragraphIndex) => {
    const rawLines = paragraphText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    const paraStartIdx = rawTokens.length;

    rawLines.forEach((lineText, lineIndex) => {
      const lineStartIdx = rawTokens.length;
      // Split explicit pause markers & inline em/en dashes even if attached to words
      const chunks = lineText.split(INLINE_SPLIT_RE);

      for (const chunk of chunks) {
        if (!chunk) continue;
        const explicitMatch = chunk.trim().match(EXPLICIT_PAUSE_RE);
        if (explicitMatch) {
          const sec = clamp(parseFloat(explicitMatch[1]) || 1, 0.2, 30);
          rawTokens.push({
            kind: 'pause',
            text: chunk.trim(),
            paragraphIndex,
            lineIndex,
            explicitPauseSec: sec,
            isParagraphEnd: false,
            isLineEnd: false,
          });
          continue;
        }

        const trimmedChunk = chunk.trim();
        if (!trimmedChunk) continue;

        if (STANDALONE_DASH_RE.test(trimmedChunk)) {
          rawTokens.push({
            kind: 'dash',
            text: trimmedChunk,
            paragraphIndex,
            lineIndex,
            isParagraphEnd: false,
            isLineEnd: false,
          });
          continue;
        }

        const parts = trimmedChunk.split(/\s+/).filter(Boolean);
        for (const part of parts) {
          if (STANDALONE_DASH_RE.test(part)) {
            rawTokens.push({
              kind: 'dash',
              text: part,
              paragraphIndex,
              lineIndex,
              isParagraphEnd: false,
              isLineEnd: false,
            });
          } else {
            wordCount += 1;
            rawTokens.push({
              kind: 'word',
              text: part,
              paragraphIndex,
              lineIndex,
              isParagraphEnd: false,
              isLineEnd: false,
            });
          }
        }
      }

      if (rawTokens.length > lineStartIdx && lineIndex < rawLines.length - 1) {
        rawTokens[rawTokens.length - 1].isLineEnd = true;
      }
    });

    if (rawTokens.length > paraStartIdx && paragraphIndex < rawParagraphs.length - 1) {
      rawTokens[rawTokens.length - 1].isParagraphEnd = true;
    }
  });

  return { rawTokens, wordCount };
}

/**
 * Builds a complete, timed script timeline from raw text and pace settings.
 *
 * Word durations are length-weighted around the script's own average word length so
 * short function words ("i", "ei") don't drag and long compound words ("menneskekroppen")
 * get comfortable articulation time, while the average spoken rate matches `wpm` exactly.
 */
export function buildScriptTimeline(script: string, options: PaceOptions): ScriptTimeline {
  const wpm = clamp(options.wpm || 100, 30, 300);
  const paragraphPauseSec = clamp(options.paragraphPauseSec ?? 1.2, 0, 5);
  const smartPauses = options.smartPauses ?? true;

  const { rawTokens, wordCount } = tokenizeScript(script);
  if (rawTokens.length === 0) {
    return { tokens: [], paragraphs: [], wordCount: 0, totalDuration: 0 };
  }

  // Compute length weights normalized so mean weight across all spoken words === 1.0
  const letterCounts = rawTokens
    .filter((t) => t.kind === 'word')
    .map((t) => Math.max(1, letterCount(t.text)));
  const avgLetters =
    letterCounts.length > 0
      ? letterCounts.reduce((sum, n) => sum + n, 0) / letterCounts.length
      : 5;

  const rawWeights = rawTokens.map((t) => {
    if (t.kind !== 'word') return 0;
    const ratio = clamp(letterCount(t.text) / Math.max(2, avgLetters), 0.4, 2.2);
    return 0.55 + 0.45 * ratio;
  });

  const weightSum = rawWeights.reduce((sum, w) => sum + w, 0);
  const weightScale = wordCount > 0 && weightSum > 0 ? wordCount / weightSum : 1;

  const secPerWord = 60 / wpm;
  // Scale punctuation & dash pauses gently with pace (square-root curve keeps pauses natural)
  const pauseScale = Math.pow(100 / wpm, 0.5);

  const tokens: ScriptToken[] = [];
  const paragraphMap = new Map<number, Map<number, ScriptToken[]>>();

  let cursor = 0;
  let wordCounter = 0;

  rawTokens.forEach((raw, index) => {
    const startTime = cursor;
    let speakDuration = 0;
    let pauseDuration = 0;

    if (raw.kind === 'word') {
      wordCounter += 1;
      speakDuration = secPerWord * rawWeights[index] * weightScale;
      let trailingPause = smartPauses ? basePunctuationPause(raw.text) * pauseScale : 0;
      if (raw.isLineEnd && smartPauses) {
        trailingPause = Math.max(trailingPause, 0.32 * pauseScale);
      }
      if (raw.isParagraphEnd) {
        trailingPause = Math.max(trailingPause, paragraphPauseSec);
      }
      pauseDuration = trailingPause;
    } else if (raw.kind === 'dash') {
      const dashPause = smartPauses ? 0.48 * pauseScale : 0.15 * pauseScale;
      pauseDuration = raw.isParagraphEnd ? Math.max(dashPause, paragraphPauseSec) : dashPause;
    } else {
      // Explicit [pause Ns] tag
      const tagPause = raw.explicitPauseSec ?? 1.0;
      pauseDuration = raw.isParagraphEnd ? Math.max(tagPause, paragraphPauseSec) : tagPause;
    }

    const speakEndTime = startTime + speakDuration;
    const endTime = speakEndTime + pauseDuration;
    cursor = endTime;

    const token: ScriptToken = {
      index,
      kind: raw.kind,
      text: raw.text,
      paragraphIndex: raw.paragraphIndex,
      lineIndex: raw.lineIndex,
      wordNumber: raw.kind === 'word' ? wordCounter : wordCounter,
      startTime,
      speakEndTime,
      endTime,
      pauseDuration,
      isParagraphEnd: raw.isParagraphEnd,
      isLineEnd: raw.isLineEnd,
    };

    tokens.push(token);

    if (!paragraphMap.has(raw.paragraphIndex)) {
      paragraphMap.set(raw.paragraphIndex, new Map());
    }
    const lineMap = paragraphMap.get(raw.paragraphIndex)!;
    if (!lineMap.has(raw.lineIndex)) {
      lineMap.set(raw.lineIndex, []);
    }
    lineMap.get(raw.lineIndex)!.push(token);
  });

  const paragraphs: ScriptParagraph[] = Array.from(paragraphMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([pIdx, lineMap]) => ({
      index: pIdx,
      lines: Array.from(lineMap.entries())
        .sort(([a], [b]) => a - b)
        .map(([, lineTokens]) => lineTokens),
    }));

  return {
    tokens,
    paragraphs,
    wordCount,
    totalDuration: cursor,
  };
}

/** Finds the active token and phase at a given elapsed time (seconds). */
export function findTimelinePosition(timeline: ScriptTimeline, time: number): TimelinePosition {
  const { tokens, wordCount, totalDuration } = timeline;
  if (tokens.length === 0) {
    return {
      tokenIndex: -1,
      token: null,
      isPause: false,
      pauseProgress: 0,
      wordProgress: 0,
      wordsRead: 0,
      completed: false,
    };
  }

  if (time <= 0) {
    const first = tokens[0];
    return {
      tokenIndex: 0,
      token: first,
      isPause: first.kind !== 'word',
      pauseProgress: 0,
      wordProgress: 0,
      wordsRead: 0,
      completed: false,
    };
  }

  if (time >= totalDuration) {
    const last = tokens[tokens.length - 1];
    return {
      tokenIndex: tokens.length - 1,
      token: last,
      isPause: false,
      pauseProgress: 1,
      wordProgress: 1,
      wordsRead: wordCount,
      completed: true,
    };
  }

  // Binary search for token where startTime <= time < endTime
  let lo = 0;
  let hi = tokens.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tokens[mid].endTime <= time) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const token = tokens[lo];
  const isPause = time >= token.speakEndTime && token.pauseDuration > 0;
  const speakLen = Math.max(0.0001, token.speakEndTime - token.startTime);
  const wordProgress =
    token.kind === 'word' ? clamp((time - token.startTime) / speakLen, 0, 1) : 1;
  const pauseProgress = isPause
    ? clamp((time - token.speakEndTime) / Math.max(0.0001, token.pauseDuration), 0, 1)
    : 0;
  const wordsRead =
    token.kind === 'word'
      ? Math.max(0, token.wordNumber - (isPause ? 0 : 1))
      : token.wordNumber;

  return {
    tokenIndex: lo,
    token,
    isPause,
    pauseProgress,
    wordProgress,
    wordsRead,
    completed: false,
  };
}

/**
 * Preserves the exact reading position when WPM or pause settings change live.
 */
export function remapTimeOnPaceChange(
  oldTimeline: ScriptTimeline,
  newTimeline: ScriptTimeline,
  oldTime: number
): number {
  if (oldTimeline.tokens.length === 0 || newTimeline.tokens.length === 0) return 0;
  if (oldTime <= 0) return 0;
  if (oldTime >= oldTimeline.totalDuration) return newTimeline.totalDuration;

  const pos = findTimelinePosition(oldTimeline, oldTime);
  const idx = clamp(pos.tokenIndex, 0, newTimeline.tokens.length - 1);
  const oldTok = oldTimeline.tokens[idx];
  const newTok = newTimeline.tokens[idx];
  if (!oldTok || !newTok) return 0;

  const oldSpan = Math.max(0.0001, oldTok.endTime - oldTok.startTime);
  const frac = clamp((oldTime - oldTok.startTime) / oldSpan, 0, 1);
  return newTok.startTime + frac * (newTok.endTime - newTok.startTime);
}

/** Formats seconds as m:ss. */
export function formatScriptClock(sec: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

/**
 * Finds the integer WPM within [minWpm, maxWpm] whose script timeline duration
 * most closely matches `targetDurationSec`.
 */
export function findWpmForDuration(
  script: string,
  targetDurationSec: number,
  options: Omit<PaceOptions, 'wpm'>,
  minWpm = 40,
  maxWpm = 240
): number {
  const target = Math.max(1, targetDurationSec);
  const lowBound = Math.max(30, Math.round(minWpm));
  const highBound = Math.min(300, Math.round(maxWpm));

  const slowDur = buildScriptTimeline(script, { ...options, wpm: lowBound }).totalDuration;
  if (slowDur <= target) return lowBound;

  const fastDur = buildScriptTimeline(script, { ...options, wpm: highBound }).totalDuration;
  if (fastDur >= target) return highBound;

  // totalDuration decreases monotonically as wpm increases
  let lo = lowBound;
  let hi = highBound;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const dur = buildScriptTimeline(script, { ...options, wpm: mid }).totalDuration;
    if (dur > target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  const candA = lo;
  const candB = Math.max(lowBound, lo - 1);
  const diffA = Math.abs(buildScriptTimeline(script, { ...options, wpm: candA }).totalDuration - target);
  const diffB = Math.abs(buildScriptTimeline(script, { ...options, wpm: candB }).totalDuration - target);
  return diffB <= diffA ? candB : candA;
}
