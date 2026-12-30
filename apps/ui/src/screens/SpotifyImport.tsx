import { useEffect, useRef, useState } from "react";
import { search } from "../api";
import { useLibrary } from "../library/useLibrary";
import { useNavigation } from "../route";
import { chosen, type List, type Match, parseExport, playlistId, resolve } from "./spotify";

export function SpotifyImport({ url }: { url: string }) {
  const [link, setLink] = useState(url);
  const [client, setClient] = useState(() => localStorage.getItem("lt.spotify.client") ?? "");
  const [lists, setLists] = useState<List[]>([]);
  const [list, setList] = useState<List>();
  const [rows, setRows] = useState<Match[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  const library = useLibrary(),
    nav = useNavigation();
  const id = playlistId(link);
  const tracks = chosen(rows);
  const selected = rows.filter((r) => r.selected).length;
  const failed = rows.filter((r) => r.failed).length;
  async function run(label: string, fn: (signal: AbortSignal) => Promise<void>) {
    if (job.current) return;
    const task = new AbortController();
    job.current = task;
    setBusy(label);
    setError("");
    try {
      await fn(task.signal);
    } catch (e) {
      if (!task.signal.aborted) setError(e instanceof Error ? e.message : "Transfer failed.");
    } finally {
      if (job.current === task) {
        job.current = null;
        setBusy("");
      }
    }
  }
  function prepare(next: List) {
    setRows([]);
    setName(next.name);
    setList(next);
    setError("");
  }
  function connect() {
    void run("Complete sign-in in your browser…", async (signal) => {
      localStorage.setItem("lt.spotify.client", client);
      const res = await fetch("/api/spotify/transfer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client, playlist: id }),
        signal,
      });
      if (!res.ok)
        throw Error(
          res.status === 404
            ? "Spotify URL import is unavailable on this platform."
            : (await res.text()).slice(0, 200),
        );
      const data: List = await res.json();
      setLists([]);
      prepare(data);
    });
  }
  function find(source: List) {
    void run("Matching…", async (signal) => {
      const result = await resolve(
        source.rows,
        async (q) => (await search(q)).songs,
        signal,
        (n) => setBusy(`Matched ${n} of ${source.rows.length}`),
      );
      if (!signal.aborted) setRows(result);
    });
  }
  function save() {
    void run("Saving…", async () => {
      const saved = await library.createPlaylist(tracks, name.trim());
      if (!saved) throw Error("Could not save. Your preview is still available.");
      nav.open({ name: "playlist", id: saved.id });
    });
  }
  const configured = /^[a-f0-9]{32}$/i.test(client);
  return (
    <section className="import" aria-label="Spotify import">
      <h2 className="section-title">Import Spotify playlist</h2>
      <div className="import-card spotify-card">
        {!list && !busy && (
          <>
            <label>
              Spotify playlist URL
              <input
                type="url"
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="off"
                placeholder="Paste link from Spotify"
                value={link}
                onChange={(e) => setLink(e.target.value)}
              />
            </label>
            {link.trim() && !id && (
              <p role="alert">
                Use the full open.spotify.com/playlist/... link from Share &gt; Copy link.
              </p>
            )}
            <details open={!localStorage.getItem("lt.spotify.client")}>
              <summary>{configured ? "Spotify settings" : "One-time Spotify setup"}</summary>
              <p>
                In your Spotify developer dashboard, register this redirect URI for your Web API
                app.
              </p>
              <input
                aria-label="Redirect URI"
                readOnly
                value="http://127.0.0.1:4518/callback"
                onFocus={(e) => e.target.select()}
              />
              <label>
                Spotify client ID
                <input
                  value={client}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="32 characters"
                  onChange={(e) => setClient(e.target.value.trim())}
                />
              </label>
              <p>Use the public client ID only. Never enter your client secret.</p>
            </details>
            <button
              type="button"
              className="pink-btn"
              disabled={!configured || !id}
              onClick={connect}
            >
              Sign in &amp; import playlist
            </button>
            <p>For playlists you own. After sign-in, return to lo.LT to review matches.</p>
            <label>
              Spotify account export · playlist JSON{" "}
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file)
                    void run("Reading file…", async () => {
                      if (file.size > 50000000) throw Error("Select a playlist file under 50 MB.");
                      const all = parseExport(JSON.parse(await file.text()));
                      setLists(all);
                      if (all[0]) prepare(all[0]);
                    });
                }}
              />
            </label>
          </>
        )}
        {list && (
          <>
            {lists.length > 1 && !busy && (
              <label>
                Playlist{" "}
                <select
                  value={lists.indexOf(list)}
                  onChange={(e) => {
                    const next = lists[Number(e.target.value)];
                    if (next) prepare(next);
                  }}
                >
                  {lists.map((p, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed positions in the imported file
                    <option key={i} value={i}>
                      {p.name} ({p.rows.length})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              New playlist name{" "}
              <input
                className="import-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={!!busy}
              />
            </label>
            {!rows.length && !busy && (
              <>
                <p>
                  {list.rows.length} entries. Matching searches YouTube Music using song titles and
                  artists. Only selected matches will be saved locally.
                </p>
                <button
                  type="button"
                  className="pink-btn"
                  disabled={!list.rows.length}
                  onClick={() => find(list)}
                >
                  Find matches
                </button>
              </>
            )}
            {!!rows.length && (
              <>
                <p role="status">
                  {tracks.length} to save · {rows.length - selected} skipped ·{" "}
                  {selected - tracks.length} duplicates · {failed} search errors
                </p>
                <div style={{ maxHeight: "43vh", overflow: "auto" }}>
                  {rows.map((r, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: source positions never move and may repeat
                    <div key={i} style={{ display: "grid", gap: 5, padding: "10px 0" }}>
                      {i + 1}.{" "}
                      {r.entry ? `${r.entry.artist} — ${r.entry.title}` : "Unavailable entry"}
                      {r.options.length ? (
                        <select
                          aria-label={`Match for entry ${i + 1}: ${r.entry?.title ?? "unavailable"}`}
                          style={{ width: "100%", padding: 8 }}
                          disabled={!!busy}
                          value={r.selected?.id ?? ""}
                          onChange={(e) => {
                            const track = r.options.find((t) => t.id === e.target.value);
                            setRows(
                              rows.map((row, j) => (j === i ? { ...row, selected: track } : row)),
                            );
                          }}
                        >
                          <option value="">
                            Skip · {r.confident ? "match available" : "review needed"}
                          </option>
                          {r.options.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.artists.map((a) => a.name).join(", ")} — {t.title} (
                              {Math.round(t.durationMs / 1000)}s)
                            </option>
                          ))}
                        </select>
                      ) : (
                        <small>{r.failed ? "Search failed" : "No match"}</small>
                      )}
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="pink-btn"
                  disabled={!!busy || !tracks.length || !name.trim()}
                  onClick={save}
                >
                  Create playlist ({tracks.length})
                </button>
              </>
            )}
            {!busy && (
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  setList(undefined);
                  setRows([]);
                  setLists([]);
                  setError("");
                }}
              >
                Start over
              </button>
            )}
          </>
        )}
        {busy && <p role="status">{busy}</p>}
        {busy && busy !== "Saving…" && (
          <button
            type="button"
            className="white-btn"
            onClick={() => {
              job.current?.abort();
              job.current = null;
              setBusy("");
            }}
          >
            Cancel
          </button>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}
