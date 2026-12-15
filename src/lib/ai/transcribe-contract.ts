import { z } from 'zod';
import type { SupportedAudioMime } from '@/lib/ai/types';
import type { LanguageCode } from '@/lib/ai/harness/types';

export const MAX_AUDIO_BYTES = 2_000_000;
export const MAX_AUDIO_DATA_URL_LENGTH = 3_000_000;
export const INVALID_AUDIO_MESSAGE = 'Choose a supported voice recording under 2 MB.';

export const SUPPORTED_AUDIO_MIMES = [
  'audio/webm',
  'audio/mp4',
  'audio/m4a',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
] as const satisfies readonly SupportedAudioMime[];

export const audioLanguageHintSchema = z.enum(['en', 'pcm', 'ha', 'auto']).default('auto');
export type AudioLanguageHint = z.infer<typeof audioLanguageHintSchema>;

// Compile-time check that AudioLanguageHint stays aligned with harness LanguageCode.
type _EnsureLanguageCodeParity = AudioLanguageHint extends LanguageCode ? true : never;
const _languageParity: _EnsureLanguageCodeParity = true;
void _languageParity;

export const detectedAudioLanguageSchema = z.enum(['en', 'pcm', 'ha', 'mixed', 'unknown']);
export type DetectedAudioLanguage = z.infer<typeof detectedAudioLanguageSchema>;

export const transcribeJsonRequestSchema = z
  .object({
    audioDataUrl: z.string().min(1).max(MAX_AUDIO_DATA_URL_LENGTH),
    languageHint: audioLanguageHintSchema.optional(),
  })
  .strict();

export const transcribeResponseSchema = z
  .object({
    transcript: z.string().max(20_000),
    detectedLanguage: detectedAudioLanguageSchema,
    durationMs: z.number().int().nonnegative(),
    empty: z.boolean(),
  })
  .strict();

export type TranscribeResponse = z.infer<typeof transcribeResponseSchema>;

const SUPPORTED_SET = new Set<string>(SUPPORTED_AUDIO_MIMES);

export function normalizeAudioMime(rawMime: string): SupportedAudioMime | null {
  if (typeof rawMime !== 'string') return null;
  const base = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base) return null;
  const normalized = base === 'audio/x-m4a' ? 'audio/m4a' : base;
  return SUPPORTED_SET.has(normalized) ? (normalized as SupportedAudioMime) : null;
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function hasAudioSignature(bytes: Uint8Array, mime: SupportedAudioMime): boolean {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;
  switch (mime) {
    case 'audio/webm':
      return (
        bytes.length >= 4 &&
        bytes[0] === 0x1a &&
        bytes[1] === 0x45 &&
        bytes[2] === 0xdf &&
        bytes[3] === 0xa3
      );
    case 'audio/mp4':
    case 'audio/m4a':
      return bytes.length >= 8 && readAscii(bytes, 4, 8) === 'ftyp';
    case 'audio/ogg':
      return bytes.length >= 4 && readAscii(bytes, 0, 4) === 'OggS';
    case 'audio/wav':
      return (
        bytes.length >= 12 &&
        readAscii(bytes, 0, 4) === 'RIFF' &&
        readAscii(bytes, 8, 12) === 'WAVE'
      );
    case 'audio/mpeg':
      return (
        (bytes.length >= 3 && readAscii(bytes, 0, 3) === 'ID3') ||
        (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
      );
    default:
      return false;
  }
}

export type AudioValidationResult =
  | { ok: true; mimeType: SupportedAudioMime; bytes: Uint8Array }
  | { ok: false; code: 'INVALID_AUDIO'; error: string };

export function validateAudioBytes(bytes: Uint8Array, rawMime: string): AudioValidationResult {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > MAX_AUDIO_BYTES) {
    return { ok: false, code: 'INVALID_AUDIO', error: INVALID_AUDIO_MESSAGE };
  }
  const mimeType = normalizeAudioMime(rawMime);
  if (!mimeType || !hasAudioSignature(bytes, mimeType)) {
    return { ok: false, code: 'INVALID_AUDIO', error: INVALID_AUDIO_MESSAGE };
  }
  return { ok: true, mimeType, bytes };
}

const AUDIO_DATA_URL_RE =
  /^data:([a-z]+\/[a-z0-9.+-]+(?:\s*;\s*[a-z0-9.+-]+=[a-z0-9.+_-]+)*);base64,([A-Za-z0-9+/]+={0,2})$/i;

function decodeBase64(b64: string): Uint8Array | null {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0 || buf.toString('base64') !== b64) return null;
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof atob === 'function') {
    try {
      const binary = atob(b64);
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        out[i] = binary.charCodeAt(i);
      }
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseAudioDataUrl(dataUrl: string): AudioValidationResult {
  if (typeof dataUrl !== 'string' || dataUrl.length === 0 || dataUrl.length > MAX_AUDIO_DATA_URL_LENGTH) {
    return { ok: false, code: 'INVALID_AUDIO', error: INVALID_AUDIO_MESSAGE };
  }
  const match = AUDIO_DATA_URL_RE.exec(dataUrl);
  if (!match) {
    return { ok: false, code: 'INVALID_AUDIO', error: INVALID_AUDIO_MESSAGE };
  }
  const bytes = decodeBase64(match[2]);
  if (!bytes) {
    return { ok: false, code: 'INVALID_AUDIO', error: INVALID_AUDIO_MESSAGE };
  }
  return validateAudioBytes(bytes, match[1]);
}
