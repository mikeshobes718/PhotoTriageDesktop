# PhotoTriage Desktop

PhotoTriage packaged as a macOS desktop app. An Electron shell starts the same
Express server and AI sidecar as the browser version, picks free ports, and
opens a native window at the app. The browser version in `../PhotoTriageWeb`
keeps working untouched; the two can run side by side.

Mac first. Other platforms can come later: the Electron shell is platform
agnostic, only the Photos.app integration itself is Mac only.

## Privacy

Mac App Store Lite privacy policy:
https://mikeshobes718.github.io/PhotoTriageDesktop/privacy.html

## Download

Prebuilt unsigned macOS builds (`.dmg` and `.zip`, Apple Silicon) are attached
to the latest GitHub Release:
<https://github.com/mikeshobes718/PhotoTriageDesktop/releases/latest>

The app is not signed or notarized, so on first open macOS Gatekeeper will
warn. To open it: right click the app, choose Open, then confirm. You only
have to do this once.

To build it yourself instead, see "Build the .app" below.

## Layout

```
main.js              Electron main process (ports, child servers, window, menu)
env-loader.js        env file resolution shared by server.js / ai-server.js / openrouter-assist.js
server.js            Express app (triage, albums, offload) - serves public/
ai-server.js         AI sidecar on its own port (OpenRouter assist routes)
openrouter-assist.js AI routes, also mounted inside server.js
google-offload.js    Google Photos offload API
album-add-queue.js / app-prefs.js / jobs-store.js   shared helpers
public/              front end (index.html + ai-*.js)
```

## Run in dev

```bash
npm install
npm start
```

The shell prefers the well known ports 3456 (app) and 3457 (AI sidecar). If the
browser version is already running there, the desktop app walks upward (3458,
3459, ...) and leaves the running app alone. The chosen ports are printed in
the terminal.

Browser mode without Electron still works too:

```bash
npm run server   # main app
npm run ai       # AI sidecar
```

## Secrets

Nothing is hardcoded and no `.env` is committed (see `.gitignore`).
`env-loader.js` checks, in order:

1. `PHOTOTRIAGE_ENV_FILE`, which the Electron shell points at
   `~/Library/Application Support/phototriage-desktop/.env`
2. `.env` next to the app (dev)
3. `~/Documents/Keys/.env` on Mike's Mac, read at runtime only if it already
   exists; its contents are never copied here

Needed keys (see `.env.example`): `OPENROUTER_API_KEY`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`.

## Data

Verdicts, journals, prefs and job state live in
`~/Library/Application Support/phototriage-desktop/data` when run from the
Electron shell (`PHOTOTRIAGE_DATA_DIR`), or in `.data/` next to the app when
run with plain `node`. Both are gitignored.

## Build the .app

```bash
npm run build     # dist/PhotoTriage-<ver>-arm64.dmg + .zip
```

electron-builder with `asar: false` so the spawned Node children can read the
server files, and `identity: null` so the app stays unsigned (ad hoc). To open
an unsigned app on another Mac: right click, Open, then confirm Gatekeeper.

### Google OAuth note

The Google redirect URI is pinned to `http://localhost:<port>/api/offload/google/callback`.
Whatever port the app prints must be registered in the Google OAuth client.
`http://localhost:3456/...` is already registered from the browser version, so
OAuth "just works" whenever the desktop app can take 3456.

## Mac only for Photos.app features

Reading the library (`~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`),
exporting originals, and adding to albums all go through macOS Photos and
`osascript`. Everything else (triage UI, history, Google offload) is portable;
a Windows/Linux build would need those entry points hidden or replaced.

## Signing / App Store status

Staying unsigned is fine for local use. What blocks distribution grade signing:

- Distributing outside the App Store (without Gatekeeper warnings) needs an
  Apple Developer Program account (paid, ~$99/year) for a Developer ID
  certificate plus notarization. This machine has none, so builds stay
  unsigned (`identity: null` on purpose)
- Mac App Store distribution needs the same paid account, plus the app
  sandbox, which blocks reading Photos.sqlite directly and driving Photos.app
  via AppleScript; the entitlement
  `com.apple.security.temporary-exception.apple-events` is a temporary
  exception Apple may reject in review
- Automation consent (Photos, Apple Events) is per user and cannot be
  pre granted

Practical path later: Apple Developer account, Developer ID + notarization for
outside the App Store first, keep the sandbox off, request Apple Events access
at runtime. App Store submission is a separate, bigger project.

## iOS

There is no iOS version of this app. iOS would be a separate app (SwiftUI or
React Native) talking to the same concepts, because Electron does not run on
iOS and the Photos integration here is macOS specific. Not planned in this
repo.
