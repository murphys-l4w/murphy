# Murphy — shared room for two

> one shared room, for the two of you

A clean, private shared-room music website for **two people** (phones + computers), inspired by the
layout of Mochy Music / RyoTunes / Metrolist — original code and assets, nothing copied.

**One shared room. No solo mode.** Both of you control everything equally; the latest action wins.
Play one song and it plays on both screens. Playback, queue, notes, the shared album and history are
shared — but browsing, search tabs and typing stay on each person's own screen.
If only one of you is online, that one listens — the other joins later *at the current spot*.

## How playback works

- **Official YouTube IFrame Player only** — visible (≥200×200) in the player column on every page,
  desktop and mobile. Full songs, no extracted streams, no downloads, no ad-blocking, no
  background-play tricks. YouTube's own controls are hidden (`controls: 0`); you use Murphy's
  player controls instead: play/pause, previous/next, seek bar, shuffle, repeat, volume.
- **Player layout (Mochy-style stack)** — one large 1:1 square artwork stage on top (the official
  YouTube embed cropped to fill the square, so it stays ≥200×200 and clickable), then the current
  title/artist, seek bar, a pill transport row (play/pause flanked by prev/next, shuffle, repeat),
  and below that the secondary buttons (save to Our album, queue, mic) with the Lyrics / Notes tabs
  at the bottom, all in the monochrome black-and-white theme by default. The chevron expands the
  player to a full-screen now-playing view (big picture, big controls, panels inline) and minimizes
  it back. On phones the player collapses to a slim bar (artwork thumb, title, mic, play and the
  expand chevron) so the browsing sections fill the screen; tablets keep the stack under the top
  bar; landscape phones switch back to picture-left / controls-right so nothing gets taller than
  the screen. If YouTube refuses to embed a track, the stage shows the track's cover art with an
  "unavailable" caption instead of a black box.
- Clicking a song resolves it to its YouTube video. Several independent Piped/Invidious search
  fronts are queried together, candidates are ranked (title + artist + duration; karaoke, covers,
  live and sped-up versions are demoted), and YouTube oEmbed checks that the winner may be embedded.
  Hits are cached, misses retry after a short cooldown. If YouTube refuses to embed that particular
  video on a device, that screen shows a notice — the room state itself is untouched.
- Position sync: the server stores an anchor (position + timestamp); joining clients seek to
  `position + elapsed` and play/pause to match. Drift beyond 2.5s is corrected on every poll.
- **Catalogue** — search merges iTunes and Deezer (tracks, albums, artists) and ranks by relevance,
  so new releases missing from one catalogue still show up. Album pages load their real track list
  from the source that owns them; artist pages show top tracks and albums.

## Shared stuff

- **Queue** — one shared queue. Add any track from its **⋯** menu, row click plays for everyone,
  and the drawer shows both of you. Tapping the dimmed backdrop closes only the queue.
