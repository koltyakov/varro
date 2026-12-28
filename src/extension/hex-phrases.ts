// Like Varro Remote, compare 20 ms frames with the quietest recent room noise.
// Use Hex's native sample rate so that the only conversion is to mono PCM WAV.
const FRAMES_PER_SECOND = 50;
const LEAD = 15;
const TAIL = 10;
const PAUSE = 30; // 600 ms leaves time for Hex to transcribe before the next phrase.
const MAX_FRAMES = 25 * FRAMES_PER_SECOND;
const MIN_VOICE = 5;

export class HexPhrases {
  private readonly frameSize: number;
  private readonly samples: Float32Array;
  private readonly levels = new Float32Array(MAX_FRAMES);
  private readonly room: number[] = [];
  private length = 0;
  private voiceEnd = 0;
  private speechLevel = 0;
  private burst = 0;

  constructor(
    private readonly rate: number,
    private readonly emit: (wav: Buffer<ArrayBuffer>) => void
  ) {
    if (!Number.isInteger(rate) || rate < 8000 || rate > 192000)
      throw new Error('Unsupported Hex microphone sample rate.');
    this.frameSize = Math.round(rate / FRAMES_PER_SECOND);
    this.samples = new Float32Array(MAX_FRAMES * this.frameSize);
  }

  push(chunk: Float32Array): void {
    for (let offset = 0; offset < chunk.length;) {
      const count = Math.min(
        this.frameSize - (this.length % this.frameSize),
        chunk.length - offset
      );
      this.samples.set(chunk.subarray(offset, offset + count), this.length);
      this.length += count;
      offset += count;
      if (this.length % this.frameSize === 0) this.frame();
    }
  }

  finish(): void {
    if (this.voiceEnd) this.settle(this.length);
  }

  private frame(): void {
    let energy = 0;
    for (let i = this.length - this.frameSize; i < this.length; i++) {
      const sample = this.samples[i]!;
      energy += sample * sample;
    }
    const level = Math.sqrt(energy / this.frameSize);
    const frames = this.length / this.frameSize;
    this.levels[frames - 1] = level;
    // Ignore zero-filled buffers while the microphone opens. A click alone
    // shouldn't start a phrase, and a breath shouldn't end one.
    if (level > 0.0001) this.room.push(level);
    if (this.room.length > 3 * FRAMES_PER_SECOND) this.room.shift();
    // A low hum after loud speech can exceed the old room threshold for three
    // seconds. Compare with recent speech too, capping the influence of peaks.
    const roomThreshold = Math.min(0.02, Math.max(0.003, Math.min(...this.room) * 3));
    const voice = level > Math.max(roomThreshold, this.speechLevel * 0.08);
    this.burst = Math.min(MIN_VOICE, Math.max(0, this.burst + (voice ? 1 : -1)));
    // After a gap, require speech again before moving the boundary past a click.
    const continuing = this.voiceEnd > 0 && frames - this.voiceEnd <= TAIL;
    if (voice && (continuing || this.burst >= MIN_VOICE)) {
      this.voiceEnd = frames;
      this.speechLevel += (Math.min(level, 0.1) - this.speechLevel) * 0.1;
    }
    if (!this.voiceEnd) this.drop(frames - LEAD - this.burst);
    else if (frames - this.voiceEnd >= PAUSE && !this.burst) {
      // The pause is a fresher sample of the room than the previous phrase.
      if (this.room.length > PAUSE) this.room.splice(0, this.room.length - PAUSE);
      this.settle((this.voiceEnd + TAIL) * this.frameSize);
    } else if (frames === MAX_FRAMES) {
      // Bound uninterrupted speech, carrying the audio after the cut forward.
      let cut = frames - 1;
      for (let i = frames - 5 * FRAMES_PER_SECOND; i < frames; i++) {
        if (this.levels[i]! < this.levels[cut]!) cut = i;
      }
      this.settle((cut + 1) * this.frameSize);
    }
  }

  private drop(frames: number): void {
    if (frames <= 0) return;
    const count = frames * this.frameSize;
    this.samples.copyWithin(0, count, this.length);
    this.levels.copyWithin(0, frames, this.length / this.frameSize);
    this.length -= count;
    this.voiceEnd = Math.max(0, this.voiceEnd - frames);
  }

  private settle(count: number): void {
    const wav = Buffer.alloc(44 + count * 2);
    wav.write('RIFF');
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(this.rate, 24);
    wav.writeUInt32LE(this.rate * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(count * 2, 40);
    for (let i = 0; i < count; i++) {
      const sample = Math.round(this.samples[i]! * 32768);
      wav.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), 44 + i * 2);
    }
    this.emit(wav);
    this.burst = 0;
    this.speechLevel = 0;
    if (count === this.length) {
      this.length = 0;
      this.voiceEnd = 0;
      return;
    }
    this.drop(count / this.frameSize);
    if (!this.voiceEnd) this.drop(this.length / this.frameSize - LEAD);
  }
}
