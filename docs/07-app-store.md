# 07. App Store checklist: Mac App Store and iOS

Audited 2026-08-17 against this repo. This doc is the gap list between the
working Electron app and an App Store presence, plus the iOS reality check.

## Status snapshot

| Item | State today |
|---|---|
| Bundle ID | `com.phototriage.desktop` (set in `package.json`, not yet registered with Apple) |
| Version | `1.0.0` (valid for App Store; bump `buildVersion` per upload) |
| Category | `public.app-category.photography` (already set, correct for both stores) |
| Icon | `build/icon.icns` (all 10 sizes) + `build/icon.png` (1024px), added in this pass. electron-builder picks up `build/icon.icns` automatically |
| Entitlements | `build/entitlements.mac.plist` (Developer ID, sandbox off), `build/entitlements.mas.plist` + `build/entitlements.mas.inherit.plist` (App Store, sandbox on) |
| Signing certs on this Mac | Apple Development certs only (personal team). No distribution certificates |
| MAS build config | `mas` block in `package.json` + `npm run build:mas` script, added in this pass |
| Provisioning profile | Missing. Expected at `build/phototriage-mas.provisionprofile` (gitignored via `provisionprofile/` and `*.mobileprovision` patterns; add `*.provisionprofile` if it ever lands) |

## The fork in the road

```mermaid
flowchart TD
    APP["PhotoTriage.app"] --> CHOICE{Distribution path}
    CHOICE --> MAS["Mac App Store<br/>sandbox REQUIRED"]
    CHOICE --> DEVID["Developer ID + notarization<br/>sandbox optional, direct download"]

    MAS --> B1["BLOCKED: Photos.sqlite read<br/>needs Full Disk Access,<br/>sandboxed apps cannot use it"]
    MAS --> B2["BLOCKED: osascript CLI<br/>sandbox denies process-exec<br/>of /usr/bin/osascript"]
    MAS --> B3["BLOCKED: ~/.Trash moves<br/>outside every sandbox location"]
    MAS --> OK1["WORKS: folder scan, AI triage,<br/>Google Photos offload, history"]

    DEVID --> D1["All features keep working"]
    DEVID --> D2["Needs: Developer ID Application cert<br/>+ notarytool credentials"]
    DEVID --> D3["Gatekeeper opens it cleanly<br/>after notarization + staple"]

    style MAS fill:#ffebee
    style DEVID fill:#e8f5e9
```

## Mac App Store: exact blockers

These are not paperwork. They are features that physically stop working inside
the mandatory App Store sandbox:

1. **Photos.sqlite reads (`server.js`).** The app shells out to
   `sqlite3 -json` against `~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`.
   Reading that file requires Full Disk Access. Sandboxed apps cannot use FDA,
   and App Review rejects apps that require it. There is no entitlement that
   opens another app's library database.
2. **osascript automation (`server.js`, `google-offload.js`, `album-add-queue.js`).**
   Album creation, add-to-album, and iCloud export all run
   `osascript -l JavaScript` against Photos.app. The sandbox denies
   `process-exec` of binaries outside the bundle, so the CLI cannot even start.
   `com.apple.security.automation.apple-events` (included in
   `build/entitlements.mas.plist`) only covers Apple Events sent in-process, and
   Electron has no Apple Events bridge. The alternative,
   `com.apple.security.temporary-exception.apple-events`, is flagged by App
   Review exactly as its name says: temporary.
3. **Move-to-trash (`server.js`).** Rejected originals are moved to
   `~/.Trash` by direct file write. The sandbox allows trashing only through
   `NSFileManager trashItem` on files the app already has access to, which the
   Photos library originals are not.

What survives in a MAS build: folder-scan mode, AI triage over OpenRouter,
Google Photos offload, history and journals. The localhost Express server is
fine once `com.apple.security.network.server` is present (it is, in
`build/entitlements.mas.plist`). A MAS build is therefore a real product, but
it is "folder triage + Google upload", not "Photos.app triage".

