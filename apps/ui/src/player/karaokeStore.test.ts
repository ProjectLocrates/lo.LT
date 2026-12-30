import type { KaraokeSetup, KaraokeVoices, Track, TrackId } from "@looptone/core";
import { beforeEach, expect, test, vi } from "vitest";

/** The songs being made, in the order they started: a stand-in for karaoke/live.ts. */
type Made = {
  track: Track;
  voices: KaraokeVoices;
  engine: string;
  heard: boolean;
  closed: boolean;
  listener: { onFile: (file: Blob) => void; onFailed: (reason: string) => void };
};
const lives: Made[] = [];

const part = { model: { state: "ready" as const }, songs: 0, bytes: 0 };
let setup: KaraokeSetup;
/** The server's setup, with one model in another state. */
function change(voices: KaraokeVoices, state: "missing" | "downloading" | "ready"): KaraokeSetup {
  setup = { ...setup, [voices]: { ...part, model: { state, percent: 40 } } };
  return setup;
}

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
      readonly engine: string,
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
  getKaraokeSongs: async (ids: TrackId[]) => Object.fromEntries(ids.map((id) => [id, []])),
  postKaraokeModel: async (voices: KaraokeVoices) => change(voices, "downloading"),
  deleteKaraokeModel: async (voices: KaraokeVoices) => change(voices, "missing"),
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
const [a, b] = [track("a"), track("b")];
const settle = () => new Promise((done) => setTimeout(done, 5));

let store: typeof import("./karaokeStore");
beforeEach(async () => {
  lives.length = 0;
  const missing = { ...part, model: { state: "missing" as const } };
  setup = { all: part, lead: missing, light: missing };
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.resetModules();
  store = await import("./karaokeStore");
  store.useKaraoke();
  await settle();
});

test("karaoke goes off when another song starts", async () => {
  store.setKaraokeOn(a);
  await settle();
  // Playback of the same song goes on, such as after a pause.
  store.endKaraoke(a.id);
  expect(store.getKaraoke().on).toBe(a.id);

  store.endKaraoke(b.id);
  await settle();
  expect(store.getKaraoke().on).toBeNull();
  expect(lives.map((l) => l.track.title)).toEqual(["a"]);
});

/** What takes the singer out of the song now. */
const now = () => lives.filter((l) => !l.closed).map((l) => `${l.voices} on the ${l.engine}`);

test("another vocal remover takes over the song playing once it is here", async () => {
  store.setKaraokeOn(a);
  await settle();
  store.setKaraokeRemover("light");
  await settle();
  expect(setup.light.model.state).toBe("downloading");
  expect(now()).toEqual(["all on the graphics card"]);

  change("light", "ready");
  store.refreshSetup();
  await settle();
  expect(now()).toEqual(["light on the processor"]);

  // Here already, so back at once.
  store.setKaraokeRemover("all");
  expect(now()).toEqual(["all on the graphics card"]);
});

test("removing the chosen vocal remover, or stopping its download, chooses the other", async () => {
  store.setKaraokeOn(a);
  await settle();
  store.setKaraokeRemover("light");
  await settle();
  store.removeKaraoke("light");
  await settle();
  expect(store.getKaraoke().remover).toBe("all");
  // The one that was used all along goes on.
  expect(now()).toEqual(["all on the graphics card"]);

  change("light", "ready");
  store.refreshSetup();
  await settle();
  store.removeKaraoke("all");
  await settle();
  expect(store.getKaraoke()).toMatchObject({ on: null, remover: "light", voices: "light" });
});

test("keeping the backing vocals goes back to the chosen vocal remover when turned off", async () => {
  change("light", "ready");
  change("lead", "ready");
  store.refreshSetup();
  await settle();
  store.setKaraokeRemover("light");
  store.setKaraokeOn(a);
  await settle();
  store.setBackingVocals(true);
  expect(now()).toEqual(["lead on the graphics card"]);
  store.setKaraokeRemover("light");
  expect(now()).toEqual(["lead on the graphics card"]);
  store.setBackingVocals(false);
  expect(now()).toEqual(["light on the processor"]);
});
