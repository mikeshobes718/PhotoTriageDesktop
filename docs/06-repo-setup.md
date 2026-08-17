# 06. Repo setup: name, license, templates

## Recommended repo name

**`phototriage`** (lowercase, one word) for the public repository.

Why:

- Lowercase, hyphen-free names are the path of least resistance for clones, package managers, and Homebrew later.
- "Web" no longer describes the product once the Electron shell lands; keeping `PhotoTriageWeb` public would freeze a transitional name into URLs people bookmark.
- The current private repo `mikeshobes718/PhotoTriageWeb` can stay as the working repo. When the Electron port is ready, publish `phototriage` fresh (or rename on GitHub, which keeps redirects working).
- Note: the existing README points at `github.com/mikeshobes718/PhotoTriage.git` while the actual remote is `PhotoTriageWeb.git`. Fix that mismatch in whichever repo survives.

## License

A `LICENSE` placeholder file exists at the root of this folder. It deliberately contains **no license text**, because picking a license is a legal choice only the maintainer should make.

What to know before choosing:

- **No license file at all means "all rights reserved."** People can view public code on GitHub but cannot legally copy, modify, or redistribute it. If the goal is "other Mac users can use and contribute," a license is required.
- **MIT** is the common choice for small tools: permissive, one page, everyone understands it.
- **GPL-3.0** if you want derivatives to stay open source.
- Pick at `https://choosealicense.com`, paste the full text into `LICENSE`, fill in year and holder name.

Do not flip the repo public while the placeholder is still there unless "all rights reserved" is the intended state.

## Issue templates (optional)

Two minimal GitHub templates are included under `.github/ISSUE_TEMPLATE/`:

- `bug_report.md`: asks for macOS version, app version, permission state, and log excerpts, with an explicit warning not to paste API keys or tokens (bug reports are the most common accidental leak channel once a repo is public).
- `feature_request.md`: short problem-first format.

They are optional. GitHub works fine without them, but the "do not paste secrets" warning alone justifies the bug template for this app.

## Other repo furniture worth having (not included, low priority)

- `SECURITY.md`: one paragraph saying key-leak reports go to a private address, not issues.
- `CODEOWNERS`: only useful once outside contributors appear.
- GitHub Releases for signed `.dmg` builds, wired to the notarization pipeline in doc 05.