- **Our Album** — the one shared album. The **⋯** menu (or the player's save button) adds/removes a
  song for both of you.
- **Notes** — every song can carry notes. Notes show their author; **only the author can edit or
  delete their own** (enforced server-side, not just in the UI). On phones/tablets Notes and Lyrics
  slide in directly under the player with no dim layer.
- **History** — every shared play lands in History for both.
- **Presence** — the green pill in the top bar shows who's online. No screen mirroring: each of
  you browses at your own pace and your scroll position is never moved by the other person.

## Room accounts (any couple)

Anyone can use the site: open it, choose **Create a room**, and enter two usernames with their own
passkeys (no email). Each of you then logs in with your own username + passkey; the login is
remembered on that device for a month. Rooms are stored per couple as `data/rooms/<id>.json`, with
passkeys kept only as PHP password hashes and each device holding a signed session token. The
original single room still works with its shared room code (`ROOM_CODE` in `config.php`):
entering your name and that code on the gate joins it. To move that room onto passkeys, choose
**Claim room** on the gate, enter the old room code plus a username and passkey for each of you:
its queue, notes, history, album and playback are copied into a new account room, `data/state.json`
is left untouched as a backup, and the old shared code stops working. A classic room can only be
claimed once.

Creating or claiming a room shows a **room recovery code** once — save it somewhere safe (it is
stored only as a hash on the server). If someone forgets their passkey, open **Account & passkeys**
in the menu: change your own passkey (your current passkey is required), or set a new passkey for
your partner while logged in. On the gate, **Forgot your passkey? Use a recovery code** resets a
forgotten passkey with the room recovery code; each code works once and is replaced with a fresh
one after use. **Log out** clears the saved login on that device; **Log out my other devices** in
the account dialog invalidates the account's sessions on every device except the current one.

Security notes: changing, resetting, or recovering a passkey immediately revokes that user's old
session tokens (the current device receives a fresh one). Session tokens are sent in request
headers instead of URLs, failed logins/recoveries/claims and room creation are rate-limited per
IP address, and the site sends standard security headers (HSTS, nosniff, frame denial, referrer
and permissions policies).
- **Menu** — Home, Search, Album, History, Queue, the accent color, Account & passkeys and Log out live in the **☰** menu.
  Secondary actions use icon-only controls; each track row has a single **⋯** action menu.
- **Look** — the clean CLI theme by default: JetBrains Mono, white on black, thin borders,
  square panels, a `$` prompt in the search line, `~/` path labels in the menu and `#` section
  headings. The accent picker in the menu switches to the modern glass look with colour accents
  (white, amber, cyan, violet, pink) and back to CLI.
- **Search & shortcuts** — the search bar accepts plain text, and the old power commands still
  work from it (`play …`, `next`, `note …`, `theme …`). `/` focuses search from anywhere;
  Space/`n`/`p`/`s`/`r`/`l`/`m`/`f` shortcuts still work (`f` expands or minimizes the player).

## Voice — talk to each other (mic on/off)

The **mic** button in the player (or `mic on` / `mic off` / `mic`, or the `m` key)
opens your microphone; press it again to close it. It is **off by default** and either of you
can toggle your own independently. A dot next to the button shows when your partner's mic is on.

- **Peer-to-peer audio (WebRTC)** — your voices travel directly between the two devices and are
  never stored on the server. Only the call setup (hello/offer/answer/ICE) is relayed through the
  shared room state, so it runs on the same PHP endpoint as everything else.
- Needs **HTTPS** (or localhost) plus a browser with microphone support; the first time, the
  browser asks for permission.
- A free **STUN** server is used to find a path between you. On networks that block direct
  peer-to-peer connections (some strict NATs), voice can't connect without a TURN relay.
- **Headphones recommended** — two open speakers facing two open mics will echo.
- Setup syncs over short polling, so connecting takes a few seconds; the audio itself is live.
- **Background playback** — the Android app in `android/` keeps a foreground media service and a
  wake lock so the room keeps playing with the screen off or the app in the background, and its
  notification / lock-screen controls drive the player. In a browser, the player mirrors itself
  into the OS media session (metadata, play/pause, next/prev, seek, position) so lock-screen
  controls work where the browser allows it; mobile browsers may still stop a YouTube embed when
  the screen locks.

## Deploy on InfinityFree (free)

The backend is a single PHP endpoint + a JSON state file — InfinityFree's free PHP hosting is
enough (no Node, no WebSockets, no database needed). Sync is short polling (2.5s), which suits a
2-person room fine.

1. Create an account at [infinityfree.com](https://infinityfree.com) and create a free subdomain
   (e.g. `murphy.infinityfreeapp.com`). Optional: attach your own domain later.
2. Open the hosting control panel → **File Manager** (or FTP) → go into `htdocs/`.
3. Upload **everything** from this repo, keeping the folders:
   `index.html`, `config.php`, `.htaccess`, `css/`, `js/`, `api/`, `data/`.
4. Edit **`config.php`** and replace the `ROOM_CODE` placeholder with a long private passphrase.
   This is the shared room key — both of you enter it once on first visit. (`config.php` is blocked
   from web access by `.htaccess`; `data/` is denied too.)
5. Make sure the **`data/` folder is writable** (in the file manager: right-click → permissions →
   755; if the site complains about `state.json`, try 777). `state.json` is created automatically.
6. Visit the site on both phones/computers. On the join screen enter the **same room code** on
   both, and pick your name (your name signs your notes). Done — you're in one room.

Notes & limits:

- State lives in `data/state.json` (locked with `flock()` on every request) — perfect for two users.
- Polling traffic is tiny (one GET / 2.5s + heartbeat / 4s per device).
- The room code is a shared passphrase over HTTPS — strong against casual snooping, but it's one
  shared secret, not per-user accounts. Anyone with the code could read the room and post notes
  under a made-up name. Keep the code private; rotate it in `config.php` if needed.
- Volume is per-device (like real shared-room players); everything else is shared.
- Voice signaling messages live briefly in `state.json` (pruned after 2 minutes or 40 messages);
  the audio itself never touches the server. The mic is off until you turn it on.

## Local development

```bash
php -S localhost:8000          # serves site + api/sync.php, from the repo root
# set ROOM_CODE in config.php first (any value for local tests)
```

## Android app

`android/` contains a small native WebView shell that opens the live site
(`https://murphysl4w.rf.gd/`) full-screen, with microphone permission support
for the voice feature. Build it with:

```bash
bash android/build.sh     # needs the Android SDK build-tools + a JDK
```

The signed APK is written to `murphy.apk` in the repo root. See
`android/README.md` for details (and keep the signing keystore safe).

In-app updates: the app reads `update.json` from the deployed site
(`https://murphysl4w.rf.gd/update.json`) and, when its `versionCode` is newer
than the installed app, offers to download and install the APK from
`https://murphysl4w.rf.gd/murphy.apk`. When releasing, upload the new APK and
an `update.json` with the matching `versionCode`/`versionName` to the site
root (releases are still posted on GitHub as an archive).

## Files

```
index.html      shell: join gate, top bar + menu drawer, views, player column, queue drawer
css/style.css   modern dark theme (accent picker, ambient art backdrop) + responsive layout
js/app.js       room client: sync engine, YouTube embed playback, notes, queue, voice
api/sync.php    shared-state endpoint (actions, presence, notes, album, voice signaling)
config.php      ROOM_CODE — edit before deploying
data/           state.json lives here (created at runtime, web-denied)
```

## Credits & fine print

Layout-inspired by Mochy Music, RyoTunes and Metrolist — this is an original implementation, not a
port, and uses none of their code or assets. Catalogue browsing uses iTunes/Deezer metadata; lyrics
by LRCLIB. Playback is YouTube's official embed. Not affiliated with YouTube, Google, Apple,
Deezer, or the projects above — please support the artists.
