// Resolves the secrets file without ever requiring one to exist.
// Priority order (dotenv never overrides a var that is already set):
//   1. the per-user store (PHOTOTRIAGE_ENV_FILE under the desktop shell,
//      otherwise a .env inside the data dir)
//   2. a .env sitting beside the app (dev checkout)
// Mike's legacy Keys/.env is not read here. secrets-store imports it once,
// on first run only, into the per-user store.
const fs = require("fs");
const path = require("path");
const secrets = require("./secrets-store");

function load() {
  const candidates = [
    secrets.storeFile(),
    path.join(__dirname, ".env"),
  ];
  let loaded = null;
  for (const file of candidates) {
    try {
      if (!file || !fs.existsSync(file)) continue;
      require("dotenv").config({ path: file });
      if (!loaded) loaded = file;
    } catch {}
  }
  try { secrets.importLegacyIfNeeded(); } catch {}
  return loaded;
}

module.exports = { load };
