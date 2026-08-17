const http = require("http");
const express = require("express");
require("./env-loader").load();
const { register } = require("./openrouter-assist");

const PORT = Number(process.env.PHOTOTRIAGE_AI_PORT || process.env.AI_PORT || 3457);
const MAIN_PORT = Number(process.env.PHOTOTRIAGE_PORT || process.env.PORT || 3456);
const ALLOW_ORIGINS = new Set([
  "http://localhost:" + MAIN_PORT,
  "http://127.0.0.1:" + MAIN_PORT,
]);

const app = express();
app.use((req, res, next) => {
  const origin = String(req.headers.origin || "");
  const allowed = ALLOW_ORIGINS.has(origin);
  res.setHeader("Access-Control-Allow-Origin", allowed ? origin : "http://localhost:" + MAIN_PORT);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: "4mb" }));
register(app, { sidecar: true });

function listen(host) {
  const server = http.createServer(app);
  server.on("error", (err) => {
    if (host === "::1" && err && err.code === "EADDRINUSE") return;
    console.error("AI sidecar listen error on " + host + ":" + PORT, err && err.message);
  });
  server.listen(PORT, host, () => {
    if (host === "127.0.0.1") {
      console.log("PhotoTriage AI sidecar at http://127.0.0.1:" + PORT);
      console.log("API key loaded: " + (process.env.OPENROUTER_API_KEY ? "Yes" : "NO. Open Settings in the app to add one"));
    }
  });
  return server;
}

listen("127.0.0.1");
listen("::1");
