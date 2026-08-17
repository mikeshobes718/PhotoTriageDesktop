# 05. Risks and mitigations

## 1. osascript and Automation consent (TCC)

**What can go wrong.** macOS records Automation consent ("App X wants to control Photos") per requesting app and per target app. Three failure modes:

- **Unsigned or ad-hoc signed builds lose consent.** TCC keys grants to the app's code-signing designated requirement. Ad-hoc signatures change between builds, so users get re-prompted or silently denied after every update.
- **Dev mode attributes consent to the wrong app.** Running via `electron .` makes the grant belong to the dev `Electron.app` binary or the terminal, not to your bundled app. Permissions that worked in dev can fail in the packaged app, and vice versa.
- **Child processes inherit, but only from the right parent.** The app already works around one case: macOS refuses Photos library access to a bare CLI tool, so iCloud downloads are routed through Photos.app itself via `export`. Keep that pattern: the `.app` must always be the responsible process.

**Mitigations.**

- Stable bundle identifier (for example `com.phototriage.app`) from day one, and Developer ID signing before any real distribution (Apple Developer Program, $99/year). Stable identity is what makes TCC grants stick.
- Add `NSAppleEventsUsageDescription` to the app plist with a plain sentence ("PhotoTriage creates albums and adds matching photos in your Photos library."). Without this string, macOS kills the app on first osascript call instead of asking.
- Ship a **Permissions preflight** in Settings: run a cheap probe (`osascript -e 'tell application "Photos" to count albums'`), catch the error, and show a fix-it panel with deep links (`x-apple.systempreferences:com.apple.preference.security?Privacy_Automation` and `?Privacy_AllFiles`).
- Never auto-retry osascript in a tight loop after denial; it looks like permission-bombing to users.

## 2. Full Disk Access for Photos.sqlite

**What can go wrong.** Reading `Photos.sqlite` requires Full Disk Access. macOS offers no API to request it; the user must drag the app into the Full Disk Access list manually. Failure shows up as an opaque `SQLITE_CANTOPEN` / authorization error from the sqlite3 CLI.

**Mitigations.**

- Detect the specific open-failure and show a step-by-step grant guide with screenshots, plus a button that opens the correct System Settings pane.
- Offer folder-scan mode as the zero-permission on-ramp so the app is useful before any grants.
- After the user grants FDA, the app usually needs a relaunch for the grant to apply; say so in the guide.

## 3. Gatekeeper and unsigned apps

**What can go wrong.** Any app downloaded from the internet gets the quarantine attribute. Unsigned apps show "cannot be opened because the developer cannot be verified," and most users stop there.

```mermaid
flowchart TD
    DL["User downloads .dmg / .zip"] --> Q{Quarantine set}
    Q --> SIGNED{Developer ID signed<br/>and notarized?}
    SIGNED -->|Yes| OK["Opens with normal first-run dialog"]
    SIGNED -->|No| WARN["Scary Gatekeeper warning,<br/>most users abandon"]
    WARN --> W1["Workaround docs: right-click Open,<br/>or xattr -d com.apple.quarantine<br/>(bad UX, train users to bypass security)"]
    SIGNED -->|later| AUTO["Auto-updates possible<br/>(Sparkle / electron-updater)"]

    style OK fill:#e8f5e9
    style WARN fill:#ffebee
```

**Mitigations (in order of preference).**

1. **Developer ID + notarization** (the real fix): sign with a Developer ID Application certificate, notarize with `notarytool`, staple the ticket. `electron-builder` automates this. Credentials live in CI secrets or the local Keychain, never in the repo (`.gitignore` template already covers `*.p12` and `.notarize*`).
2. **Homebrew Cask** distribution later: still wants notarization for a clean install, but handles updates for free.
3. **Documented quarantine bypass** as a last resort for the earliest test releases only. Never present it as the normal path.

## 4. Google OAuth redirect URIs

**What can go wrong.**

- The current flow pins `http://localhost:3456/api/offload/google/callback`. Google requires the token-exchange `redirect_uri` to byte-match the authorize call (a `localhost` vs `127.0.0.1` mismatch even surfaces as a misleading "invalid client secret" error, already noted in `google-offload.js`).
- A fixed port breaks the moment anything else occupies 3456 on a user's machine.
- Every user of a "Web application" OAuth client must register that exact URI in their own Cloud project: high-friction setup.
- The scope `photoslibrary.appendonly` is a **sensitive scope**. Unverified apps show a "Google hasn't verified this app" warning and cap at 100 test users. Verifying one shared app means Google's review process, a privacy policy URL, and ongoing quota ownership by Mike.

**Mitigations.**

- Switch the packaged app to an OAuth client of type **Desktop app** with the loopback flow: listen on `http://127.0.0.1:<ephemeral-port>/callback`. Desktop-app clients may use any loopback port, so nothing per-user needs registering and port conflicts disappear. Google's own `google-auth-library` has helpers for exactly this.
- Keep the fixed-URI "Web application" flow documented for the dev server only.
- **BYO client for v1 of public release:** each user creates a small Google Cloud project, enables the Photos Library API, creates one Desktop-app client, and pastes the ID and secret into Settings (doc 02). This is standard for open source apps touching sensitive scopes (rclone, gphotos-sync work this way) and keeps verification and quota off Mike.
- **Official shared client later**, only after Google app verification, embedded as a default while keeping BYO as an override.
- Store the refresh token in the secret store (doc 02), not in `.data/google-photos.json` plaintext.

OAuth flow after the fix:

```mermaid
sequenceDiagram
    participant U as User
    participant M as Main process
    participant G as Google

    U->>M: Click "Connect Google Photos"
    M->>M: Start loopback listener on 127.0.0.1:random-port
    M->>G: Open browser: authorize URL (loopback redirect)
    G-->>U: Consent screen (user's own client)
    U->>G: Allow
    G-->>M: Redirect to 127.0.0.1 callback with code
    M->>G: Exchange code (redirect_uri byte-match)
    G-->>M: refresh_token + access_token
    M->>M: Store refresh_token in Keychain/userData store
    M-->>U: Status: Connected
```

## 5. Smaller but real risks

- **Key leakage through errors.** Upstream API errors can echo request headers. Wrap OpenRouter and Google errors and log sanitized versions only.
- **Cost exposure.** Keys are per-user, and the app already has a spend-confirmation threshold; keep it. Never proxy Mike's key for other users, even "temporarily."
- **Privacy disclosure.** Photos (or thumbnails) leave the machine to OpenRouter, and uploads go to Google. The README and first-run wizard must say this plainly.
- **`.data/` privacy.** Results cache maps photo UUIDs to paths and AI judgments. It is user data: excluded by `.gitignore`, moved to `userData` in the Electron build, never uploaded anywhere.
- **Port trust.** Anything on the machine can hit `localhost` servers. Binding to an ephemeral port (doc 01) plus a per-session random token in the UI URL removes drive-by risk from other local apps and browser tabs.
