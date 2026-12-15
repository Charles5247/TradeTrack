import { getDB } from '@/lib/offline/db';
import { generateId } from '@/lib/utils/id';

export const SAFE_AUDIO_CAPTURE_BYTES = 1_800_000;
export const MAX_AUDIO_DURATION_MS = 90_000;

export const VOICE_MIME_PRIORITY = [
  'audio/webm;codecs=opus',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/webm',
  'audio/ogg',
] as const;

export type VoiceLanguageHint = 'en' | 'pcm' | 'ha' | 'auto';

export interface VoiceDraftScope {
  ownerId: string;
  organizationId: string;
}

export interface OfflineVoiceDraft {
  id: string;
  createdAt: string;
  durationMs: number;
  mimeType: string;
  languageHint: VoiceLanguageHint;
  audioDataUrl: string;
}

interface StoredVoiceDraftBucket {
  id: string;
  drafts: OfflineVoiceDraft[];
}

const VOICE_DRAFT_KEY_PREFIX = 'ai-voice-drafts:';

function hasValidScope(scope: VoiceDraftScope | undefined): scope is VoiceDraftScope {
  return Boolean(
    scope &&
      typeof scope.ownerId === 'string' &&
      scope.ownerId.trim().length > 0 &&
      typeof scope.organizationId === 'string' &&
      scope.organizationId.trim().length > 0,
  );
}

function voiceDraftKey(scope: VoiceDraftScope): string {
  return `${VOICE_DRAFT_KEY_PREFIX}${encodeURIComponent(scope.organizationId)}:${encodeURIComponent(scope.ownerId)}`;
}

function isValidDraftItem(value: unknown): value is OfflineVoiceDraft {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.createdAt === 'string' &&
    typeof item.durationMs === 'number' &&
    Number.isFinite(item.durationMs) &&
    item.durationMs >= 0 &&
    typeof item.mimeType === 'string' &&
    typeof item.audioDataUrl === 'string' &&
    item.audioDataUrl.startsWith('data:')
  );
}

export async function listOfflineVoiceDrafts(scope: VoiceDraftScope): Promise<OfflineVoiceDraft[]> {
  if (typeof indexedDB === 'undefined' || !hasValidScope(scope)) return [];
  try {
    const db = await getDB();
    const raw: unknown = await db.get('app_meta', voiceDraftKey(scope));
    if (!raw || typeof raw !== 'object') return [];
    const bucket = raw as Partial<StoredVoiceDraftBucket>;
    if (!Array.isArray(bucket.drafts)) return [];
    return bucket.drafts.filter(isValidDraftItem);
  } catch {
    return [];
  }
}

export async function hasPendingOfflineVoiceDrafts(scope: VoiceDraftScope): Promise<boolean> {
  if (typeof indexedDB === 'undefined' || !hasValidScope(scope)) return false;
  try {
    const db = await getDB();
    const raw: unknown = await db.get('app_meta', voiceDraftKey(scope));
    if (raw === undefined) return false;
    const bucket = raw as Partial<StoredVoiceDraftBucket>;
    if (!Array.isArray(bucket.drafts)) return true;
    return bucket.drafts.length > 0;
  } catch {
    return false;
  }
}

export async function clearOfflineVoiceDrafts(scope?: VoiceDraftScope): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const db = await getDB();
  if (hasValidScope(scope)) {
    await db.delete('app_meta', voiceDraftKey(scope));
    return;
  }
  const keys = await db.getAllKeys('app_meta');
  const matching = keys.filter(
    (key): key is string => typeof key === 'string' && key.startsWith(VOICE_DRAFT_KEY_PREFIX),
  );
  if (matching.length === 0) return;
  const tx = db.transaction('app_meta', 'readwrite');
  const store = tx.objectStore('app_meta');
  await Promise.all([...matching.map((key) => store.delete(key)), tx.done]);
}

async function blobToDataUrl(blob: Blob, fallbackMime = 'audio/webm'): Promise<string> {
  const rawMime = blob.type || fallbackMime;
  const mime = rawMime.split(';')[0]?.trim() || fallbackMime;
  if (typeof blob.arrayBuffer === 'function') {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let base64: string;
    if (typeof Buffer !== 'undefined') {
      base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    } else {
      let binary = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      base64 = btoa(binary);
    }
    return `data:${mime};base64,${base64}`;
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read audio recording.'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read audio recording.'));
    reader.readAsDataURL(blob);
  });
}

export function dataUrlToBlob(dataUrl: string, fallbackMime = 'audio/webm'): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return new Blob([], { type: fallbackMime });
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;]+)/i.exec(header);
  const mime = mimeMatch?.[1] || fallbackMime;
  if (typeof atob === 'function') {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }
  return new Blob([Buffer.from(b64, 'base64')], { type: mime });
}

