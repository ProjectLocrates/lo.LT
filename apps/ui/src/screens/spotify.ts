import type { Track } from "@looptone/core";

export function playlistId(text: string) {
  return /^(?:https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?playlist\/|spotify:playlist:)([a-zA-Z0-9]{22})\/?(?:[?#].*)?$/.exec(
    text.trim(),
  )?.[1];
}
export type Entry = { title: string; artist: string; ms?: number };
export type List = {
  sourceId?: string;
  image?: string | null;
  name: string;
  rows: (Entry | null)[];
};
export type Match = {
  entry: Entry | null;
  options: Track[];
  selected?: Track | undefined;
  failed?: boolean;
  confident?: boolean;
};
function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}
export function parseExport(data: unknown): List[] {
  const lists = record(data).playlists;
  if (!Array.isArray(lists))
    throw Error("Choose a Spotify playlist JSON file from your account export.");
  const result = lists.flatMap((item) => {
    const { name, items, uri, playlistUri, playlistURI } = record(item);
    const sourceId = playlistId(String(uri ?? playlistUri ?? playlistURI ?? ""));
    if (typeof name !== "string" || !Array.isArray(items)) return [];
    return [
      {
        name,
        ...(sourceId ? { sourceId } : {}),
        rows: items.map((row) => {
          const { trackName, artistName } = record(record(row).track);
          return typeof trackName === "string" && typeof artistName === "string"
            ? { title: trackName, artist: artistName }
            : null;
        }),
      },
    ];
  });
  if (!result.length) throw Error("No playlists in this file.");
  return result;
}
const normal = (v: string) =>
  v
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
export function match(entry: Entry, options: Track[]): Match {
  const exact = options.filter(
    (t) =>
      normal(entry.title) !== "" &&
      normal(t.title) === normal(entry.title) &&
      t.artists.some((a) => normal(a.name) === normal(entry.artist)) &&
      (!entry.ms || Math.abs(entry.ms - t.durationMs) <= 3500),
  );
  const selected = exact.length === 1 ? exact[0] : undefined;
  return { entry, options, selected, confident: !!selected };
}
export async function resolve(
  rows: List["rows"],
  lookup: (q: string) => Promise<Track[]>,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  const out: Match[] = new Array(rows.length);
  let cursor = 0,
    done = 0;
  async function worker() {
    while (cursor < rows.length && !signal.aborted) {
      const i = cursor++,
        entry = rows[i];
      if (!entry?.title || !entry.artist) out[i] = { entry: null, options: [] };
      else
        try {
          out[i] = match(entry, await lookup(`${entry.title} ${entry.artist}`));
        } catch {
          out[i] = { entry, options: [], failed: true };
        }
      if (!signal.aborted) progress(++done);
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker));
  return out;
}
export function chosen(matches: Match[]) {
  const ids = new Set<string>();
  return matches.flatMap(({ selected: t }) => {
    if (!t || ids.has(t.id)) return [];
    ids.add(t.id);
    return [t];
  });
}
