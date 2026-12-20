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

- **1.5** - orientation handling (respects the rotation lock, insets for cutouts,
  keyboard and system bars in every orientation), splash-to-page crossfade,
  predictive back, WebView force-dark disabled so the site's own theme stays
  intact, recovery when the WebView renderer dies, cleaner layout code.
- **1.0** - first release.