export async function saveOfflineVoiceDraft(
  scope: VoiceDraftScope,
  input: {
    blob: Blob;
    mimeType: string;
    durationMs: number;
    languageHint?: VoiceLanguageHint;
  },
): Promise<OfflineVoiceDraft> {
  if (!hasValidScope(scope)) {
    throw new Error('Cannot save offline voice draft without an active owner scope.');
  }
  const audioDataUrl = await blobToDataUrl(input.blob, input.mimeType);
  const draft: OfflineVoiceDraft = {
    id: generateId(),
    createdAt: new Date().toISOString(),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    mimeType: input.mimeType || input.blob.type || 'audio/webm',
    languageHint: input.languageHint ?? 'auto',
    audioDataUrl,
  };
  const db = await getDB();
  const key = voiceDraftKey(scope);
  const existing = await listOfflineVoiceDrafts(scope);
  const next: StoredVoiceDraftBucket = {
    id: key,
    drafts: [...existing.slice(-9), draft],
  };
  await db.put('app_meta', next);
  return draft;
}

export async function removeOfflineVoiceDraft(
  scope: VoiceDraftScope,
  draftId: string,
): Promise<void> {
  if (typeof indexedDB === 'undefined' || !hasValidScope(scope)) return;
  const db = await getDB();
  const key = voiceDraftKey(scope);
  const existing = await listOfflineVoiceDrafts(scope);
  const remaining = existing.filter((d) => d.id !== draftId);
  if (remaining.length === 0) {
    await db.delete('app_meta', key);
  } else {
    const next: StoredVoiceDraftBucket = { id: key, drafts: remaining };
    await db.put('app_meta', next);
  }
}

export function isAudioCaptureSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function pickSupportedRecordingMime(): string {
  if (typeof MediaRecorder === 'undefined') return '';
  if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const mime of VOICE_MIME_PRIORITY) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

export type AudioAutoStopReason = 'duration' | 'size';

export interface AudioCaptureResult {
  blob: Blob;
  mimeType: string;
  durationMs: number;
  autoStopReason?: AudioAutoStopReason;
}

export interface AudioCaptureSession {
  sampleLevels: (barCount?: number) => number[];
  getElapsedMs: () => number;
  pause: () => void;
  resume: () => void;
  stop: () => Promise<AudioCaptureResult>;
  cancel: () => void;
}

export interface StartAudioCaptureOptions {
  maxDurationMs?: number;
  maxBytes?: number;
  onAutoStop?: (result: AudioCaptureResult) => void;
  onError?: (error: Error) => void;
}

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

