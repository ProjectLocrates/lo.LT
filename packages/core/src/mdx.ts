// Vocal removal with a model, without Python: the song is cut into overlapping chunks, each chunk
// becomes a spectrogram, the model turns the spectrogram into the instrumental's, and the chunks are
// turned back into sound and blended where they overlap.
//
// Two kinds of model do it. MDX-Net draws the instrumental's spectrogram itself; its settings are
// those of audio-separator (mdx_model_data.json) with audio-separator's defaults: 256-frame
// segments, a quarter overlap. Spleeter, much lighter, says how loud the voice is at each spot of
// the spectrogram, and the song is turned down there by as much.
//
// Chunks are made in any order, so a song can play without its singer from the spot being heard
// while the rest of it is still being made.
import { createFft } from "./fft";
import type { KaraokeVoices } from "./karaoke";

const HOP = 1024;
/** Peaks above this are turned down before the model, as audio-separator does. */
const MAX_PEAK = 0.9;
const OVERLAP = 0.25;

/** numpy.hanning: symmetric, zero at both ends. Blends overlapping chunks. */
const blendWindow = (length: number) =>
  Float64Array.from({ length }, (_, n) =>
    length === 1 ? 1 : 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (length - 1)),
  );

/** A sample of a chunk, mirrored at both ends as torch.stft(center=True) pads it. */
const mirrored = (x: Float32Array, i: number) =>
  x[i < 0 ? -i : i >= x.length ? 2 * x.length - 2 - i : i] as number;

/** Turns chunks of `frames` frames into spectrograms and back, `size` samples to a frame. */
function createStft(size: number, frames: number) {
  /** A chunk's first and last samples, which are poor. */
  const trim = size / 2;
  /** Samples per chunk. */
  const chunk = HOP * (frames - 1);
  /** A periodic Hann window, as torch.hann_window. */
  const hann = Float64Array.from(
    { length: size },
    (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / size),
  );
  /** How much the inverse's overlapping windows add up to at each sample, to divide out. */
  const envelope = new Float64Array(size + chunk);
  for (let t = 0; t < frames; t++)
    for (let n = 0; n < size; n++) {
      const at = t * HOP + n;
      envelope[at] = (envelope[at] as number) + (hann[n] as number) ** 2;
    }
  const fft = createFft(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);

  return {
    size,
    frames,
    trim,
    chunk,
    blend: blendWindow(chunk),

    /**
     * The spectrogram of a stereo chunk, in the frequency bins `from` up to `to`: left real, left
     * imaginary, right real, right imaginary, each `to` by `frames`. Both channels go through one
     * complex FFT, left as the real part and right as the imaginary, and are pulled apart after.
     */
    spectrogram(left: Float32Array, right: Float32Array, from: number, to: number): Float32Array {
      const plane = to * frames;
      const out = new Float32Array(4 * plane);
      for (let t = 0; t < frames; t++) {
        const start = t * HOP - trim;
        for (let n = 0; n < size; n++) {
          const w = hann[n] as number;
          re[n] = mirrored(left, start + n) * w;
          im[n] = mirrored(right, start + n) * w;
        }
        fft.forward(re, im);
        for (let f = from; f < to; f++) {
          const g = f === 0 ? 0 : size - f;
          const zr = re[f] as number;
          const zi = im[f] as number;
          const cr = re[g] as number;
          const ci = im[g] as number;
          const at = f * frames + t;
          out[at] = (zr + cr) / 2; // left, real
          out[plane + at] = (zi - ci) / 2; // left, imaginary
          out[2 * plane + at] = (zi + ci) / 2; // right, real
          out[3 * plane + at] = (cr - zr) / 2; // right, imaginary
        }
      }
      return out;
    },

    /** The sound of a spectrogram times `scale`, a chunk per channel: torch.istft(center=True). */
    sound(spec: Float32Array, scale: number): [Float32Array, Float32Array] {
      const plane = spec.length / 4;
      const bins = plane / frames;
      const left = new Float64Array(size + chunk);
      const right = new Float64Array(size + chunk);
      for (let t = 0; t < frames; t++) {
        re.fill(0);
        im.fill(0);
        for (let f = 0; f < bins; f++) {
          const at = f * frames + t;
          const lr = spec[at] as number;
          // A real signal's lowest bin has no imaginary part: the inverse ignores it.
          const li = f === 0 ? 0 : (spec[plane + at] as number);
          const rr = spec[2 * plane + at] as number;
          const ri = f === 0 ? 0 : (spec[3 * plane + at] as number);
          re[f] = lr - ri;
          im[f] = li + rr;
          if (f > 0) {
            re[size - f] = lr + ri;
            im[size - f] = rr - li;
          }
        }
        fft.inverse(re, im);
        for (let n = 0; n < size; n++) {
          const w = hann[n] as number;
          left[t * HOP + n] = (left[t * HOP + n] as number) + (re[n] as number) * w;
          right[t * HOP + n] = (right[t * HOP + n] as number) + (im[n] as number) * w;
        }
      }
      const outL = new Float32Array(chunk);
      const outR = new Float32Array(chunk);
      for (let i = 0; i < chunk; i++) {
        const e = scale / (envelope[i + trim] as number);
        outL[i] = (left[i + trim] as number) * e;
        outR[i] = (right[i + trim] as number) * e;
      }
      return [outL, outR];
    },
  };
}

