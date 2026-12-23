# Murphy for Android

Native WebView shell around the live site at <https://murphysl4w.rf.gd/>.
The web app (sync, YouTube player, voice) stays on the server; this app adds
the launcher icon, full-screen WebView, back handling and microphone
permission support for the voice feature.

## Build

```bash
bash build.sh
```

Uses the Android SDK build-tools directly (no Gradle). The output goes to
`../murphy.apk` (repo root), signed with `keystore/murphy-release.jks`.

> Keep the keystore and its password safe: future updates must be signed with
> the same key to install over the current app. Password: `murphyroom`.

## Versions

- **3.1.1** - in-app updates: a banner offers the new version, downloads the APK from the
  site and hands it to the system installer (respects the "install unknown apps" setting;
  the update source is `update.json` + `murphy.apk` on the site, GitHub stays the archive).
  Polish: splash tagline matches the site, guarded receivers.
- **3.1** - background playback hardening: the wake lock now has a renewable timeout
  (no runaway battery drain if the page freezes), the service is started with the
  proper foreground-service API, the media session has a launch intent, and a
  superseded microphone request is denied instead of leaked. Website-side (same
  release): room names restricted to ravenSapling/caseyTree (server-enforced),
  one-tap rejoin with the saved identity and seek-bar effects (buffered segment,
  pulsing thumb while playing).
- **2.6.1** - fixes unintended auto-pause and occasional auto-restart of playback.
  The playback service used to request audio focus itself, which stole focus from
  the WebView's YouTube player (it paused) and then the room sync resumed it. It no
  longer touches audio focus, and play/pause commands now check the real YouTube
  player state (plus a short debounce) instead of toggling blindly on stale state.
- **2.6** - the app now drops the WebView's HTTP cache once per release. InfinityFree
  serves index.html with a 30-day cache, so the app could keep showing an old version
  of the site (e.g. the pre-CLI theme) long after the site changed. Also re-verifies
  the deployment: the live CSS matches the local theme exactly.
- **2.5** - fixes the "could not reach the room server" error on InfinityFree:
  the free host's anti-bot challenge can answer API requests with an HTML page
  instead of JSON. The app now detects that, re-solves the challenge natively
  (AES, same algorithm as the host's aes.js), stores a fresh cookie for the
  WebView and retries the request once.
- **2.0** - native media session: lock-screen / notification / car controls with
  play-pause-next-prev and seek, background playback through a foreground service,
  wake lock so music survives screen-off, audio focus (pauses for calls), renderer
  kept at full priority in the background. CLI splash matching the site's new
  default theme, smoother page reveal, notification icon.
- **1.5** - orientation handling (respects the rotation lock, insets for cutouts,
  keyboard and system bars in every orientation), splash-to-page crossfade,
  predictive back, WebView force-dark disabled so the site's own theme stays
  intact, recovery when the WebView renderer dies, cleaner layout code.
- **1.0** - first release.