export async function startAudioCapture(
  options: StartAudioCaptureOptions = {},
): Promise<AudioCaptureSession> {
  if (!isAudioCaptureSupported()) {
    throw new Error('Voice recording is not supported in this browser.');
  }

  const maxDurationMs = options.maxDurationMs ?? MAX_AUDIO_DURATION_MS;
  const maxBytes = options.maxBytes ?? SAFE_AUDIO_CAPTURE_BYTES;

  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const preferredMime = pickSupportedRecordingMime();

  let recorder: MediaRecorder;
  try {
    recorder = preferredMime
      ? new MediaRecorder(stream, { mimeType: preferredMime })
      : new MediaRecorder(stream);
  } catch (err) {
    stream.getTracks().forEach((track) => track.stop());
    throw err instanceof Error ? err : new Error('Could not initialize audio recorder.');
  }

  const resolvedMime = recorder.mimeType || preferredMime || 'audio/webm';

  // Optional Web Audio AnalyserNode for live waveform bars.
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let frequencyBins: Uint8Array<ArrayBuffer> | null = null;
  try {
    const AudioCtx = getAudioContextConstructor();
    if (AudioCtx) {
      audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      frequencyBins = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
    }
  } catch {
    audioCtx = null;
    analyser = null;
    frequencyBins = null;
  }

  const chunks: Blob[] = [];
  let totalBytes = 0;
  let accumulatedMs = 0;
  let activeSinceMs: number | null = Date.now();
  let autoStopReason: AudioAutoStopReason | undefined;
  let cancelled = false;
  let stopped = false;
  let durationTimer: ReturnType<typeof setInterval> | null = null;

  const getElapsedMs = () => {
    const runningMs = activeSinceMs !== null ? Math.max(0, Date.now() - activeSinceMs) : 0;
    return Math.min(maxDurationMs, accumulatedMs + runningMs);
  };

  const cleanupResources = () => {
    if (durationTimer !== null) {
      clearInterval(durationTimer);
      durationTimer = null;
    }
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped track errors
      }
    });
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
      analyser = null;
      frequencyBins = null;
    }
  };

  const stopPromise = new Promise<AudioCaptureResult>((resolve, reject) => {
    recorder.ondataavailable = (event: BlobEvent) => {
      if (cancelled || !event.data || event.data.size <= 0) return;
      chunks.push(event.data);
      totalBytes += event.data.size;
      if (!stopped && totalBytes >= maxBytes) {
        autoStopReason = 'size';
        stopped = true;
        if (activeSinceMs !== null) {
          accumulatedMs += Math.max(0, Date.now() - activeSinceMs);
          activeSinceMs = null;
        }
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch {
          // Ignore stop errors when already inactive
        }
      }
    };

    recorder.onerror = () => {
      cleanupResources();
      const err = new Error('Voice recording failed.');
      options.onError?.(err);
      reject(err);
    };

function encodeMonoPcmWav(samples: Float32Array, sampleRate: number): Blob {
  const byteLength = 44 + samples.length * 2;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let pos = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    pos += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function convertWebmToWavIfPossible(
  blob: Blob,
  mimeType: string,
  maxBytes: number,
): Promise<{ blob: Blob; mimeType: string }> {
  if (!mimeType.toLowerCase().startsWith('audio/webm') || blob.size === 0) {
    return { blob, mimeType };
  }
  if (typeof window === 'undefined' || typeof blob.arrayBuffer !== 'function') {
    return { blob, mimeType };
  }
  const AudioCtx = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return { blob, mimeType };

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx();
    if (typeof ctx.decodeAudioData !== 'function') return { blob, mimeType };
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const targetRate = 12_000;
    const ratio = decoded.sampleRate / targetRate;
    const outLength = Math.max(1, Math.floor(decoded.length / ratio));
    const channels = decoded.numberOfChannels;
    const mono = new Float32Array(outLength);
    for (let i = 0; i < outLength; i += 1) {
      const srcIdx = Math.min(decoded.length - 1, Math.floor(i * ratio));
      let sum = 0;
      for (let ch = 0; ch < channels; ch += 1) {
        sum += decoded.getChannelData(ch)[srcIdx] ?? 0;
      }
      mono[i] = sum / Math.max(1, channels);
    }
    const wavBlob = encodeMonoPcmWav(mono, targetRate);
    if (wavBlob.size > 44 && wavBlob.size <= maxBytes) {
      return { blob: wavBlob, mimeType: 'audio/wav' };
    }
    return { blob, mimeType };
  } catch {
    return { blob, mimeType };
  } finally {
    if (ctx) void ctx.close().catch(() => {});
  }
}

    recorder.onstop = () => {
      const durationMs = getElapsedMs();
      cleanupResources();
      if (cancelled) {
        resolve({
          blob: new Blob([], { type: resolvedMime }),
          mimeType: resolvedMime,
          durationMs: 0,
        });
        return;
      }
      const rawBlob = new Blob(chunks, { type: resolvedMime });
      void convertWebmToWavIfPossible(rawBlob, resolvedMime, maxBytes).then(({ blob, mimeType }) => {
        const result: AudioCaptureResult = {
          blob,
          mimeType,
          durationMs,
          ...(autoStopReason ? { autoStopReason } : {}),
        };
        if (autoStopReason) {
          options.onAutoStop?.(result);
        }
        resolve(result);
      });
    };
  });

  durationTimer = setInterval(() => {
    if (!stopped && !cancelled && getElapsedMs() >= maxDurationMs) {
      autoStopReason = 'duration';
      stopped = true;
      if (activeSinceMs !== null) {
        accumulatedMs += Math.max(0, Date.now() - activeSinceMs);
        activeSinceMs = null;
      }
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // Ignore stop errors when already inactive
      }
    }
  }, 150);

  recorder.start(250);

  return {
    sampleLevels(barCount = 20): number[] {
      if (!analyser || !frequencyBins || activeSinceMs === null || stopped || cancelled) {
        return Array.from({ length: barCount }, () => 0);
      }
      analyser.getByteFrequencyData(frequencyBins);
      const binLen = frequencyBins.length;
      if (binLen === 0) return Array.from({ length: barCount }, () => 0);
      const levels: number[] = [];
      for (let i = 0; i < barCount; i += 1) {
        const binIndex = Math.min(binLen - 1, Math.floor((i * binLen) / barCount));
        levels.push(Math.min(1, Math.max(0, frequencyBins[binIndex] / 255)));
      }
      return levels;
    },
    getElapsedMs,
    pause() {
      if (stopped || cancelled || recorder.state !== 'recording') return;
      if (activeSinceMs !== null) {
        accumulatedMs += Math.max(0, Date.now() - activeSinceMs);
        activeSinceMs = null;
      }
      try {
        recorder.pause();
      } catch {
        // Some browsers do not implement pause cleanly
      }
    },
    resume() {
      if (stopped || cancelled || recorder.state !== 'paused') return;
      activeSinceMs = Date.now();
      try {
        recorder.resume();
      } catch {
        // Ignore resume failure
      }
    },
    stop() {
      if (!stopped) {
        stopped = true;
        if (activeSinceMs !== null) {
          accumulatedMs += Math.max(0, Date.now() - activeSinceMs);
          activeSinceMs = null;
        }
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {
            // If stop throws because already inactive, stopPromise may resolve via onstop
          }
        }
      }
      return stopPromise;
    },
    cancel() {
      cancelled = true;
      stopped = true;
      activeSinceMs = null;
      try {
        if (recorder.state !== 'inactive') {
          recorder.stop();
        } else {
          cleanupResources();
        }
      } catch {
        cleanupResources();
      }
    },
  };
}