type Model = {
  readonly stft: ReturnType<typeof createStft>;
  /** The model's input and output. */
  readonly shape: readonly number[];
  /** The frequency bins of the spectrogram it works on. */
  readonly bins: readonly [from: number, to: number];
  /** The model's input for the song's spectrogram. */
  readonly input: (song: Float32Array) => Float32Array;
  /** The instrumental's spectrogram, from the song's and the model's answer. */
  readonly output: (song: Float32Array, answer: Float32Array) => Float32Array;
  /** What the instrumental is turned up by. */
  readonly level: number;
};

const mdxStft = createStft(5120, 256);

/** [batch 1][left and right, real and imaginary][bins][frames], in and out. */
const mdxNet = (bins: number, level: number): Model => ({
  stft: mdxStft,
  shape: [1, 4, bins, mdxStft.frames],
  // audio-separator zeroes the three lowest bins.
  bins: [3, bins],
  input: (song) => song,
  output: (_, answer) => answer,
  level,
});

/** Loudness in, the voice's loudness out: [left and right][1][frames][bins]. */
function spleeter(): Model {
  const stft = createStft(4096, 512);
  const { frames } = stft;
  /** It sees pitches up to 11 kHz. */
  const seen = 1024;
  const all = stft.size / 2 + 1;
  const plane = all * frames;
  const loudness = (song: Float32Array, side: number, at: number) =>
    Math.hypot(song[2 * side * plane + at] as number, song[(2 * side + 1) * plane + at] as number);
  return {
    stft,
    shape: [2, 1, frames, seen],
    bins: [0, all],
    input(song) {
      const out = new Float32Array(2 * frames * seen);
      let i = 0;
      for (let side = 0; side < 2; side++)
        for (let t = 0; t < frames; t++)
          for (let f = 0; f < seen; f++) out[i++] = loudness(song, side, f * frames + t);
      return out;
    },
    output(song, voice) {
      const out = new Float32Array(song.length);
      let i = 0;
      for (let side = 0; side < 2; side++)
        for (let t = 0; t < frames; t++) {
          let sum = 0;
          for (let f = 0; f < all; f++) {
            const at = f * frames + t;
            // Above what the model sees, as much is kept as was on average below.
            let kept = sum / seen;
            if (f < seen) {
              const loud = loudness(song, side, at);
              const sung = voice[i++] as number;
              kept = loud > 0 ? Math.max(0, 1 - sung / loud) : 1;
              sum += kept;
            }
            for (const part of [2 * side * plane, (2 * side + 1) * plane])
              out[part + at] = (song[part + at] as number) * kept;
          }
        }
      return out;
    },
    level: 1,
  };
}

