// Resolves the secrets file without ever requiring one to exist.
// Priority order (dotenv never overrides a var that is already set):
//   1. PHOTOTRIAGE_ENV_FILE (the Electron shell points this at userData/.env)
//   2. a .env sitting beside the app (dev checkout)
//   3. Mike's personal Keys/.env, read at runtime only if it already exists
//      on this Mac. Its contents are never copied into this repo.
const fs = require("fs");
const path = require("path");

function load() {
  const candidates = [
    process.env.PHOTOTRIAGE_ENV_FILE,
    path.join(__dirname, ".env"),
    "/Users/mike/Documents/Keys/.env",
  ].filter(Boolean);
  let loaded = null;
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      require("dotenv").config({ path: file });
      if (!loaded) loaded = file;
    } catch {}
  }
  return loaded;
}

module.exports = { load };
