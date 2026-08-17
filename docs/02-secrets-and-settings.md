# 02. Where per-user secrets live, and the Settings design

## What secrets exist

| Secret | Used for | Where it lives today (Mike's Mac) |
|---|---|---|
| `OPENROUTER_API_KEY` | AI classification calls | `/Users/mike/Documents/Keys/.env` (hardcoded path) |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Google OAuth | same file |
| Google `refresh_token` / `access_token` | Staying logged into Google Photos | `.data/google-photos.json` (plaintext) |

None of these may ship. The design goal: **a fresh clone of the repo contains zero working credentials, and the app still works for anyone.**

## Where secrets live: the rule

Secrets follow the user, not the code. The correct location is the per-user, per-app directory the OS already protects:

```mermaid
flowchart LR
    subgraph STORAGE["Secret storage (per user, per machine)"]
        direction TB
        KC["macOS Keychain<br/>via Electron safeStorage<br/>(Phase 3, target state)"]
        UD["userData/secrets.json<br/>mode 0600<br/>(Phase 1 and 2, works today)"]
    end

    ENV["Environment variable<br/>(dev override, lowest trust)"] -.-> RES
    KC --> RES["Secrets resolver<br/>(main process only)"]
    UD --> RES
    RES --> SRV["Express routes use key<br/>in memory, never serialize it"]

    LEGACY["Legacy Keys/.env<br/>(Mike's machine only)"] -.->|"one-time opt-in import,<br/>file left untouched"| UD

    style KC fill:#e8f5e9
    style LEGACY fill:#ffebee
```

**Phase 1 and 2 (ship first):** `secrets.json` inside Electron's `userData` dir, which on macOS is `~/Library/Application Support/PhotoTriage/`. Written with `fs.writeFileSync(file, data, { mode: 0o600 })` so only the owning user can read it. Why this first: zero dependencies, works in the plain Node web app too (use `~/.config/phototriage/` or `./.data/` outside the repo as the path when not under Electron), and it gets secrets out of `/Users/mike/...` hardcoded paths.

**Phase 3 (target):** Electron's built-in `safeStorage` API. It encrypts small strings with a key held in the user's login Keychain, so the file on disk is ciphertext and the Keychain holds the key. Why not `keytar`: `keytar` is a native module that went unmaintained; `safeStorage` ships inside Electron and needs no extra build step. Fallback order at runtime: `safeStorage` (if `safeStorage.isEncryptionAvailable()`), else the 0600 file, else environment variable.

**Google tokens:** the `refresh_token` is as sensitive as a password (it mints access tokens indefinitely). It moves from `.data/google-photos.json` into the same secret store. The short-lived `access_token` can stay in memory only.

**Precedence (highest wins):**

1. Environment variable (dev and CI convenience, never set in the packaged app).
2. Keychain / `safeStorage` value.
3. `userData/secrets.json`.
4. Nothing: first-run wizard appears.

## Settings screen design

A new **Settings** tab in the existing UI (works in the web app today, carries into Electron unchanged):

- **OpenRouter section.** Password input for the API key, a link to `https://openrouter.ai/keys` so users can mint their own, a **Test connection** button that calls OpenRouter's `/auth/key` endpoint from the main process, and a status line showing `Configured (ends ...ab12)` or `Not configured`. The UI never receives the full key back.
- **Google Photos section.** Inputs for Client ID and Client Secret (password-style), a **Connect Google Photos** button that starts the OAuth flow, a **Disconnect** button that deletes the stored refresh token, and a status line (`Connected` / `Not connected`). A short setup guide links to the Google Cloud Console steps (see doc 05 for why each user needs their own client for now).
- **Save flow:** renderer sends the new values to the main process over one IPC/POST call, main validates, then stores, then returns only masked status. The renderer keeps no copy.
- **First-run wizard:** if no OpenRouter key exists at startup, the app opens Settings instead of the main UI, with a two-sentence explanation of why the user needs their own key. Why: a silent failure on first scan is the number one source of "app is broken" issues for open source apps with BYO keys.

## First-run flow

```mermaid
sequenceDiagram
    participant U as User
    participant R as Renderer (Settings)
    participant M as Main process
    participant S as Secret store (userData/Keychain)
    participant OR as OpenRouter

    U->>R: Pastes own OPENROUTER_API_KEY
    R->>M: saveSecret("openrouter", key)
    M->>OR: GET /auth/key (validation)
    OR-->>M: 200 OK
    M->>S: store encrypted / 0600 file
    M-->>R: { configured: true, last4: "ab12" }
    Note over R: Full key never returns to UI

    Note over M,S: Later launches: main loads key from S at boot,<br/>all API routes read from memory
```

## Migration off `Keys/.env` (Mike's machine only)

- Shipped code must contain **no** `/Users/mike/...` strings. Grep for `/Users/` before every publish (add it to the publish checklist in doc 03).
- On Mike's machine, offer a one-time **Import existing keys** button that reads the legacy file once, writes into the new store, and leaves the legacy file untouched (never delete a user's key file automatically).
- The `dotenv` hardcoded-path lines in `server.js`, `openrouter-assist.js`, and `ai-server.js` get replaced by the resolver above. Keep `dotenv` support for a local `.env` in dev, since `.gitignore` already excludes it.

## Status note: `env-loader.js` in this folder

This folder now contains a working `env-loader.js` (written by the Electron port workstream). Its precedence is:

1. `PHOTOTRIAGE_ENV_FILE` (the Electron shell points this at an env file inside `userData`).
2. A `.env` beside the app (dev checkout).
3. Mike's legacy `Keys/.env`, read at runtime only if it already exists.

That matches this design with one delta: rung 3 keeps a hardcoded `/Users/mike/...` path in code. Before the repo goes public, remove that rung from shipped builds (or gate it behind an explicit dev flag), because the publish checklist in doc 03 greps for `/Users/mike` and expects zero hits. Rung 1 plus the Settings screen (which writes to the `userData` env file) fully replace it for real users.

## Hard rules

1. No real key in any committed file, including docs and tests. Use `sk-or-your-key-here` style placeholders.
2. No key in logs. Scrub `Authorization` headers from request logging.
3. No key in HTTP responses, SSE streams, or error messages (upstream errors can echo request details; wrap them).
4. `settings.json` in `.data/` already has a `SECRET_KEY_RE` guard that refuses to persist secret-looking keys; keep that guard and extend it to any new settings store.