const MODELS: Readonly<Record<KaraokeVoices, Model>> = {
  /** Sees all frequency bins but the top one. */
  all: mdxNet(2560, 1),
  /** Sees them up to 17.6 kHz, and answers a little too quietly. */
  lead: mdxNet(2048, 1.065),
  light: spleeter(),
};

/** From one chunk to the next, in samples. */
const stepOf = ({ stft }: Model) => Math.floor((1 - OVERLAP) * stft.chunk);
/**
 * The widest step for MDX-Net: chunks overlap only where their edges are poor. A song takes a
 * quarter less work this way, for seams that are blended over a tenth of a second instead of a
 * second and a half.
 */
export const WIDE_STEP = mdxStft.chunk - 2 * mdxStft.trim;

/** Stereo sound, the first sample of which is sample `from` of the song. */
export type Stretch = {
  readonly from: number;
  readonly left: Float32Array;
  readonly right: Float32Array;
};

/** A part of a song and the whole of it are read apart, and may be off by this many samples. */
const MAX_LAG = 1000;
const LAG_WINDOW = 4096;

/** How many samples later than `part` says its sound is found in `whole`. */
function lagOf(part: Stretch, whole: Stretch): number {
  // Compared where the part is loudest: silence fits anywhere.
  let loudest = 0;
  let spot = -1;
  const end = Math.min(part.left.length, whole.left.length - part.from - MAX_LAG) - LAG_WINDOW;
  for (let at = Math.max(0, MAX_LAG - part.from); at <= end; at += LAG_WINDOW) {
    let energy = 0;
    for (let i = 0; i < LAG_WINDOW; i += 4) energy += (part.left[at + i] as number) ** 2;
    if (energy <= loudest) continue;
    loudest = energy;
    spot = at;
  }
  if (spot < 0) return 0;
  let best = 0;
  let least = Number.POSITIVE_INFINITY;
  for (let lag = -MAX_LAG; lag <= MAX_LAG; lag++) {
    let error = 0;
    for (let i = 0; i < LAG_WINDOW && error < least; i++)
      error +=
        ((part.left[spot + i] as number) - (whole.left[part.from + spot + lag + i] as number)) ** 2;
    if (error >= least) continue;
    least = error;
    best = lag;
  }
  return best;
}

/** A channel moved `lag` samples later, or earlier when it is below 0. */
function shifted(channel: Float32Array, lag: number): Float32Array {
  const out = new Float32Array(channel.length);
  if (lag >= 0) out.set(channel.subarray(0, channel.length - lag), lag);
  else out.set(channel.subarray(-lag));
  return out;
}

/** Where a song is when the next chunk is started on, and how fast chunks are made. */
export type Listening = {
  /** The sample heard. */
  at: number;
  /** The song moves on from there while chunks are made. */
  playing: boolean;
  /** How many samples of the song pass while a chunk is made. */
  pace: number;
};

/**
 * One song's instrumental, without `voices`, made a chunk at a time and in any order, `step` samples
 * apart. For each chunk: `next` picks it, `draw` gives the model's input, and `keep` takes the
 * model's answer.
 */
