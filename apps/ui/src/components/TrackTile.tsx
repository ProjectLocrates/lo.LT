import type { Track } from "@looptone/core";
import { useEffect, useRef } from "react";
import { artistNames } from "../format";
import { guessOnRest } from "../player/guess";
import { type CurrentSong, isPlaying } from "../player/nowPlaying";
import { AddToPlaylist } from "./AddToPlaylist";
import { Cover } from "./Cover";
import { PauseIcon, PlayIcon } from "./Icons";

type Props = {
  track: Track;
  nowPlaying: CurrentSong | null;
  onPlay: () => void;
};

/** A wide song tile. Hover or focus shows the pink play button; the song playing keeps its pause. */
export function TrackTile({ track, nowPlaying, onPlay }: Props) {
  const active = nowPlaying?.id === track.id;
  const playing = isPlaying(nowPlaying, track.id);
  const trigger = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const origin = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <div className="tile-wrap">
      <button
        type="button"
        className="tile"
        data-playing={playing || undefined}
        aria-label={`${playing ? "Pause" : "Play"} ${track.title} by ${artistNames(track)}`}
        onPointerDown={(e) => {
          cancel();
          if (!e.isPrimary || e.button !== 0) return;
          held.current = false;
          origin.current = { x: e.clientX, y: e.clientY };
          timer.current = window.setTimeout(() => {
            held.current = true;
            trigger.current?.click();
          }, 450);
        }}
        onPointerMove={(e) => {
          if (Math.hypot(e.clientX - origin.current.x, e.clientY - origin.current.y) > 9) cancel();
        }}
        onPointerUp={cancel}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!held.current) {
            cancel();
            held.current = true;
            trigger.current?.click();
          }
        }}
        onClick={(e) => {
          cancel();
          if (!held.current || !e.detail) onPlay();
          held.current = false;
        }}
        {...guessOnRest(track)}
      >
        <Cover src={track.artworkUrl} seed={track.id} size={64} radius={0} />
        <span className="track-text grow">
          <span className={`tile-title ellipsis${active ? " active" : ""}`}>{track.title}</span>
          <span className="track-artist ellipsis">{artistNames(track)}</span>
        </span>
        <span className="tile-play" aria-hidden="true">
          {playing ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
        </span>
      </button>
      <AddToPlaylist track={track} trigger={trigger} />
    </div>
  );
}