Smaller frictions, not blockers:

- **BYO Google client.** Today each user creates their own Google Cloud OAuth
  client (doc 05). App Review may judge that setup too complex under guideline
  2.1 (app completeness). Mitigation: verify one shared Google OAuth client
  before submitting, keep BYO as an override.
- **Architectures.** `sharp` currently has darwin-arm64 prebuilds only. An
  arm64-only MAS app is allowed (Apple Silicon Macs only). To also serve Intel
  Macs, build `--universal` and install both sharp prebuild packages.
- **Native modules.** `sharp`'s `.node` binaries must be signed with the
  distribution cert. electron-builder does this automatically.
- **`asar: false`** is fine for MAS. The spawned `ELECTRON_RUN_AS_NODE`
  children reuse the main binary, which the sandbox permits.

## Files added in this pass

| File | Purpose |
|---|---|
| `build/entitlements.mac.plist` | Hardened Runtime entitlements for Developer ID builds (sandbox off, with the reason documented inside the file) |
| `build/entitlements.mas.plist` | App Store sandbox profile: app-sandbox, network server + client, user-selected files, automation.apple-events |
| `build/entitlements.mas.inherit.plist` | Sandbox inheritance for the spawned Node child servers |
| `build/icon.icns`, `build/icon.png` | App icon, all required sizes |
| `package.json` edits | `mac.entitlements`, `mac.hardenedRuntime`, `NSAppleEventsUsageDescription` (without this string macOS kills the app on first osascript call instead of asking), the `mas` block, and the `build:mas` script |
| `docs/07-app-store.md` | This file |

## What Mike must do (Apple side, cannot be scripted)

One Apple Developer Program membership ($99/year) covers both Mac and iOS.
Never put the Apple ID or its passwords in this repo, in env files, or in CI
logs. Certificates are created in Xcode and live in the login Keychain.

### Path A: Developer ID + notarization (recommended first ship)

1. Xcode, then Settings, then Accounts, then select the team, then Manage
   Certificates, then "+", then **Developer ID Application**.
2. Create notarization credentials at App Store Connect: Users and Access,
   then Integrations, then App Store Connect API, then generate a team key
   (`.p8` download). Store it outside the repo; `.gitignore` already covers
   `*.p8`-adjacent key material via `*.key`.
3. In `package.json`: remove `"identity": null` and add `"notarize": true`
   to the `mac` block. Provide credentials via environment
   (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) at build time.
4. `npm run dist` produces a signed, notarized dmg + zip. Verify with
   `spctl -a -vv dist/*.app` and `stapler validate`.

### Path B: Mac App Store

1. Xcode, Manage Certificates: create **Apple Distribution** (signs the app)
   and **Mac Installer Distribution** (signs the .pkg).
2. developer.apple.com, then Identifiers: register an explicit App ID
   `com.phototriage.desktop`. Once an App ID is used by an App Store Connect
   record it is locked to that account, so register it on the account that
   will sell the app.
3. Profiles: create a **Mac App Store** provisioning profile for that App ID,
   download it to `build/phototriage-mas.provisionprofile` (the path the
   `mas` config already points at).
4. App Store Connect, then My Apps, then New App, then macOS: pick the bundle
   ID, set an SKU (any unique string, never shown to users), and check name
   availability for "PhotoTriage".
5. Store assets: screenshots at 1280x800 or larger (one size class required),
   a privacy policy URL (required: the app sends photo thumbnails to
   OpenRouter and uploads to Google, say so plainly), age rating
   questionnaire, and export compliance. The app uses HTTPS only, so it is
   exempt: answer "no" to non-exempt encryption, or set
   `ITSAppUsesNonExemptEncryption` to false in `extendInfo` before uploading.
6. Build and upload: `npm run build:mas` produces a signed .pkg in `dist/`,
   then upload with the Transporter app or
   `xcrun altool --upload-app --type macos --file dist/*.pkg`.
