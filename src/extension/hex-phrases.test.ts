import { describe, expect, it } from 'vitest';
import { HexPhrases } from './hex-phrases';

const RATE = 16_000;
const audio = (seconds: number, volume = 0) => new Float32Array(seconds * RATE).fill(volume);

describe('HexPhrases', () => {
  it('starts transcription after 600 ms of quiet and ignores clicks', () => {
    const clips: Buffer[] = [];
    const phrases = new HexPhrases(RATE, (clip) => clips.push(clip));
    phrases.push(audio(2));
    phrases.push(audio(2, 0.006));
    phrases.push(audio(0.04, 0.6));
    phrases.push(audio(1.5, 0.006));
    phrases.push(audio(0.6, 0.2));
    phrases.push(audio(0.58, 0.006));
    expect(clips).toHaveLength(0);
    phrases.push(audio(0.02, 0.006));
    expect(clips).toHaveLength(1);
    // Retain 300 ms before speech and 200 ms after, without the long pause.
    expect(clips[0]?.length).toBe(44 + 1.1 * RATE * 2);
    phrases.push(audio(4));
    phrases.finish();
    expect(clips).toHaveLength(1);
  });

  it('does not restart the pause for isolated clicks or a rise in background noise', () => {
    const clips: Buffer[] = [];
    const phrases = new HexPhrases(RATE, (clip) => clips.push(clip));
    phrases.push(audio(0.6, 0.0005));
    phrases.push(audio(0.6, 0.1));
    phrases.push(audio(0.42, 0.005));
    phrases.push(audio(0.04, 0.15));
    phrases.push(audio(0.14, 0.005));
    expect(clips).toHaveLength(1);
    phrases.push(audio(4, 0.005));
    phrases.finish();
    expect(clips).toHaveLength(1);
  });

  it('keeps soft speech that resumes just before the pause ends', () => {
    const clips: Buffer[] = [];
    const phrases = new HexPhrases(RATE, (clip) => clips.push(clip));
    phrases.push(audio(0.6, 0.0005));
    phrases.push(audio(0.6, 0.04));
    phrases.push(audio(0.58, 0.0005));
    phrases.push(audio(0.4, 0.008));
    expect(clips).toHaveLength(0);
    phrases.push(audio(0.6, 0.0005));
    expect(clips).toHaveLength(1);
    expect(clips[0]?.length).toBe(44 + 2.08 * RATE * 2);
  });

  it('keeps a breath within a phrase and flushes the last incomplete frame on stop', () => {
    const clips: Buffer[] = [];
    const phrases = new HexPhrases(RATE, (clip) => clips.push(clip));
    phrases.push(audio(0.4, 0.1));
    phrases.push(audio(0.5));
    phrases.push(audio(0.5, 0.2));
    phrases.push(audio(1));
    expect(clips).toHaveLength(1);
    expect(clips[0]?.length).toBe(44 + 1.6 * RATE * 2);
    const more = new Float32Array(4001).fill(-0.5);
    for (let i = 0; i < more.length; i += 127) phrases.push(more.subarray(i, i + 127));
    phrases.finish();
    phrases.finish();
    expect(clips).toHaveLength(2);
    const wav = clips[1]!;
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(RATE);
    expect(wav.readUInt32LE(40)).toBe((RATE * 0.3 + more.length) * 2);
    expect(wav.readInt16LE(wav.length - 2)).toBe(-16384);
  });

  it('splits long speech at a quiet moment and preserves all following samples', () => {
    const clips: Buffer[] = [];
    const phrases = new HexPhrases(RATE, (clip) => clips.push(clip));
    phrases.push(audio(22, 0.2));
    phrases.push(audio(0.02));
    phrases.push(audio(4, 0.2));
    phrases.finish();
    expect(clips.map((clip) => (clip.length - 44) / 2 / RATE)).toEqual([22.02, 4]);
  });
});
