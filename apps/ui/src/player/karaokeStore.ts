import {
  type KaraokeMade,
  type KaraokeSetup,
  type KaraokeVoices,
  karaokeVoices,
  type Track,
  type TrackId,
} from "@looptone/core";
import { useEffect, useSyncExternalStore } from "react";
import {
  deleteKaraokeModel,
  deleteKaraokeSong,
  deleteKaraokeSongs,
  getKaraokeSetup,
  getKaraokeSongs,
  postKaraokeModel,
  putKaraokeSong,
} from "../api";
import { karaokeEngine, karaokeUnsupported, Live, type Spot } from "../karaoke/live";
import type { Engine } from "../karaoke/worker";

// Karaoke's setup, the song it is on for, and how loud its singer is, shared by the player bar,
// Settings › Karaoke and the sound engine. Once turned on, karaoke goes along from song to song
// until it is turned off. The singer is taken out live (karaoke/live.ts), and the server keeps the
// finished instrumental, which plays by itself the next time. The server is asked again every
// second while the model downloads, and not at all otherwise.

const POLL_MS = 1000;
/** A song made ready because the mouse was over the button is dropped after this long. */
const READY_MS = 20_000;
/** The singer leaves "in a moment" when it is no later than this, in seconds. */
const MOMENT_S = 10;
const SINGER_KEY = "looptone.karaoke.singer";
const VOICES_KEY = "looptone.karaoke.voices";

export type KaraokeState = {
  /** The song playing while karaoke is on, or null when it is off. Never stored: a reload turns it off. */
  on: TrackId | null;
  /** Null until the server answers, and when it can't be reached. */
  setup: KaraokeSetup | null;
  /** Why this browser can't take singers out, or null when it can (or isn't asked yet). */
  unsupported: string | null;
  /** What takes singers out here, or null while the browser isn't asked yet. */
  engine: Engine | null;
  /** The voices to take out, once their model is here. */
  voices: KaraokeVoices;
  /** How loud the singer is, from 0 for not at all to 1 for as in the song. */
  singer: number;
  /** The singer is being taken out for the first time, so the song still plays as it is. */
  starting: boolean;
  /** This song starts once the last one is finished and kept. */
  waiting: boolean;
  /**
   * The second at which the singer leaves the song, on a computer slower than the song. Null when
   * the song ends before that, undefined when it is only a moment.
   */
  leavesAt: number | null | undefined;
  /** Why the singer can't be taken out of this song. */
  failed: string | null;
};

function loadSinger(): number {
  const level = Number(localStorage.getItem(SINGER_KEY));
  return level >= 0 && level <= 1 ? level : 0;
}

let state: KaraokeState = {
  on: null,
  setup: null,
  unsupported: null,
  engine: null,
  voices: localStorage.getItem(VOICES_KEY) === "lead" ? "lead" : "all",
  singer: loadSinger(),
  starting: false,
  waiting: false,
  leavesAt: undefined,
  failed: null,
};
/** A song, and the voices the server has it without: null until it answers. */
type Song = { track: Track; saved: ReadonlySet<KaraokeVoices> | null };
/** The song karaoke is on for or is made ready for. */
let song: Song | null = null;
/** The song after it, looked up early so that its instrumental plays from the first second. */
let next: Song | null = null;
let upNext: Track | null = null;
/** Takes the singer out of that song. Null when the server's instrumental does. */
let live: Live | null = null;
/** The one whose instrumental is still to come and be kept. */
let making: Live | null = null;
/** A song that was heard, and is still being made to be saved for the next time. */
let finishing: Live | null = null;
let spot: () => Spot & { duration: number } = () => ({ seconds: 0, playing: false, duration: 0 });
let loaded = false;
let pollTimer = 0;
let readyTimer = 0;
const listeners = new Set<() => void>();

function set(change: Partial<KaraokeState>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
  schedule();
}

/** Ask again in a second while a model downloads. */
function schedule(): void {
  window.clearTimeout(pollTimer);
  const { setup } = state;
  if (![setup?.all, setup?.lead].some((part) => part?.model.state === "downloading")) return;
  pollTimer = window.setTimeout(refreshSetup, POLL_MS);
}

function hearSetup(setup: KaraokeSetup | null): void {
  set({ setup });
  // Turned on for a model that never came: it must not start by itself some other day.
  if (setup?.all.model.state === "failed" && !karaokeVoices(setup, state.voices))
    setKaraokeOn(null);
  // Karaoke may have been turned on while the model was still on its way.
  run();
}

