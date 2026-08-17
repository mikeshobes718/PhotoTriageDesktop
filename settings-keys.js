// Settings endpoints for per-user API keys. The full key never leaves the
// server: GET returns masked status only, and the test endpoints answer with
// ok/message, never echoing request values back.
const fs = require("fs");
const path = require("path");
const secrets = require("./secrets-store");

const OPENROUTER_AUTH_KEY_URL = "https://openrouter.ai/api/v1/auth/key";
const GOOGLE_DISCOVERY_URL = "https://accounts.google.com/.well-known/openid-configuration";
const TEST_TIMEOUT_MS = 12000;

function redirectUri() {
  const origin = process.env.PHOTOTRIAGE_PUBLIC_ORIGIN || "http://localhost:3456";
  return origin.replace(/\/+$/, "") + "/api/offload/google/callback";
}

function dataDir() {
  return process.env.PHOTOTRIAGE_DATA_DIR
    ? path.resolve(process.env.PHOTOTRIAGE_DATA_DIR)
    : path.join(__dirname, ".data");
}

function googleConnected() {
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dataDir(), "google-photos.json"), "utf-8"));
    return !!(t && t.refresh_token);
  } catch {
    return false;
  }
}

function payload() {
  const s = secrets.status();
  return {
    openrouter: s.OPENROUTER_API_KEY,
    googleClientId: s.GOOGLE_CLIENT_ID,
    googleClientSecret: s.GOOGLE_CLIENT_SECRET,
    googleConnected: googleConnected(),
    redirectUri: redirectUri(),
  };
}

async function testOpenRouter(key) {
  let res;
  try {
    res = await fetch(OPENROUTER_AUTH_KEY_URL, {
      headers: { Authorization: "Bearer " + key },
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
  } catch (e) {
    const timed = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ok: false, message: timed ? "OpenRouter timed out. Check your connection." : "Could not reach OpenRouter. Check your connection." };
  }
  let data = {};
  try { data = await res.json(); } catch {}
  if (res.status === 401 || res.status === 403) {
    return { ok: false, message: "OpenRouter rejected this key. Check for a typo and try again." };
  }
  if (!res.ok) {
    return { ok: false, message: "OpenRouter answered with status " + res.status + ". Try again shortly." };
  }
  const d = data.data || {};
  const parts = ["Key works."];
  if (typeof d.usage === "number") {
    const limit = typeof d.limit === "number" && d.limit > 0 ? " of $" + d.limit.toFixed(2) + " limit" : "";
    parts.push("Used $" + d.usage.toFixed(2) + limit + ".");
  }
  return { ok: true, message: parts.join(" ") };
}

async function testGoogle(id, secret) {
  const checks = [];
  const idOk = /^\d{10,}-[a-z0-9]+\.apps\.googleusercontent\.com$/i.test(id);
  checks.push({
    ok: idOk,
    message: idOk
      ? "Client ID format looks right."
      : "Client ID should end in .apps.googleusercontent.com. Copy it again from Google Cloud Console.",
  });
  const secretOk = /^GOCSPX-\S+$/.test(secret);
  checks.push({
    ok: secretOk,
    message: secretOk
      ? "Client Secret format looks right."
      : "Client Secret usually starts with GOCSPX-. Copy it again from Google Cloud Console.",
  });
  let reachable = false;
  try {
    const res = await fetch(GOOGLE_DISCOVERY_URL, { signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
    reachable = res.ok;
  } catch {}
  checks.push({
    ok: reachable,
    message: reachable ? "Google sign-in endpoint is reachable." : "Could not reach Google. Check your connection.",
  });
  return {
    ok: checks.every((c) => c.ok),
    checks,
    redirectUri: redirectUri(),
  };
}

function register(app) {
  app.get("/api/settings/keys", (_req, res) => {
    res.json(payload());
  });

  app.post("/api/settings/keys", (req, res) => {
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
    const updates = {};
    if (Object.prototype.hasOwnProperty.call(body, "openrouterApiKey")) updates.OPENROUTER_API_KEY = body.openrouterApiKey;
    if (Object.prototype.hasOwnProperty.call(body, "googleClientId")) updates.GOOGLE_CLIENT_ID = body.googleClientId;
    if (Object.prototype.hasOwnProperty.call(body, "googleClientSecret")) updates.GOOGLE_CLIENT_SECRET = body.googleClientSecret;
    if (!Object.keys(updates).length) return res.status(400).json({ error: "Nothing to save." });
    for (const k of Object.keys(updates)) {
      if (typeof updates[k] === "string" && updates[k].length > 512) {
        return res.status(400).json({ error: "Value too long." });
      }
    }
    try {
      secrets.save(updates);
    } catch (e) {
      return res.status(500).json({ error: "Could not save keys: " + e.message });
    }
    res.json(payload());
  });

  app.post("/api/settings/keys/test/openrouter", async (req, res) => {
    const fromBody = req.body && typeof req.body.openrouterApiKey === "string" ? req.body.openrouterApiKey.trim() : "";
    const key = fromBody || secrets.get("OPENROUTER_API_KEY");
    if (!key) return res.status(400).json({ ok: false, message: "Paste your OpenRouter key first." });
    res.json(await testOpenRouter(key));
  });

  app.post("/api/settings/keys/test/google", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const id = (typeof body.googleClientId === "string" && body.googleClientId.trim()) || secrets.get("GOOGLE_CLIENT_ID");
    const secret = (typeof body.googleClientSecret === "string" && body.googleClientSecret.trim()) || secrets.get("GOOGLE_CLIENT_SECRET");
    if (!id || !secret) {
      return res.status(400).json({ ok: false, message: "Enter both the Client ID and Client Secret first." });
    }
    res.json(await testGoogle(id, secret));
  });
}

module.exports = { register };
