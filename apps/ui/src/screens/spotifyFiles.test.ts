import { strToU8, zipSync } from "fflate";
import { expect, test } from "vitest";
import { readPlaylists, selectList } from "./spotifyFiles";

const id = "0123456789abcdefghijkl";
const data = strToU8(
  JSON.stringify({
    playlists: [
      {
        name: "A",
        uri: `spotify:playlist:${id}`,
        items: [{ track: { artistName: "Example", trackName: "Synthetic" } }],
      },
    ],
  }),
);
test("reads playlist files only across an account ZIP", () => {
  const all = readPlaylists(
    "data.zip",
    zipSync({
      "Spotify Account Data/Playlist1.json": data,
      "Playlist2.json": data,
      "Userdata.json": strToU8("not json"),
    }),
  );
  expect(all).toHaveLength(2);
  expect(selectList(all, id)).toBeUndefined();
  expect(selectList(all.slice(0, 1), id)?.rows[0]?.title).toBe("Synthetic");
  expect(selectList(all, "other")).toBeUndefined();
});
test("handles exported CSV quoting and artist fields", () => {
  expect(
    readPlaylists("Mix.csv", strToU8('Track Name,Artist Name(s)\r\n"Test, 1",Example;Second')),
  ).toEqual([{ name: "Mix", rows: [{ title: "Test, 1", artist: "Example" }] }]);
});
test("reject unrelated archives", () => {
  expect(() => readPlaylists("data.zip", zipSync({ "Other.json": data }))).toThrow();
});

test("Exportify bulk CSV archive skips saved albums", () => {
  const data = strToU8("Track Name,Artist Name(s)\nSong,Artist");
  expect(
    readPlaylists(
      "export.zip",
      zipSync({ "First.csv": data, "Lists/Second.csv": data, "saved_albums.csv": data }),
    ).map((x) => x.name),
  ).toEqual(["First", "Second"]);
});
