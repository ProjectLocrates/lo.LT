// Karaoke: songs played without the singer, or with less of them. The page takes the singer out on
// the computer's graphics card with a model (mdx.ts) while the song plays, and the server keeps the
// models and the instrumentals made.
// Nothing is downloaded until the owner asks for a model.
import type { Track, TrackId } from "./types";

/**
 * The voices karaoke takes out: all of them, or the lead singer's, which keeps the backing vocals.
 * `light` takes out all of them too, less cleanly, with a model small enough for a slow processor.
 */
export const KARAOKE_VOICES = ["all", "lead", "light"] as const;
export type KaraokeVoices = (typeof KARAOKE_VOICES)[number];

/** The model for each, and its size. */
export const KARAOKE_MODELS: Readonly<Record<KaraokeVoices, { mb: number }>> = {
  all: { mb: 56 },
  lead: { mb: 53 },
  light: { mb: 20 },
};
/** The models hear and give back sound at this rate. */
export const KARAOKE_SAMPLE_RATE = 44_100;

/** Where a model is: not downloaded, on its way, ready to use, or failed to download. */
export type KaraokeModel =
  | { state: "missing" }
  | { state: "downloading"; percent: number }
  | { state: "ready" }
  | { state: "failed"; reason: string };

/** GET /api/karaoke: each model, the instrumentals made with it, and the space those take. */
export type KaraokeSetup = Record<
  KaraokeVoices,
  { model: KaraokeModel; songs: number; bytes: number }
>;

/** GET /api/karaoke/made: an instrumental made so far, the newest first. */
export type KaraokeMade = {
  id: TrackId;
  /** The voices that were taken out. */
  voices: KaraokeVoices;
  /** The song it was made from, or null for one made before Looptone kept song names. */
  track: Track | null;
  bytes: number;
  /** When it was made, in ms since 1970. */
  madeAt: number;
};

/** GET /api/karaoke/songs?ids=…: for each song asked about, the voices it was already made without. */
export type KaraokeSongs = Record<string, KaraokeVoices[]>;

/**
 * What karaoke takes out when `wanted` was asked for, the most wanted first: the first whose model
 * is here, or any other that is.
 */
export function karaokeVoices(
  setup: KaraokeSetup | null,
  ...wanted: KaraokeVoices[]
): KaraokeVoices | null {
  const ready = (voices: KaraokeVoices) => setup?.[voices].model.state === "ready";
  return [...wanted, ...KARAOKE_VOICES].find(ready) ?? null;
}
