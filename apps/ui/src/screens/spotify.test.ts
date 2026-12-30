import type { Track, TrackId } from "@looptone/core";
import { expect, test } from "vitest";
import { chosen, match, parseExport, playlistId, resolve } from "./spotify";

const id = "0123456789abcdefghijkl";
const entry = { title: "Test", artist: "Example", ms: 90000 };
const t: Track = {
  id: "mock_000001" as TrackId,
  title: "Test",
  artists: [{ id: "", name: "Example" }],
  durationMs: 90000,
  kind: "official-audio",
  artworkUrl: "",
};
test("only canonical playlist links and URIs", () => {
  expect(playlistId(`https://open.spotify.com/playlist/${id}?si=abc`)).toBe(id);
  expect(playlistId(`spotify:playlist:${id}`)).toBe(id);
  expect(playlistId(`https://open.spotify.com.evil/playlist/${id}`)).toBeUndefined();
  expect(playlistId(`https://open.spotify.com/track/${id}`)).toBeUndefined();
});
test("export preserves missing positions", () => {
  expect(
    parseExport({
      playlists: [
        { name: "Test", items: [{ track: { trackName: "X", artistName: "Y" } }, { episode: {} }] },
      ],
    }),
  ).toEqual([{ name: "Test", rows: [{ title: "X", artist: "Y" }, null] }]);
  expect(() => parseExport({})).toThrow();
});
test("manual review for different versions, duration, artist and ties", () => {
  expect(match(entry, [t]).selected).toEqual(t);
  for (const candidate of [
    { ...t, title: "Test - VIP" },
    { ...t, durationMs: 95000 },
    { ...t, artists: [] },
  ]) {
    expect(match(entry, [candidate]).selected).toBeUndefined();
  }
  expect(match(entry, [t, t]).selected).toBeUndefined();
});
test("partial failures, stable order, deduplication", async () => {
  const next = { ...t, id: "mock_000002" as TrackId, title: "Other" };
  const result = await resolve(
    [entry, null, { ...entry, title: "Bad" }, { ...entry, title: "Other" }, entry],
    async (q) => {
      if (q.startsWith("Bad")) throw Error();
      if (q.startsWith("Other")) return [next];
      await new Promise((r) => setTimeout(r, 10));
      return [t];
    },
    new AbortController().signal,
    () => {},
  );
  expect(result[2]?.failed).toBe(true);
  expect(chosen(result)).toEqual([t, next]);
});
