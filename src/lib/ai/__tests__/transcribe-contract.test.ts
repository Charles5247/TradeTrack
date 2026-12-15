import { describe, expect, it } from 'vitest';
import {
  INVALID_AUDIO_MESSAGE,
  MAX_AUDIO_BYTES,
  hasAudioSignature,
  normalizeAudioMime,
  parseAudioDataUrl,
  validateAudioBytes,
} from '@/lib/ai/transcribe-contract';

function makeBytes(prefix: number[], totalLength = 32): Uint8Array {
  const out = new Uint8Array(Math.max(totalLength, prefix.length));
  out.set(prefix, 0);
  return out;
}

describe('transcribe-contract', () => {
  it('normalizes codec parameters and x-m4a aliases', () => {
    expect(normalizeAudioMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(normalizeAudioMime('audio/ogg; codecs=opus')).toBe('audio/ogg');
    expect(normalizeAudioMime('audio/x-m4a')).toBe('audio/m4a');
    expect(normalizeAudioMime('AUDIO/MP4')).toBe('audio/mp4');
    expect(normalizeAudioMime('audio/flac')).toBeNull();
    expect(normalizeAudioMime('text/plain')).toBeNull();
  });

  it('validates magic-byte headers for WebM, MP4/M4A, OGG, WAV, and MP3', () => {
    const webm = makeBytes([0x1a, 0x45, 0xdf, 0xa3, 0x9f]);
    expect(hasAudioSignature(webm, 'audio/webm')).toBe(true);
    expect(validateAudioBytes(webm, 'audio/webm;codecs=opus')).toMatchObject({
      ok: true,
      mimeType: 'audio/webm',
    });

    // MP4/M4A: 'ftyp' at offset 4..8
    const mp4 = makeBytes([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41]);
    expect(hasAudioSignature(mp4, 'audio/mp4')).toBe(true);
    expect(hasAudioSignature(mp4, 'audio/m4a')).toBe(true);
    expect(validateAudioBytes(mp4, 'audio/x-m4a')).toMatchObject({
      ok: true,
      mimeType: 'audio/m4a',
    });

    // OGG: 'OggS' at offset 0
    const ogg = makeBytes([0x4f, 0x67, 0x67, 0x53, 0x00]);
    expect(validateAudioBytes(ogg, 'audio/ogg;codecs=opus')).toMatchObject({
      ok: true,
      mimeType: 'audio/ogg',
    });

    // WAV: 'RIFF' at 0..4 and 'WAVE' at 8..12
    const wav = makeBytes([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    ]);
    expect(validateAudioBytes(wav, 'audio/wav')).toMatchObject({
      ok: true,
      mimeType: 'audio/wav',
    });

    // MP3: 'ID3' or MPEG frame sync 0xFF 0xE0+
    const mp3Id3 = makeBytes([0x49, 0x44, 0x33, 0x03]);
    const mp3Frame = makeBytes([0xff, 0xfb, 0x90, 0x00]);
    expect(validateAudioBytes(mp3Id3, 'audio/mpeg')).toMatchObject({
      ok: true,
      mimeType: 'audio/mpeg',
    });
    expect(validateAudioBytes(mp3Frame, 'audio/mpeg')).toMatchObject({
      ok: true,
      mimeType: 'audio/mpeg',
    });
  });

  it('rejects mismatched magic bytes, empty buffers, and recordings over 2 MB', () => {
    const fakeWebm = new TextEncoder().encode('not actually webm audio');
    expect(validateAudioBytes(fakeWebm, 'audio/webm')).toEqual({
      ok: false,
      code: 'INVALID_AUDIO',
      error: INVALID_AUDIO_MESSAGE,
    });

    // WAV header missing 'WAVE' at 8..12
    const brokenWav = makeBytes([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20,
    ]);
    expect(validateAudioBytes(brokenWav, 'audio/wav').ok).toBe(false);

    // Empty
    expect(validateAudioBytes(new Uint8Array(0), 'audio/webm').ok).toBe(false);

    // Over 2 MB cap
    const oversized = new Uint8Array(MAX_AUDIO_BYTES + 1);
    oversized.set([0x1a, 0x45, 0xdf, 0xa3], 0);
    expect(validateAudioBytes(oversized, 'audio/webm')).toEqual({
      ok: false,
      code: 'INVALID_AUDIO',
      error: INVALID_AUDIO_MESSAGE,
    });
  });

  it('parses valid audio data URLs including codecs parameters and rejects invalid ones', () => {
    const webmBytes = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]);
    const dataUrl = `data:audio/webm;codecs=opus;base64,${webmBytes.toString('base64')}`;
    const parsed = parseAudioDataUrl(dataUrl);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.mimeType).toBe('audio/webm');
      expect(Array.from(parsed.bytes)).toEqual(Array.from(webmBytes));
    }

    expect(parseAudioDataUrl('data:text/plain;base64,aGVsbG8=').ok).toBe(false);
    expect(parseAudioDataUrl('data:audio/webm;base64,not-valid-b64!').ok).toBe(false);
    expect(parseAudioDataUrl('https://example.com/audio.webm').ok).toBe(false);
  });
});
