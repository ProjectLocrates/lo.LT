import type { Playlist } from "@looptone/core";
import { useState } from "react";
import { art, fetchArt, linkKey, square } from "./art";
import { SpotifyImport } from "./SpotifyImport";
import { playlistId } from "./spotify";
export function PlaylistTools({ playlist }: { playlist: Playlist }) {
  const { id } = playlist;
  const [mode, set] = useState("");
  const source = localStorage.getItem(linkKey(id));
  const url = source ? "https://open.spotify.com/playlist/" + source : "";
  const [link, change] = useState(url);
  const [draft, preview] = useState("");
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const remote = playlistId(link);
  async function load(p: Promise<string>) {
    wait(true);
    fail("");
    try {
      preview(await p);
    } catch {
      fail("Could not load this image. Try another photo or public playlist.");
    } finally {
      wait(false);
    }
  }
  async function save(src: string) {
    wait(true);
    try {
      await art(id, src);
      set("");
      preview("");
      fail("");
    } catch {
      fail("Could not store cover on this device.");
    } finally {
      wait(false);
    }
  }
  return (
    <div style={{ marginBlock: 14 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="white-btn"
          disabled={busy}
          onClick={() => {
            change(url);
            preview("");
            fail("");
            set(mode === "cover" ? "" : "cover");
          }}
        >
          {mode === "cover" ? "Cancel" : "Change cover"}
        </button>
        <button
          type="button"
          className="ghost-btn"
          disabled={busy}
          onClick={() => set(mode === "update" ? "" : "update")}
        >
          {mode === "update" ? "Close update" : "Update from Spotify"}
        </button>
      </div>
      {mode === "update" && <SpotifyImport url={url} target={playlist} />}
      {mode === "cover" && (
        <div className="import-card spotify-card">
          <label>
            Choose a photo
            <input
              type="file"
              accept="image/*"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void load(square(f));
                e.target.value = "";
              }}
            />
          </label>
          <label>
            Public Spotify playlist URL
            <input
              value={link}
              onChange={(e) => change(e.target.value)}
              placeholder="Paste link from Spotify"
            />
          </label>
          <button
            type="button"
            className="white-btn"
            disabled={busy || !remote}
            onClick={() => remote && load(fetchArt(remote))}
          >
            Load Spotify cover
          </button>
          {busy && <p>Loading...</p>}
          {error && <p role="alert">{error}</p>}
          {draft && (
            <>
              <img width={144} height={144} src={draft} alt="Cover preview" />
              <button
                type="button"
                className="pink-btn"
                disabled={busy}
                onClick={() => save(draft)}
              >
                Save cover
              </button>
            </>
          )}
          <button type="button" className="ghost-btn" disabled={busy} onClick={() => save("")}>
            Use song artwork
          </button>
        </div>
      )}
    </div>
  );
}
