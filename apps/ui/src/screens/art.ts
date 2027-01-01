import { useEffect, useState } from "react";
export const linkKey = (id: string) => "lt.spotify.source." + id;
export function art(id: string, value?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("lt.covers", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("covers");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("covers", value === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("covers");
      const result =
        value === undefined ? store.get(id) : value ? store.put(value, id) : store.delete(id);
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        if (value !== undefined) window.dispatchEvent(new CustomEvent("lt.cover", { detail: id }));
        resolve(value ?? result.result ?? "");
      };
      db.close();
    };
  });
}
export function useArt(id: string) {
  const [state, set] = useState({ id, src: "" });
  useEffect(() => {
    let seq = 0;
    function refresh(e?: Event) {
      if (e && (e as CustomEvent).detail !== id) return;
      const n = ++seq;
      void art(id)
        .then((src) => {
          if (n === seq) set({ id, src });
        })
        .catch(() => {});
    }
    refresh();
    window.addEventListener("lt.cover", refresh);
    return () => {
      seq++;
      window.removeEventListener("lt.cover", refresh);
    };
  }, [id]);
  return state.id === id ? state.src : "";
}
export async function square(file: Blob) {
  if (file.size > 25000000 || file.type.includes("svg")) throw Error("Choose a photo under 25 MB.");
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const side = Math.min(img.width, img.height);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(side, 768);
    const ctx = canvas.getContext("2d");
    if (!ctx || !side) throw Error();
    ctx.drawImage(
      img,
      (img.width - side) / 2,
      (img.height - side) / 2,
      side,
      side,
      0,
      0,
      canvas.width,
      canvas.height,
    );
    return canvas.toDataURL("image/jpeg", 0.91);
  } finally {
    URL.revokeObjectURL(url);
  }
}
export async function fetchArt(playlist: string, image?: string) {
  const res = await fetch("/api/spotify/artwork", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ playlist, image }),
    signal: AbortSignal.timeout(18000),
  });
  if (!res.ok) throw Error("No cover available");
  return square(await res.blob());
}
