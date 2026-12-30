# Getting a song's link

A song on YouTube is an audio file behind a long, temporary link. Looptone gets that link from
**InnerTube**, the private API YouTube's own apps use, and falls back to yt-dlp when that fails.

| Way | On a computer | On a phone |
| --- | --- | --- |
| InnerTube | About 0.1 s | About 0.1 s |
| yt-dlp | 2–5 s | About 22 s |

yt-dlp is slow because it is a separate program that starts anew for every song. The server is
already running, and sends one request.

## What happens when a song is played

1. A downloaded or local song plays from disk. Nothing below happens.
2. If the server already has a link that is still good, it uses that.
3. Otherwise it asks InnerTube which files the video has, and picks one.
4. It asks for the file's last byte, to see that YouTube serves the whole song.
5. If any of that fails, or InnerTube takes more than 6 seconds, yt-dlp finds the link.
6. The server passes the audio from YouTube on to the page.

Downloads also try the direct link first, then yt-dlp.

## Why it asks as a Vision Pro

What YouTube answers depends on which of its apps seems to be asking. The first test
([phase0-spikes.md](../phase0-spikes.md), spike 4) asked as the iPhone app. Its links stopped after
about 1.1 MB, so every song failed, and yt-dlp was used for all of them.

YouTube's Vision Pro app gets plain links that serve the whole song, so the server now asks as that
one.

**The cost:** this API is private, and YouTube can change it at any time. That is why yt-dlp stays.
If every song suddenly starts slowly, look here first.

## Which file it picks

- **Sound:** Opus at about 130 kbps, then AAC at about 130 kbps, the same as yt-dlp's `bestaudio`.
  Never a dub, and never the copy with its loud and quiet parts evened out.
- **Picture,** for the video in Now Playing: at most 720p, MP4 if there is one, and H.264 above all,
  because every computer and phone has a chip that decodes it.

The same answer says how loud the song is, which even volume needs. That used to be a second request.

## Keeping links

Links are kept in memory until 5 minutes before they expire, so a song never starts on a dying one.
They last about 6 hours. Closing the app forgets them.

## When YouTube refuses a visitor

YouTube gives each session a **visitor ID**. It refuses some of them (11 of 40 in a test): for many
songs they get the first 1 MB, and an error for anything past it. Every new link for such a visitor
is refused too, and the server used to keep one ID until it closed. So on some starts most songs went
to yt-dlp, and on a phone they seemed stuck.

The last byte shows it before the song plays. The server then takes a new ID and asks again, up to 5
times, before yt-dlp gets its turn. Each try takes about 0.2 s.

## When YouTube refuses a link later

The server drops the link and gets a new one, once:

- **The network or the visitor ID changed:** a new direct link is enough.
- **Both are the same:** YouTube would refuse the next direct link too, so yt-dlp gets its turn.

## Getting links early

- **The next 2 songs in the queue** get their links ahead of time.
- **Songs that are likely next** are guessed: the one behind a screen's main Play button after half a
  second, or one the mouse rests on for 150 ms. A finger doesn't rest before it presses, so touch
  has no such guess.

At most 2 guesses run at once and 3 wait, and the oldest is dropped first. Guesses must never slow
down the song somebody did press.

## Where the code is

| Part | File |
| --- | --- |
| Asking InnerTube | `youtube.rs` |
| Picking the file, keeping links, guesses, falling back | `streams.rs` |
| Passing the audio on | `app.rs` |

They are in `apps/native/server/src`. The page's guesses are in `apps/ui/src/player/guess.ts`, and
the queue's next songs in `usePlayer.ts` beside it.
