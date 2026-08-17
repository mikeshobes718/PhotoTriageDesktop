# 01. Target Electron architecture

## Why Electron (and why not just publish the web app as-is)

The current app is a Node/Express server on `localhost:3456` plus a single page UI. For other Mac users this has three problems:

1. Users must install Node and run a terminal command. That filters out almost everyone.
2. The server trusts that only the local user can reach it. On a shared machine or misconfigured network, any process or browser tab can call its endpoints, including the ones that shell out to Photos.
3. Secrets come from a hardcoded path on Mike's machine (`/Users/mike/Documents/Keys/.env`), which cannot exist on anyone else's.

Electron wraps the same code in a real `.app`: double-click to run, its own identity for macOS permissions, and a safe place to store per-user secrets.

## Process model

```mermaid
flowchart TB
    subgraph APP["PhotoTriage.app (Electron)"]
        MAIN["Main process<br/>(Node.js: Express server, osascript,<br/>sqlite reads, secrets store)"]
        REND["Renderer process<br/>(existing public/index.html UI,<br/>no Node access)"]
        MAIN <-->|"IPC: settings, secrets (masked)"| REND
    end

    MAIN -->|"osascript (JXA)"| PHOTOS["Photos.app"]
    MAIN -->|"sqlite3 -json (read-only)"| DB["Photos.sqlite"]
    MAIN -->|"HTTPS + OAuth"| GOOGLE["Google Photos API"]
    MAIN -->|"HTTPS (user's key)"| OR["OpenRouter API"]
    MAIN -->|"encrypted store"| KC["macOS Keychain<br/>(via safeStorage)"]
    MAIN -->|"0600 file fallback"| UD["userData dir<br/>~/Library/Application Support/PhotoTriage"]

    style KC fill:#e8f5e9
    style UD fill:#fff8e1
```

Key decisions:

- **Express stays, but binds to an ephemeral port on `127.0.0.1` only.** Hardcoding `3456` breaks when anything else uses that port, and fixed ports on shared machines invite cross-app probing. The main process asks the OS for a free port (`server.listen(0, '127.0.0.1')`), then loads that URL into the renderer window. Why: Server-Sent Events (the live progress UI) work fine over HTTP in Electron, so the entire frontend survives unchanged.
- **All privileged work stays in the main process.** The renderer talks to the Express API exactly as today. Secrets never appear in any HTTP response except masked status (`configured: true`, last 4 characters).
- **`sharp` needs an Electron rebuild.** `sharp` ships native binaries compiled for Node's ABI; Electron has a different ABI. Add `@electron/rebuild` (or rely on `electron-builder` prebuilds) to the packaging step, otherwise the app crashes on first image load. This is the single most common Electron port failure.
- **One server, not two.** `ai-server.js` (a second tiny server) should fold into the main Express app so there is exactly one port and one permission identity.
- **macOS permission identity comes from the bundle.** Today the terminal or IDE that launched `node server.js` owns the TCC grants. In Electron the `.app` bundle owns them, which is stable across launches as long as the bundle ID and signing identity are stable (see `docs/05-risks.md`).

## What carries over unchanged

- `server.js` route handlers, `google-offload.js`, `openrouter-assist.js`, `album-add-queue.js`, `app-prefs.js`, `jobs-store.js`, and all of `public/` work as-is inside the main process, minus the secret-loading changes in doc 02.
- The `.data/` cache format (`results.json`, job stores) can move to the `userData` dir without schema changes.

## Phased plan

1. **Phase 1: repo-safe web app.** Land the secret-store abstraction and Settings screen in the current web app. This alone makes GitHub-safe publishing possible.
2. **Phase 2: Electron shell.** Wrap the same server in Electron, move `.data/` to `userData`, ephemeral port.
3. **Phase 3: Keychain.** Swap the file-based secret store for `safeStorage` encryption.
4. **Phase 4: distribution.** Developer ID signing, notarization, auto-updates.
