import type { KaraokeSetup, KaraokeVoices, Track, TrackId } from "@looptone/core";
import { beforeEach, expect, test, vi } from "vitest";

/** The songs being made, in the order they started: a stand-in for karaoke/live.ts. */
type Made = {
  track: Track;
  heard: boolean;
  closed: boolean;
  listener: { onFile: (file: Blob) => void; onFailed: (reason: string) => void };
};
const lives: Made[] = [];
/** The songs the server has without their singer. */
let kept: TrackId[] = [];
let diskFull = false;

const part = { model: { state: "ready" as const }, songs: 0, bytes: 0 };
let setup: KaraokeSetup;

vi.mock("../karaoke/live", () => ({
  karaokeEngine: async () => "graphics card",
  karaokeUnsupported: async () => null,
  Live: class {
    heard = false;
    closed = false;
    clearFrom = undefined;
    constructor(
      readonly track: Track,
      readonly voices: KaraokeVoices,
      _engine: unknown,
      _spot: unknown,
      _seconds: number,
      _save: boolean,
      readonly listener: Made["listener"],
    ) {
      lives.push(this);
    }
    covers = () => false;
    make() {}
    close() {
      this.closed = true;
    }
  },
}));
vi.mock("../api", () => ({
  getKaraokeSetup: async () => setup,
  getKaraokeSongs: async (ids: TrackId[]) =>
    Object.fromEntries(ids.map((id) => [id, kept.includes(id) ? ["all"] : []])),
  putKaraokeSong: async (_voices: KaraokeVoices, track: Track) => {
    if (diskFull) throw new Error("Mock disk full");
    kept.push(track.id);
    return setup;
  },
}));
// The store asks for its setup in an effect: here that runs at once, with no React around it.
vi.mock("react", () => ({
  useEffect: (run: () => void) => run(),
  useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
}));

const track = (name: string): Track => ({
  id: name.padEnd(11, "_") as TrackId,
  title: name,
  artists: [{ id: "", name: "Mock Artist" }],
  durationMs: 200_000,
  artworkUrl: "",
  kind: "official-audio",
});
const [a, b, c] = [track("a"), track("b"), track("c")];
const settle = () => new Promise((done) => setTimeout(done, 5));

let store: typeof import("./karaokeStore");
beforeEach(async () => {
  lives.length = 0;
  kept = [];
  diskFull = false;
  setup = { all: part, lead: { ...part, model: { state: "missing" } } };
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.resetModules();
  store = await import("./karaokeStore");
  store.useKaraoke();
  await settle();
});

test("karaoke stays on from song to song until it is turned off", async () => {
  store.followSong(a);
  store.setKaraokeOn(a);
  await settle();
  store.followSong(b);
  await settle();
  expect(store.getKaraoke().on).toBe(b.id);
  expect(lives.map((l) => l.track.title)).toEqual(["a", "b"]);

  store.setKaraokeOn(null);
  store.followSong(c);
  await settle();
  expect(store.getKaraoke().on).toBeNull();
  expect(lives).toHaveLength(2);
});

test("a kept song that comes next plays without its singer from the start", async () => {
  kept = [b.id];
  store.followSong(a);
  store.followNextSong(b);
  store.setKaraokeOn(a);
  await settle();
  // Known before the song starts, and at every change on the way there.
  expect(store.instrumentalOf(b.id)).toBe("all");
  const seen = new Set<unknown>();
  store.subscribeKaraoke(() => seen.add(store.instrumentalOf(b.id)));
  store.followSong(b);
  store.followNextSong(c);
  await settle();
  expect([...seen]).toEqual(["all"]);
  expect(store.getKaraoke().starting).toBe(false);
});

test("the next song waits for the last one to be finished and kept", async () => {
  store.followSong(a);
  store.setKaraokeOn(a);
  await settle();
  const first = lives[0] as Made;
  first.heard = true;
  store.followSong(b);
  await settle();
  expect(first.closed).toBe(false);
  expect(store.getKaraoke()).toMatchObject({ on: b.id, starting: true, waiting: true });
  expect(lives).toHaveLength(1);

  first.listener.onFile(new Blob());
  await settle();
  expect(kept).toEqual([a.id]);
  expect(first.closed).toBe(true);
  expect(lives.map((l) => l.track.title)).toEqual(["a", "b"]);
  expect(store.getKaraoke().waiting).toBe(false);
});

test("the next song doesn't wait for one that couldn't be kept", async () => {
  diskFull = true;
  store.followSong(a);
  store.setKaraokeOn(a);
  await settle();
  const first = lives[0] as Made;
  first.heard = true;
  first.listener.onFile(new Blob());
  await settle();
  store.followSong(b);
  await settle();
  expect(store.getKaraoke().waiting).toBe(false);
  expect(lives.map((l) => l.track.title)).toEqual(["a", "b"]);
});

test("a song that can't be made doesn't turn karaoke off for the next", async () => {
  store.followSong(a);
  store.setKaraokeOn(a);
  await settle();
  lives[0]?.listener.onFailed("Mock reason");
  expect(store.getKaraoke()).toMatchObject({ on: a.id, failed: "Mock reason", starting: false });
  store.followSong(b);
  await settle();
  expect(store.getKaraoke()).toMatchObject({ on: b.id, failed: null, starting: true });
});

test("a failed setup turns karaoke off", async () => {
  setup = { ...setup, all: { ...part, model: { state: "failed", reason: "Mock reason" } } };
  store.setKaraokeOn(a);
  store.refreshSetup();
  await settle();
  expect(store.getKaraoke().on).toBeNull();
});
