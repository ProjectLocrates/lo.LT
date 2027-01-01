import type { Playlist } from "@looptone/core";
import { useEffect, useRef, useState } from "react";
import { search } from "../api";
import { useLibrary } from "../library/useLibrary";
import { useNavigation } from "../route";
import { art, fetchArt, linkKey } from "./art";
import { chosen, type List, type Match, playlistId, resolve } from "./spotify";
import { readPlaylists, selectList } from "./spotifyFiles";

// Retain only playlist metadata while this app session is open.
let session: List[] = [];
const completed = new Set<List>();
export function SpotifyImport({ url, target }: { url: string; target?: Playlist }) {
  const [link, setLink] = useState(url);
  const [client, setClient] = useState(() => localStorage.getItem("lt.spotify.client") ?? "");
  const [lists, setLists] = useState<List[]>(session);
  const [message, setMessage] = useState("");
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
  const picked = chosen(rows);
  const tracks = target ? picked.filter((t) => !target.trackIds.includes(t.id)) : picked;
  const [cover, setCover] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let live = true;
    setCover("");
    setLoading(false);
    if (!target && list?.sourceId && list.image) {
      setLoading(true);
      void fetchArt(list.sourceId, list.image)
        .then((src) => {
          if (live) setCover(src);
        })
        .catch(() => {})
        .finally(() => {
          if (live) setLoading(false);
        });
    }
    return () => {
      live = false;
    };
  }, [list, target]);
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
  function choose(all: List[], target?: string) {
    const found = selectList(all, target);
    if (found) {
      prepare(found);
      setMessage(target ? "Link matched in the loaded export." : "");
    } else setError("No unique ID match in this export. Select the playlist by name below.");
  }
  function pull() {
    if (!id) return;
    setMessage("");
    void run("Reading public playlist...", async (signal) => {
      const response = await fetch("/api/spotify/public", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playlist: id }),
        signal,
      });
      if (!response.ok)
        throw Error((await response.text()).slice(0, 200) || "Public playlist unavailable.");
      const result: List = await response.json();
      if (signal.aborted) return;
      if (result.sourceId !== id || !Array.isArray(result.rows) || !result.rows.length)
        throw Error("Invalid playlist response.");
      setLists([]);
      prepare(result);
      const missing = result.rows.filter((x) => !x).length;
      setMessage(
        `Received ${result.rows.length} entries from Spotify via Exportify. ${missing} unavailable.`,
      );
    });
  }
  function bulk() {
    const pending = lists.filter((l) => !completed.has(l) && l.rows.length);
    if (!pending.length) return;
    void run("Matching lists...", async (signal) => {
      let saved = 0;
      for (const [index, l] of pending.entries()) {
        if (signal.aborted) return;
        const result = await resolve(
          l.rows,
          async (q) => (await search(q)).songs,
          signal,
          (n) => setBusy(`List ${index + 1}/${pending.length}: ${n}/${l.rows.length}`),
        );
        if (signal.aborted) return;
        const picked = chosen(result);
        if (picked.length === l.rows.length && l.name.trim()) {
          setBusy("Saving\u2026");
          const created = await library.createPlaylist(picked, l.name.trim());
          if (!created) throw Error("Save failed. Already saved lists remain marked.");
          completed.add(l);
          if (l.sourceId) localStorage.setItem(linkKey(created.id), l.sourceId);
          saved++;
        }
        setMessage(
          `Saved ${saved} of ${pending.length} lists. Review unmarked lists individually.`,
        );
      }
    });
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
      if (target && list?.sourceId) {
        if (tracks.length && !(await library.appendSpotify(target.id, tracks)))
          throw Error("Update failed. Try again.");
        setList(undefined);
        setRows([]);
        setMessage("Added " + tracks.length + " tracks. Existing songs and artwork kept.");
        localStorage.setItem(linkKey(target.id), list.sourceId);
        return;
      }
      const saved = await library.createPlaylist(tracks, name.trim());
      if (!saved) throw Error("Could not save. Your preview is still available.");
      try {
        if (list?.sourceId) localStorage.setItem(linkKey(saved.id), list.sourceId);
        if (cover) await art(saved.id, cover);
      } catch {
        window.alert("Playlist saved. Could not store the link or artwork on this device.");
      }
      if (list && lists.length > 1) {
        completed.add(list);
        setMessage(`Saved ${saved.name} (${tracks.length} tracks). Choose the next list.`);
        setRows([]);
        setList(undefined);
        setLink("");
      } else nav.open({ name: "playlist", id: saved.id });
    });
  }
  const configured = /^[a-f0-9]{32}$/i.test(client);
  return (
    <section className="import" aria-label="Spotify import">
      <h2 className="section-title">
        {target ? "Update " + target.name : "Import Spotify playlist"}
      </h2>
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

            <button type="button" className="pink-btn" disabled={!id} onClick={pull}>
              Read public playlist
            </button>
            <p>
              No login needed. Only the public playlist ID goes to Exportify by Ruuen. Use playlists
              you own. Private lists need a file or sign-in.
            </p>
            {!target && (
              <>
                <details>
                  <summary>Import files or transfer multiple playlists</summary>
                  <p>
                    Choose an Exportify ZIP, Spotify Account data ZIP, CSV or playlist JSON. Only
                    playlist data is loaded on this device.
                  </p>
                  <label>
                    Choose export files
                    <input
                      type="file"
                      multiple
                      accept=".zip,.json,.csv,application/zip,application/json,text/csv"
                      onChange={(e) => {
                        const files = Array.from(e.target.files ?? []);
                        e.target.value = "";
                        if (files.length)
                          void run("Opening playlists...", async (signal) => {
                            const all: List[] = [];
                            for (const file of files) {
                              if (file.size > 250000000)
                                throw Error(
                                  "Extract the ZIP first and select the playlist JSON files.",
                                );
                              const buf = await file.arrayBuffer();
                              if (signal.aborted) return;
                              all.push(...readPlaylists(file.name, new Uint8Array(buf)));
                            }
                            session = all;
                            completed.clear();
                            setLists(all);
                            setMessage("");
                            if (all.length === 1) choose(all);
                            else if (id) choose(all, id);
                          });
                      }}
                    />
                  </label>
                </details>
                {lists.length > 0 && (
                  <>
                    {id && (
                      <button type="button" className="pink-btn" onClick={() => choose(lists, id)}>
                        Find in export
                      </button>
                    )}
                    <label>
                      Playlists ({lists.filter((x) => completed.has(x)).length} of {lists.length}{" "}
                      saved)
                      <select
                        style={{ width: "100%", padding: 12 }}
                        value=""
                        onChange={(e) => {
                          const next = lists[Number(e.target.value)];
                          if (next) {
                            prepare(next);
                            setMessage("");
                          }
                        }}
                      >
                        <option value="" disabled>
                          Choose by name
                        </option>
                        {lists.map((x, i) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: export order is fixed
                          <option key={i} value={i}>
                            {completed.has(x) ? "Saved - " : ""}
                            {x.name} ({x.rows.length})
                          </option>
                        ))}
                      </select>
                    </label>
                    {lists.length > 1 && (
                      <p>
                        Bulk import searches YouTube Music for every unsaved list. Only fully
                        matched lists are saved. Review the rest individually.
                      </p>
                    )}
                    {lists.length > 1 && (
                      <button
                        type="button"
                        className="white-btn"
                        onClick={bulk}
                        disabled={!lists.some((l) => !completed.has(l) && l.rows.length > 0)}
                      >
                        Import fully matched lists
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => {
                        session = [];
                        completed.clear();
                        setLists([]);
                        setError("");
                        setMessage("");
                      }}
                    >
                      Clear loaded export
                    </button>
                  </>
                )}
                <details>
                  <summary>
                    {configured ? "Spotify settings" : "Advanced: developer sign-in"}
                  </summary>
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

                  <button
                    type="button"
                    className="pink-btn"
                    disabled={!configured || !id}
                    onClick={connect}
                  >
                    Sign in &amp; import playlist
                  </button>
                  <p>For playlists you own. After sign-in, return to lo.LT to review matches.</p>
                </details>
              </>
            )}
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
            {target ? (
              <p>
                From {list.name}. Only new matches will be appended. Your order, cover and existing
                tracks stay unchanged.
              </p>
            ) : (
              <>
                {loading ? (
                  <p>Loading artwork...</p>
                ) : cover ? (
                  <>
                    <img width={108} height={108} src={cover} alt="Spotify cover" />
                    <button type="button" className="ghost-btn" onClick={() => setCover("")}>
                      Use song artwork
                    </button>
                  </>
                ) : (
                  <p>Using song artwork. Change cover after saving.</p>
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
              </>
            )}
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
                  {target && <>{picked.length - tracks.length} already here. </>}
                  {tracks.length} to save · {rows.length - selected} skipped ·{" "}
                  {selected - picked.length} duplicates · {failed} search errors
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
                  disabled={!!busy || loading || (!target && (!tracks.length || !name.trim()))}
                  onClick={save}
                >
                  {target
                    ? tracks.length
                      ? "Add new tracks (" + tracks.length + ")"
                      : "Keep tracks and save link"
                    : "Create playlist (" + tracks.length + ")"}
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
                  setLists(session);
                  setMessage("");
                  setError("");
                }}
              >
                Back to playlist link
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
        {message && <p role="status">{message}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}

export function PlaylistImport({ inside = false }: { inside?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ margin: "12px 0", minWidth: 0 }}>
      <button
        type="button"
        className="white-pill"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "Close importer" : "Import Spotify playlist"}
      </button>
      {open && (
        <>
          {inside && (
            <p className="muted">
              This creates a separate playlist. Your current list stays unchanged.
            </p>
          )}
          <SpotifyImport url="" />
        </>
      )}
    </div>
  );
}
