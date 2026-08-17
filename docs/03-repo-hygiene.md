# 03. Repo hygiene: `.gitignore`, history audit, publish checklist

## What must be in `.gitignore` and why

The template lives at the root of this folder (`.gitignore`). Line groups, with the reason for each:

| Group | Examples | Why it matters |
|---|---|---|
| Dependencies | `node_modules/` | Huge, machine-specific, restorable from `package.json`. |
| Env files | `.env`, `.env.*` | The classic secret leak. `!.env.example` re-allows the placeholder template. |
| Key material | `*.pem`, `*.key`, `*.p12`, `*.cer`, `*.mobileprovision`, `certificates/` | Apple signing certs and provisioning profiles. A leaked `.p12` lets anyone sign apps as you. |
| App secrets store | `secrets.json`, `google-photos.json`, `Keys/` | Per-user tokens and the legacy key file. |
| App data | `.data/`, `userData/`, `results*.json`, `offload-jobs.json`, `phash*.json`, `*.log` | Contains photo UUIDs, file paths, album names, and (today) Google tokens. Private user data, and logs can echo request details. |
| Build output | `dist/`, `out/`, `release/` | Electron packager output. Also where a signed `.app` lands; artifacts belong in Releases, not git. |
| OS junk | `.DS_Store`, `Thumbs.db` | Noise in every diff. |
| Photo libraries | `*.photoslibrary/` | A user testing inside the repo folder should never accidentally commit gigabytes of personal photos. |

The existing `PhotoTriageWeb/.gitignore` already covers `.data/`, `.env*`, `Keys/`, `*.photoslibrary/`, and logs. The template here adds the Electron-era items (build output, signing material, the new secret store files) so it is ready for the public repo.

## History audit (run 2026-08-17, before this design was written)

Verified on `PhotoTriageWeb` (branch `main`, remote `github.com/mikeshobes718/PhotoTriageWeb`, currently private):

- No `.env`, `Keys/`, or `.data/` path was ever committed.
- No OpenRouter key pattern appears in any commit.
- Conclusion: history is clean, so a simple public flip is safe from a secret-leak standpoint. **Re-run this audit right before flipping public**, because one careless future commit changes the answer.

Repeat-audit commands:

```bash
git log --all --oneline -- .env .env.local Keys/ .data/
git grep -l "sk-or" $(git rev-list --all)
```

Both must print nothing.

If a secret ever does land in history: deleting the file in a new commit is **not** enough, the old commit still has it. Rotate the key immediately (OpenRouter dashboard, Google Cloud Console), then rewrite history with `git filter-repo` and force-push. Rotation first, always: assume any pushed key is compromised within minutes (scrapers watch public pushes).

## Publish checklist (run in order)

1. `git grep -rn "/Users/mike" -- . ':(exclude).git'` returns nothing. Hardcoded personal paths are both a privacy leak and a bug for every other user.
2. History audit above returns nothing.
3. `.gitignore` from this package is in place; `git status` shows no untracked data files.
4. `.env.example` has placeholders only (open it and read every line).
5. `LICENSE` placeholder replaced with a real license (doc 06), or repo stays private.
6. README updated: setup instructions describe bringing your own keys (doc 02), not Mike's.
7. After flipping public: rotate `OPENROUTER_API_KEY` and the Google OAuth client secret anyway if there is any doubt about past exposure (for example if the repo was ever public, or the key ever appeared in a screenshot, log, or issue).

## Optional but recommended

- **GitHub push protection** (repo Settings, then Code security): GitHub scans pushes for known secret formats and blocks them. Free for public repos.
- **A `SECURITY.md`** stating that key-leak reports go to a private email, not public issues.
- **Dependabot or `npm audit` in CI**: the dependency list is small (`express`, `sharp`, `dotenv`), so this is nearly free to keep green.