export function refreshSetup(): void {
  loaded = true;
  getKaraokeSetup().then(hearSetup, () => hearSetup(null));
}

/** Make `track` the song to take the singer out of, and find out whether that was done before. */
function choose(track: Track): void {
  if (song?.track.id === track.id) return;
  drop();
  song = next?.track.id === track.id ? next : lookUp(track);
}

/** Ask which voices the server has this song without. */
function lookUp(track: Track): Song {
  const asked: Song = { track, saved: null };
  getKaraokeSongs([track.id])
    .then(
      (ready) => {
        asked.saved = new Set(ready[track.id]);
      },
      () => {
        asked.saved = new Set();
      },
    )
    .then(() => {
      if (song === asked) run();
      else if (next === asked) set({});
    });
  return asked;
}

function lookAhead(): void {
  if (state.on === null || !upNext) next = null;
  else if (next?.track.id !== upNext.id) next = lookUp(upNext);
}

/** Instrumentals were deleted: their songs are made again. */
function forget(gone: (id: TrackId, voices: KaraokeVoices) => boolean): void {
  for (const s of [song, next])
    if (s?.saved) s.saved = new Set([...s.saved].filter((v) => !gone(s.track.id, v)));
}

function drop(): void {
  live?.close();
  live = null;
  song = null;
}

/** How the singer of the live song leaves now. */
function leaving(own: Live): Pick<KaraokeState, "starting" | "leavesAt"> {
  const { seconds } = spot();
  const from = own.clearFrom;
  return {
    starting: state.starting && !own.covers(seconds),
    leavesAt: from != null && from < seconds + MOMENT_S ? undefined : from,
  };
}

/** Start or go on taking the singer out, when that is needed and possible now. */
function run(): void {
  const { engine } = state;
  const voices = karaokeVoices(state.setup, state.voices);
  if (!song?.saved || !voices || !engine || state.unsupported) return;
  const on = state.on === song.track.id;
  const saved = song.saved.has(voices);
  if (live && live.voices !== voices) {
    live.close();
    live = null;
  }
  // The server's instrumental has no singer at all, so it can't play with a little of them.
  const needed = !live && !(saved && state.singer === 0);
  // Only one song is made at a time. The last one goes first, or a computer slower than its songs
  // would never finish any.
  const waiting = needed && finishing !== null;
  if (needed && !waiting) {
    const { duration, ...at } = spot();
    const { track } = song;
    const length = duration || (track.durationMs ?? 0) / 1000;
    const own = new Live(track, voices, engine, at, length, !saved, {
      onChange: () => {
        if (live === own) set(leaving(own));
      },
      onFile: (file) => {
        putKaraokeSong(voices, track, file)
          .then(
            (setup) => {
              for (const s of [song, next])
                if (s?.saved && s.track.id === track.id) s.saved = new Set([...s.saved, voices]);
              set({ setup });
            },
            // It played all the same, and is made again next time.
            () => {},
          )
          .then(() => {
            if (making === own) making = null;
            if (finishing === own) endFinishing();
          });
      },
      onFailed: (reason, failed) => {
        if (finishing === own) endFinishing();
        if (live !== own) return;
        own.close();
        live = null;
        if (failed === "graphics card") {
          set({ engine: "processor" });
          run();
          return;
        }
        song = null;
        set({ starting: false, failed: state.on === track.id ? reason : null });
      },
    });
    live = own;
    making = saved ? null : own;
  }
  live?.make(on ? "all" : "ready");
  state = { ...state, starting: on && (live !== null || waiting), waiting: on && waiting };
  set(live ? leaving(live) : { leavesAt: undefined });
}

/** The last song is kept, or given up on: the one playing may have waited for that. */
function endFinishing(): void {
  finishing?.close();
  finishing = null;
  if (state.waiting) run();
}

/** Turn karaoke on, from the song playing on, or off with null. */
export function setKaraokeOn(track: Track | null): void {
  const id = track?.id ?? null;
  if (id === state.on) return;
  window.clearTimeout(readyTimer);
  state = {
    ...state,
    on: id,
    failed: null,
    starting: id !== null,
    waiting: false,
    leavesAt: undefined,
  };
  // What is made so far stays until another song starts, to go on from.
  if (!track) live?.make("none");
  else {
    choose(track);
    run();
  }
  lookAhead();
  // Not before the song is chosen: its instrumental may play already, and would stop.
  set({});
}