export function createSeparation(voices: KaraokeVoices = "all", step = stepOf(MODELS[voices])) {
  const { stft, shape, bins, input, output, level } = MODELS[voices];
  const { trim } = stft;
  /** Samples per chunk, and those of them that aren't poor. */
  const size = stft.chunk;
  const good = size - 2 * trim;
  /** How many chunks a song of `samples` samples is cut into: those that start before its end. */
  const chunksOf = (samples: number) => Math.ceil((samples + trim) / step);
  /** The first sample of a chunk in the song. The first one starts in the silence before it. */
  const startOf = (chunk: number) => chunk * step - trim;
  let song: Stretch = { from: 0, left: new Float32Array(0), right: new Float32Array(0) };
  /** The song's length, or null while only a part of the song is here. */
  let length: number | null = null;
  /** Turns the song down to MAX_PEAK for the model. Its answers are turned back up. */
  let gain = 1;
  /** How many samples later the song's sound is than where the first part of it said. */
  let moved = 0;
  /**
   * The spectrogram of each chunk the model works on, and the gain and the place it was drawn with:
   * both may change before the answer comes.
   */
  const drawn = new Map<number, { spec: Float32Array; gain: number; moved: number }>();
  const made = new Map<number, readonly [Float32Array, Float32Array]>();

  const last = () => (length === null ? Number.POSITIVE_INFINITY : chunksOf(length) - 1);
  /** Where a chunk ends. The song's last ones end with the silence audio-separator adds to it. */
  const endOf = (chunk: number) => {
    const end = startOf(chunk) + size;
    return length === null ? end : Math.min(end, length + good + trim - (length % good));
  };
  /** The chunk's sound is here: all of it, up to the song's own start and end. */
  const heard = (chunk: number) =>
    (song.from === 0 || startOf(chunk) >= song.from) &&
    (length !== null || startOf(chunk) + size <= song.from + song.left.length);

  /** The chunks made so far, blended where they overlap, from sample `from` up to `to`. */
  function blended(from: number, to: number): Stretch {
    const left = new Float32Array(to - from);
    const right = new Float32Array(to - from);
    const weight = new Float32Array(to - from);
    const first = Math.max(0, Math.floor((from + trim - size) / step));
    for (let chunk = first; startOf(chunk) < to; chunk++) {
      const parts = made.get(chunk);
      if (!parts) continue;
      const start = startOf(chunk);
      const end = endOf(chunk);
      const window = end - start === size ? stft.blend : blendWindow(end - start);
      for (let s = Math.max(from, start); s < Math.min(to, end); s++) {
        const w = window[s - start] as number;
        const at = s - from;
        left[at] = (left[at] as number) + (parts[0][s - start] as number) * w;
        right[at] = (right[at] as number) + (parts[1][s - start] as number) * w;
        weight[at] = (weight[at] as number) + w;
      }
    }
    for (let i = 0; i < weight.length; i++) {
      const w = weight[i] as number;
      if (w === 0) continue;
      left[i] = (left[i] as number) / w;
      right[i] = (right[i] as number) / w;
    }
    return { from, left, right };
  }

  /** What can play because a chunk is made, blended with the chunks made beside it. */
  function stretch(chunk: number): Stretch {
    const start = startOf(chunk);
    const end = endOf(chunk);
    // A chunk's edges are poor where no other chunk covers them.
    const from = chunk === 0 || made.has(chunk - 1) ? start : start + trim;
    const to = chunk === last() || made.has(chunk + 1) ? end : end - trim;
    return blended(Math.max(0, from), Math.min(length ?? to, to));
  }

  /** The last chunk whose sound may be here. */
  const top = () => Math.min(last(), Math.floor((song.from + song.left.length + trim) / step));
  /**
   * The chunk heard at sample `at`. Of the two over a spot, the later one: it has more of what
   * comes next. It starts trim samples before `at`, since a chunk's first samples are poor.
   */
  const hereOf = (at: number) => Math.min(top(), Math.max(0, Math.floor(at / step)));

  /**
   * The first of the `wanted` chunks from which on each is made before the song gets there, one
   * after the other. A computer slower than the song gets a chunk further on: the singer leaves
   * later, but doesn't come back between chunks. Null when there is no such chunk.
   */
  function inTime(
    { at, playing, pace }: Listening,
    wanted: (chunk: number) => boolean,
  ): number | null {
    let first: number | null = null;
    /** How many samples from now the chunks after must be started on. */
    let start = Number.POSITIVE_INFINITY;
    for (let chunk = top(); chunk >= hereOf(at); chunk--) {
      if (!wanted(chunk)) continue;
      const from = chunk * step - at;
      // The first chunk may come while the song is in it: some of it is still ahead.
      if (start < pace || (playing && from + step <= pace)) break;
      first = chunk;
      start = Math.min(from, start) - pace;
    }
    return first;
  }

  return {
    /** The model's input and output. */
    shape,

    /**
     * The song's sound, or the part of it that is here so far. `whole` says that it is all of it.
     * Chunks already made stay, moved to where the whole song has their sound. Gives back how many
     * samples later that is.
     */
    hear(part: Stretch, whole: boolean): number {
      const lag = whole && song.left.length > 0 ? lagOf(song, part) : 0;
      moved += lag;
      if (lag !== 0)
        for (const [chunk, [left, right]] of made)
          made.set(chunk, [shifted(left, lag), shifted(right, lag)]);
      song = part;
      length = whole ? part.left.length : null;
      let peak = 0;
      for (const channel of [part.left, part.right])
        for (const x of channel) peak = Math.max(peak, Math.abs(x));
      gain = peak > MAX_PEAK ? MAX_PEAK / peak : 1;
      return lag;
    },

    /**
     * The chunk to make now for someone listening: the first one from which on all the rest is made
     * before it is heard, as long as it starts within `reach` samples. When `reach` has no end,
     * what was skipped follows. Null when there is none, or its sound isn't here. `besides` is a
     * chunk already on its way.
     */
    next(listening: Listening, reach = Number.POSITIVE_INFINITY, besides?: number): number | null {
      const wanted = (chunk: number) => chunk !== besides && !made.has(chunk) && heard(chunk);
      const chunk = inTime(listening, wanted);
      if (chunk !== null && startOf(chunk) < listening.at + reach) return chunk;
      if (chunk === null && reach === Number.POSITIVE_INFINITY)
        for (let skipped = 0; skipped <= top(); skipped++) if (wanted(skipped)) return skipped;
      return null;
    },

    /** The song's last chunk, or null while its end isn't here. */
    get last(): number | null {
      return length === null ? null : last();
    },

    /** The sample from which the song plays to its end without its singer, or null for none. */
    clearFrom(listening: Listening): number | null {
      let chunk = inTime(listening, (c) => !made.has(c) && heard(c)) ?? top() + 1;
      while (chunk > hereOf(listening.at) && made.has(chunk - 1)) chunk--;
      return chunk > top() ? null : Math.max(0, chunk * step);
    },

    /** The model's input for a chunk. */
    draw(chunk: number): Float32Array {
      const start = startOf(chunk);
      const cut = (channel: Float32Array) => {
        const out = new Float32Array(size);
        const from = Math.max(start, song.from);
        const to = Math.min(start + size, song.from + channel.length);
        for (let s = from; s < to; s++) out[s - start] = (channel[s - song.from] as number) * gain;
        return out;
      };
      const spec = stft.spectrogram(cut(song.left), cut(song.right), ...bins);
      drawn.set(chunk, { spec, gain, moved });
      return input(spec);
    },

    /** Take the model's answer for a chunk. Gives back what can play because of it. */
    keep(chunk: number, answer: Float32Array): Stretch {
      const from = drawn.get(chunk);
      if (!from) throw new Error(`Chunk ${chunk} was not drawn`);
      drawn.delete(chunk);
      const [left, right] = stft.sound(output(from.spec, answer), level / from.gain);
      const lag = moved - from.moved;
      made.set(chunk, lag === 0 ? [left, right] : [shifted(left, lag), shifted(right, lag)]);
      return stretch(chunk);
    },

    /** What can play so far: a stretch for each chunk made. */
    playable: (): Stretch[] => [...made.keys()].map(stretch),

    /** Every chunk of the whole song is made. */
    get done(): boolean {
      return length !== null && made.size === chunksOf(length);
    },

    blended,
  };
}

export type Separation = ReturnType<typeof createSeparation>;

/** The sound three chunks need for someone listening at sample `at`: over ten seconds of music. */
export function soundFor(at: number, voices: KaraokeVoices): readonly [from: number, to: number] {
  const model = MODELS[voices];
  const step = stepOf(model);
  const { trim, chunk } = model.stft;
  return [Math.max(0, at - step - trim), at + 2 * step + chunk];
}
