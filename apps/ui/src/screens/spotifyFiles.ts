import { strFromU8, unzipSync } from "fflate";
import { type List, parseExport } from "./spotify";

function csv(name: string, text: string): List {
  const rows: string[][] = [];
  let line: string[] = [],
    cell = "",
    quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i] ?? "\n";
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (c === "," || c === "\n")) {
      line.push(cell.trim());
      cell = "";
      if (c === "\n") {
        if (line.some(Boolean)) rows.push(line);
        line = [];
      }
    } else cell += c;
  }
  const headers = rows.shift()?.map((x) => x.toLowerCase()) ?? [];
  const title = headers.findIndex((x) =>
    ["track name", "track", "title", "song name", "song"].includes(x),
  );
  const artist = headers.findIndex((x) =>
    ["artist name(s)", "artist", "artists", "artist name", "artist names"].includes(x),
  );
  if (quoted || title < 0 || artist < 0 || !rows.length)
    throw Error("Choose a playlist CSV with track and artist columns.");
  return {
    name: name.replace(/\.csv$/i, ""),
    rows: rows.map((r) => {
      const t = r[title],
        a = r[artist]?.split(";")[0]?.trim();
      return t && a ? { title: t, artist: a } : null;
    }),
  };
}

export function readPlaylists(name: string, data: Uint8Array): List[] {
  if (!/\.zip$/i.test(name)) {
    const text = strFromU8(data).replace(/^\uFEFF/, "");
    return /\.csv$/i.test(name) ? [csv(name, text)] : parseExport(JSON.parse(text));
  }
  let total = 0;
  const files = unzipSync(data, {
    filter: (file) => {
      if (
        !/\.csv$/i.test(file.name) &&
        !/(^|\/)playlist(?:s)?(?:[_ -]?\d+)?\.json$/i.test(file.name)
      )
        return false;
      total += file.originalSize;
      if (total > 50000000) throw Error("Extract the ZIP and load individual playlist JSON files.");
      return true;
    },
  });
  const result = Object.keys(files)
    .sort()
    .flatMap((key) => {
      const bytes = files[key];
      if (!bytes) return [];
      if (/\.csv$/i.test(key)) {
        const leaf = key.split("/").pop() ?? key;
        if (leaf.startsWith(".") || /^saved_albums\.csv$/i.test(leaf)) return [];
        return [csv(leaf, strFromU8(bytes).replace(/^\uFEFF/, ""))];
      }
      const body = JSON.parse(strFromU8(bytes).replace(/^\uFEFF/, ""));
      return Array.isArray(body?.playlists) && body.playlists.length ? parseExport(body) : [];
    });
  if (!result.length) throw Error("No playlist files found. Choose a Spotify or Exportify ZIP.");
  return result;
}
export function selectList(all: List[], id: string | undefined) {
  if (!id) return all[0];
  const found = all.filter((x) => x.sourceId === id);
  return found.length === 1 ? found[0] : undefined;
}