/** Another song plays now: karaoke goes along if it is on, and what was made for the last goes. */
export function followSong(now: Track | null): void {
  if (song && song.track.id !== now?.id) {
    // A computer slower than the song isn't done yet. It goes on, so that the song plays without
    // its singer from the start the next time.
    if (live?.heard && live === making && state.on === song.track.id) {
      finishing = live;
      live = null;
    }
    drop();
  }
  if (state.on !== null) setKaraokeOn(now);
}

/** The song that plays after this one, or null when playback stops there. */
export function followNextSong(track: Track | null): void {
  upNext = track;
  lookAhead();
}

/** Get ready to turn karaoke on for this song, so that it starts at once. */
export function readyKaraoke(track: Track): void {
  if (state.on === track.id || !karaokeVoices(state.setup, state.voices) || state.unsupported)
    return;
  choose(track);
  run();
  window.clearTimeout(readyTimer);
  readyTimer = window.setTimeout(() => {
    if (state.on === null) drop();
  }, READY_MS);
}

/** Change a setting that this device keeps for the next songs. */
function keep(key: string, value: string, change: Partial<KaraokeState>): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage full or blocked: the setting holds until the page reloads.
  }
  state = { ...state, ...change };
  // Before anyone hears of it: the server's instrumental plays on until the song can play live.
  if (state.on !== null) run();
  set({});
}

/** Set how loud the singer is. */
export const setSinger = (singer: number): void => keep(SINGER_KEY, String(singer), { singer });

/** Choose the voices to take out. Their model is downloaded first if it isn't here. */
export function setKaraokeVoices(voices: KaraokeVoices): void {
  keep(VOICES_KEY, voices, { voices });
  const model = state.setup?.[voices].model.state;
  if (model === "missing" || model === "failed") downloadKaraokeModel(voices);
}

/** Start downloading a model. The setup follows its progress. */
export function downloadKaraokeModel(voices: KaraokeVoices): void {
  postKaraokeModel(voices).then(hearSetup, refreshSetup);
}

/** Delete a model and every instrumental made with it, or stop its download. */
export function removeKaraoke(voices: KaraokeVoices): void {
  const now = karaokeVoices(state.setup, state.voices);
  if (now === null || now === voices) {
    setKaraokeOn(null);
    drop();
  }
  forget((_, v) => v === voices);
  if (finishing?.voices === voices) endFinishing();
  deleteKaraokeModel(voices).then(hearSetup, refreshSetup);
}

/** Delete the instrumentals made so far, or only those in `picked`. */
export async function clearKaraokeSongs(
  picked?: readonly Pick<KaraokeMade, "id" | "voices">[],
): Promise<void> {
  const clear = picked
    ? Promise.all(picked.map(deleteKaraokeSong)).then((answers) => answers.at(-1) ?? state.setup)
    : deleteKaraokeSongs();
  await clear.then((setup) => {
    // The song karaoke is on for is made again if its instrumental was one of them.
    forget((id, v) => !picked || picked.some((p) => p.id === id && p.voices === v));
    hearSetup(setup);
  }, refreshSetup);
}

export const getKaraoke = (): KaraokeState => state;

/** What takes the singer out of the song in `id`, if it is taken out live. */
export const liveKaraoke = (id: TrackId): Live | null => (live?.track.id === id ? live : null);

/**
 * The voices this song plays without from the server's instrumental, which it can when karaoke is
 * on with no singer at all, for the song playing and the one after it. Null when it plays another
 * way.
 */
export function instrumentalOf(id: TrackId): KaraokeVoices | null {
  if (state.on === null || state.singer !== 0 || (state.on === id && live)) return null;
  const from = state.on === id ? song : next;
  const voices = karaokeVoices(state.setup, state.voices);
  return voices && from?.track.id === id && from.saved?.has(voices) ? voices : null;
}

/** Karaoke starts from where the sound engine says the song is. */
export function followSpot(read: typeof spot): void {
  spot = read;
}

export function subscribeKaraoke(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The karaoke state, asked of the server and the browser once per page when first used. */
export function useKaraoke(): KaraokeState {
  useEffect(() => {
    if (loaded) return;
    refreshSetup();
    Promise.all([karaokeUnsupported(), karaokeEngine()]).then(([unsupported, engine]) => {
      set({ unsupported, engine });
      run();
    });
  }, []);
  return useSyncExternalStore(subscribeKaraoke, getKaraoke);
}
