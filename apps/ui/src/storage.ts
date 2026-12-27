// What the UI keeps in localStorage: this device's preferences, its queue and its resume spot. The
// library and the listening history live on the server. Stored values can be missing, old or hand-edited,
// so every read checks the shape and falls back.
import { emptyQueue, type LastPlay, parseQueue, parseTrack, type Queue } from "@looptone/core";

const KEY = {
  resume: "looptone.resume",
  queue: "looptone.queue",
  volume: "looptone.volume",
  libraryView: "looptone.libraryView",
  // index.html reads this too, to set the theme before the first paint.
  theme: "looptone.theme",
} as const;

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

/** False when storage is full or blocked: the app still works, it just forgets. */
function write(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function loadVolume(): number {
  const value = read(KEY.volume);
  return typeof value === "number" && value >= 0 && value <= 1 ? value : 1;
}

export function saveVolume(volume: number): void {
  write(KEY.volume, volume);
}

export type LibraryView = "grid" | "list";

export const loadLibraryView = (): LibraryView =>
  read(KEY.libraryView) === "list" ? "list" : "grid";
export function saveLibraryView(view: LibraryView): void {
  write(KEY.libraryView, view);
}

/** "system" follows the device's light or dark setting. Dark until the owner picks. */
export type Theme = "dark" | "light" | "system";

export function loadTheme(): Theme {
  const value = read(KEY.theme);
  return value === "light" || value === "system" ? value : "dark";
}

export function saveTheme(theme: Theme): void {
  write(KEY.theme, theme);
}

/** Where this device stopped: saved every few seconds while a song plays, so it survives a crash. */
export function loadResume(): LastPlay | null {
  const value = read(KEY.resume) as Partial<LastPlay> | null;
  const track = parseTrack(value?.track);
  if (!track || typeof value?.playedAt !== "number" || typeof value.positionMs !== "number")
    return null;
  return { track, playedAt: value.playedAt, positionMs: value.positionMs };
}

export function saveResume(resume: LastPlay): void {
  write(KEY.resume, resume);
}

/** `suggested`: which of the queue's items were suggestions, by index, and why each is there. */
export type SavedQueue = {
  readonly queue: Queue;
  readonly suggested: readonly (readonly [index: number, why: string])[];
};

/** The queue this device had last time, with its shuffle, repeat and autoplay settings. */
export function loadQueue(): SavedQueue | null {
  const value = read(KEY.queue) as Partial<SavedQueue> | null;
  const queue = parseQueue(value?.queue);
  if (!queue) return null;
  const suggested = Array.isArray(value?.suggested) ? value.suggested : [];
  return {
    queue,
    suggested: suggested.filter(
      (s) => Array.isArray(s) && queue.items[s[0]] !== undefined && typeof s[1] === "string",
    ),
  };
}

export function saveQueue(saved: SavedQueue): void {
  if (write(KEY.queue, saved)) return;
  // Too many songs to fit: keep the settings, rather than an older queue.
  const { items, order, position, loop } = emptyQueue;
  write(KEY.queue, { queue: { ...saved.queue, items, order, position, loop }, suggested: [] });
}
