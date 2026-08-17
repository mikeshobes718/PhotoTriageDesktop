# 04. Platform matrix: what is Mac-only vs cross-platform

## The split

```mermaid
flowchart TB
    subgraph MACONLY["Mac-only (gate behind process.platform === 'darwin')"]
        A1["Photos.sqlite reads<br/>(sqlite3 CLI on<br/>~/Pictures/Photos Library.photoslibrary)"]
        A2["osascript JXA<br/>(album create, add to album,<br/>iCloud export via Photos.app)"]
        A3["TCC permissions<br/>(Full Disk Access, Automation)"]
        A4["~/.Trash moves"]
        A5[".app launcher / Electron shell<br/>(per-OS packaging)"]
    end

    subgraph XPLAT["Cross-platform (works anywhere Node runs)"]
        B1["Express server + SSE progress UI"]
        B2["OpenRouter AI classification"]
        B3["Results cache + job stores (JSON)"]
        B4["Folder scan mode<br/>(any directory of images)"]
        B5["Google Photos upload pipeline<br/>(OAuth + REST upload)"]
        B6["sharp image processing<br/>(per-platform prebuilds)"]
    end

    A1 --> C["Photo source abstraction"]
    B4 --> C
    C --> B2
    A2 -.->|"album sync, Mac only"| B1
    C --> B5

    style MACONLY fill:#ffebee
    style XPLAT fill:#e8f5e9
```

## Mac-only, item by item

| Feature | Where | Why it is Mac-only |
|---|---|---|
| Photos library database read | `server.js` (shells out to `sqlite3 -json` against `~/Pictures/Photos Library.photoslibrary/database/Photos.sqlite`) | The database, its schema, and the path are Apple Photos internals. Read-only access also requires Full Disk Access. |
| Album create / add photos | `server.js`, `album-add-queue.js` (`osascript -l JavaScript`) | AppleScript/JXA automation of Photos.app exists only on macOS, and requires Automation consent (see doc 05). |
| iCloud-only photo download | `server.js` (`exportFromPhotos` via osascript telling Photos.app to export) | Deliberately routes through Photos.app because macOS will not grant Photos library access to a standalone CLI tool. |
| Move-to-trash | `server.js` (`~/.Trash` move) | Trivially portable later (Linux uses XDG trash), but the current path is Mac-shaped. |
| Permissions model | README requirements | Full Disk Access and Automation are TCC concepts; there is no Windows/Linux equivalent step. |

## Cross-platform, item by item

| Feature | Where | Notes |
|---|---|---|
| Web UI + SSE | `public/`, Express routes in `server.js` | Browser tech, no Mac dependency. |
| AI classification | `openrouter-assist.js`, classification routes in `server.js` | Plain HTTPS to OpenRouter. |
| Google Photos offload | `google-offload.js` | OAuth + REST upload is fully portable. Only its photo-source half (exporting from Photos.app) is Mac-bound; a folder-based source would make offload work anywhere. |
| Folder scan mode | `server.js` | Already the non-Photos path; it is the natural cross-platform story. |
| `sharp` thumbnails | `server.js`, `google-offload.js` | Cross-platform, but ships per-OS native binaries; packaging must include the right prebuild (and an Electron ABI rebuild, see doc 01). |

## Design rule going forward

Introduce a thin **photo source** seam: `PhotosAppSource` (Mac) and `FolderSource` (portable), both yielding the same `{ id, filePath, cleanup() }` items. Today the code interleaves Photos-specific queries with scan logic; pulling that behind one interface is what makes a Windows/Linux folder-scanner build possible without forking the app. Everything downstream (classification, caching, Google upload) already only needs a file path.

Practical consequence: the first public release can honestly say "macOS only" while the codebase stays structured so that "Windows: folder scan + Google upload" is a small later project, not a rewrite.