7. Review notes field: explain that API keys are user-supplied (OpenRouter,
   Google), explain the two TCC prompts (Automation for Photos, folder
   access), and give Apple a demo video. Reviewers reject apps they cannot
   exercise.

## iOS: why this app cannot ship as-is

| Dependency here | iOS reality |
|---|---|
| Node.js (`server.js`, `ai-server.js`, `main.js`) | No Node runtime on iOS. Electron has no iOS port, and embedding a JS runtime to run a server is not a real product path |
| `osascript` / Apple Events | Does not exist on iOS at all |
| `Photos.sqlite` direct reads | iOS exposes no Photos database. All access goes through PhotoKit (`PHPhotoLibrary`) in Swift or Objective-C |
| `sharp` thumbnails | No iOS build. `PHImageManager` delivers thumbnails natively |
| `public/` UI in Chromium | Only `WKWebView` is allowed for web content; the UI could render there, but every Express endpoint behind it would be gone |
| Google Photos upload | Works: plain REST + OAuth via `ASWebAuthenticationSession` |
| OpenRouter classification | Works: plain HTTPS |

What carries over: the classification prompt logic in `openrouter-assist.js`,
the triage UX concepts in `public/index.html`, the Google Photos upload flow
in `google-offload.js` (rewritten to Swift), and the results-cache idea.
Everything else is a rebuild.

### Smallest honest iOS scope

```mermaid
flowchart LR
    subgraph IOS["PhotoTriage for iOS (new SwiftUI app)"]
        PK["PhotoKit<br/>PHPhotoLibrary fetch"] --> GRID["Triage grid<br/>(reuse UX concepts)"]
        GRID --> AI["OpenRouter classify<br/>(reuse prompts, user's key)"]
        AI --> ALB["Album write-back<br/>PHAssetCollectionChangeRequest"]
        GRID --> GP["Google Photos upload<br/>(REST, reuse flow logic)"]
    end
```

A native SwiftUI app that reads the iOS photo library via PhotoKit, runs the
same AI triage with the user's own OpenRouter key, and writes albums with
`PHAssetCollectionChangeRequest`. Notably, iOS can do the album write-back
that the Mac App Store sandbox makes so painful, because PhotoKit is the
supported API there. Google Photos upload is an optional second stage.

An even smaller companion (Google Photos viewer/uploader only) is buildable in
days but has little value: the Google Photos app already backs up. The
differentiated value is the AI triage, so that is the honest v1.

Rebuild list: all of `server.js`, `main.js`, `ai-server.js`,
`album-add-queue.js`, `jobs-store.js`, `app-prefs.js`. Reuse list:
`openrouter-assist.js` prompt construction (ported to Swift), the
`google-offload.js` upload choreography (ported), `public/` visual design
(reimplemented in SwiftUI).

## Checklist, in order

1. Decide Path A vs Path B. Path A (Developer ID) keeps every feature and can
   ship this week; Path B (MAS) ships a reduced product after the sandbox
   work above is accepted or engineered around.
2. Enroll in the Apple Developer Program if not already enrolled.
3. Path A: create the Developer ID Application cert and notarization API key,
   flip `identity`/`notarize` in `package.json`, run `npm run dist`, verify
   with `spctl`.
4. Path B: create both distribution certs, register the App ID, create and
   download the provisioning profile to `build/phototriage-mas.provisionprofile`,
   run `npm run build:mas`, upload via Transporter.
5. App Store Connect record: screenshots, privacy policy URL, age rating,
   export compliance (exempt, HTTPS only).
6. Before any public build: run the publish checklist in doc 03 (no
   `/Users/mike` strings, clean history, placeholders only in `.env.example`).
7. iOS: treat as a separate SwiftUI project. Do not promise it on the Mac
   store page until the PhotoKit prototype classifies a real library.
