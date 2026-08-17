const path = require("path");
require("./env-loader").load();
const secrets = require("./secrets-store");
const { createPrefs } = require("./app-prefs");

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_ASSIST_MODEL = "openai/gpt-4o-mini";
const TIMEOUT_MS = 25000;
const DATA_DIR = process.env.PHOTOTRIAGE_DATA_DIR
  ? path.resolve(process.env.PHOTOTRIAGE_DATA_DIR)
  : path.join(__dirname, ".data");
const prefs = createPrefs(DATA_DIR);

const DEFAULT_VISION_MODEL = "openai/gpt-4o-mini";
const VISION_FALLBACKS = ["google/gemini-2.5-flash", "google/gemini-3.1-flash-lite"];
const MAX_IMAGE_CHARS = 850000;

const COACH_RULES = [
  "You are PhotoTriage's in-app assistant.",
  "You can answer ANY question: the current date and time, general knowledge, math, how PhotoTriage works, and what to click next.",
  "When a screenshot is attached, you CAN see the PhotoTriage web page in this browser tab only. You cannot see the rest of the user's computer or other apps.",
  "When they ask if you can see their screen, describe that PhotoTriage page: progress percent, Offload, counts, and visible buttons.",
  "When the question is about this app or a live job, use the screenshot if present plus the app context (Offload, Rules, duplicates, history, settings) and tell them the next click.",
  "When the question is not about the app, just answer helpfully. Do not refuse as off-topic. Do not pivot to Offload leftover unless they asked about Offload.",
  "Be short and direct.",
  "Never tell them to script-delete photos.",
  "Never invent billed costs.",
  "Offload showing $0 classify is normal when results are cached.",
  "A Google album caps at 20,000 photos.",
  "Continue leftover uses a NEW Google album name. Do not reuse the full album.",
  "Do not Remove from Apple until leftover photos are on Google.",
  "If Offload is live (uploading, waiting_batch, batch_create, waiting_google, continue_failed, continue_rest), coach THAT phase when they ask about Offload.",
  "Do not show leftover album-full CTA while a continue upload into album 2 is running.",
  "While a Google batchCreate is in flight: leave it running, do not Cancel, do not Remove from Apple yet.",
  "Modes: rules, duplicates, offload, history, settings.",
  "You do not classify photos and you do not start jobs.",
  "Never use em dashes.",
].join(" ");

const ACTION_HINT = [
  "Action ids the UI understands: connect-google, start-offload, resume-offload,",
  "continue-leftover, retry-failed, open-photos, mark-deleted, start-rules,",
  "start-duplicates, open-settings, name-album.",
  "Only include mark-deleted when leftover is 0 and uploads already succeeded.",
].join(" ");

function getAssistModel() {
  try {
    const id = prefs.getSettings().assistModelId;
    if (typeof id === "string" && id.trim()) return id.trim();
  } catch {}
  return DEFAULT_ASSIST_MODEL;
}

function visionModelId() {
  const id = getAssistModel();
  if (/gpt-4o|gpt-4\.1|gpt-5|gemini|claude|qwen.*vl|llama.*vision/i.test(id)) return id;
  return DEFAULT_VISION_MODEL;
}

function sanitizeImage(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (s.length < 32 || s.length > MAX_IMAGE_CHARS) return "";
  if (!/^data:image\/jpe?g;base64,/i.test(s)) return "";
  const b64 = s.replace(/^data:image\/jpe?g;base64,/i, "").replace(/\s+/g, "");
  if (!b64 || /[^A-Za-z0-9+/=]/.test(b64)) return "";
  return "data:image/jpeg;base64," + b64;
}

function withImage(messages, image) {
  if (!image) return messages;
  const out = messages.map((m) => ({ role: m.role, content: m.content }));
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role !== "user") continue;
    const text = typeof out[i].content === "string" && out[i].content.trim()
      ? out[i].content
      : "What do you see on this PhotoTriage page?";
    out[i] = {
      role: "user",
      content: [
        { type: "text", text },
        { type: "image_url", image_url: { url: image } },
      ],
    };
    return out;
  }
  out.push({
    role: "user",
    content: [
      { type: "text", text: "What do you see on this PhotoTriage page?" },
      { type: "image_url", image_url: { url: image } },
    ],
  });
  return out;
}

function isScreenQuestion(s) {
  const q = normQuestion(s);
  if (!q) return false;
  if (/\bcan you see\b/.test(q)) return true;
  if (/\bwhat do you see\b/.test(q)) return true;
  if (/\blook at (?:my |the )?(?:screen|page|ui)\b/.test(q)) return true;
  if (/\bsee (?:my |the )?(?:screen|page)\b/.test(q)) return true;
  if (/\bscreenshot\b/.test(q)) return true;
  if (/\bwhat(?:'?s| is) on (?:my |the )?screen\b/.test(q)) return true;
  return false;
}

function visionHint(hasImage) {
  if (hasImage) {
    return "You CAN see the attached screenshot of the PhotoTriage web page in this browser tab only. You cannot see the rest of the user's computer or other apps. When they ask if you can see their screen, describe what you see on the PhotoTriage page (progress percent, Offload, counts, buttons). Still answer general questions. Use context.today for the date.";
  }
  return "No screenshot is attached this turn. Use the JSON app context. Do not claim you can see their screen.";
}

function hasKey() {
  return !!secrets.get("OPENROUTER_API_KEY");
}

function compactContext(value, depth) {
  if (value == null) return value;
  if (depth > 5) return "[...]";
  if (typeof value !== "object") {
    if (typeof value === "string" && value.length > 400) return value.slice(0, 400) + "...";
    return value;
  }
  if (Array.isArray(value)) {
    const sample = value.slice(0, 16).map((x) => compactContext(x, depth + 1));
    if (value.length > 16) sample.push({ _more: value.length - 16 });
    return sample;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/^(items|uuids|matchUUIDs|filePath|b64|image|thumbnail|authorization|apiKey|token|secret)$/i.test(k)) {
      out[k] = Array.isArray(v) ? { count: v.length } : "[omitted]";
      continue;
    }
    out[k] = compactContext(v, depth + 1);
  }
  return out;
}

function extractJson(content) {
  if (!content || typeof content !== "string") throw new Error("empty");
  try { return JSON.parse(content); } catch {}
  const m = content.match(/\{[\s\S]*\}/);
  if (m) return JSON.parse(m[0]);
  throw new Error("no JSON");
}

function asString(v, fallback) {
  if (v == null) return fallback;
  return String(v);
}

function asStringList(v, cap) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x || "").trim()).filter(Boolean).slice(0, cap);
}

function visionModelList(opts) {
  const primary = (opts && opts.model) || (opts && opts.vision ? visionModelId() : getAssistModel());
  const list = [primary];
  if (opts && opts.vision) {
    [visionModelId(), DEFAULT_VISION_MODEL].concat(VISION_FALLBACKS).forEach((id) => {
      if (id && list.indexOf(id) === -1) list.push(id);
    });
  }
  return list;
}

function isVisionUnsupported(data) {
  const blob = JSON.stringify(data || {}).toLowerCase();
  return /image|vision|multimodal|media type|does not support|unsupported/.test(blob);
}

async function openRouterChatOnce(messages, opts, model) {
  const apiKey = secrets.get("OPENROUTER_API_KEY");
  if (!apiKey) {
    const err = new Error("No OpenRouter API key yet. Open Settings and add your key first.");
    err.status = 500;
    throw err;
  }
  const json = !!(opts && opts.json);
  const maxTokens = (opts && opts.maxTokens) || 700;
  const temperature = (opts && opts.temperature) != null ? opts.temperature : 0.3;
  const body = {
    model: model || getAssistModel(),
    messages,
    max_tokens: maxTokens,
    temperature,
  };
  if (json) body.response_format = { type: "json_object" };

  let apiRes;
  try {
    apiRes = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "http://localhost:3456",
        "X-Title": "PhotoTriage",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const timed = e && (e.name === "TimeoutError" || e.name === "AbortError" || /timeout/i.test(e.message || ""));
    const err = new Error(timed ? "OpenRouter timed out. Try again." : "OpenRouter request failed. Try again.");
    err.status = 502;
    err.timed = !!timed;
    throw err;
  }

  let data = {};
  try { data = await apiRes.json(); } catch { data = {}; }
  if (!apiRes.ok) {
    let msg = "OpenRouter request failed. Try again.";
    if (apiRes.status === 401 || apiRes.status === 403) msg = "OPENROUTER_API_KEY is invalid.";
    else if (apiRes.status === 402) msg = "OpenRouter credits are exhausted.";
    else if (apiRes.status === 429) msg = "OpenRouter is rate limited. Try again shortly.";
    const err = new Error(msg);
    err.status = 502;
    err.httpStatus = apiRes.status;
    err.auth = apiRes.status === 401 || apiRes.status === 402 || apiRes.status === 403;
    err.visionFail = isVisionUnsupported(data);
    throw err;
  }
  const text = data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content
    : "";
  return String(text || "").trim();
}

async function openRouterChat(messages, opts) {
  const models = visionModelList(opts);
  let lastErr = null;
  for (let i = 0; i < models.length; i++) {
    try {
      return await openRouterChatOnce(messages, opts, models[i]);
    } catch (e) {
      lastErr = e;
      if (e && (e.auth || e.timed)) throw e;
      const canRetry = opts && opts.vision && i < models.length - 1 && (e.visionFail || e.httpStatus === 400 || e.httpStatus === 404 || e.httpStatus === 422);
      if (!canRetry) throw e;
    }
  }
  throw lastErr || new Error("OpenRouter request failed. Try again.");
}

function sendError(res, status, message) {
  res.status(status).json({ error: message });
}

function wrap(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (e) {
      const status = e && e.status ? e.status : 502;
      const message = (e && e.message) || "OpenRouter request failed. Try again.";
      sendError(res, status, message);
    }
  };
}

function clockFromContext(context) {
  const ctx = context && typeof context === "object" ? context : {};
  const d = new Date();
  const now = typeof ctx.now === "string" && ctx.now.trim() ? ctx.now.trim() : d.toISOString();
  const today = typeof ctx.today === "string" && ctx.today.trim()
    ? ctx.today.trim()
    : d.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  return { now, today };
}

function withClock(context) {
  const ctx = context && typeof context === "object" ? { ...context } : {};
  const clock = clockFromContext(ctx);
  ctx.now = clock.now;
  ctx.today = clock.today;
  return ctx;
}

function dateInstruction(context) {
  const clock = clockFromContext(context);
  return [
    "Today is " + clock.today + ". Current time ISO: " + clock.now + ".",
    "You know the current date and time from this prompt. Never say you cannot know the date, never say you have no access to the current date, and never tell them to check their device for the date.",
  ].join(" ");
}

function assistSystem(context, extra) {
  return [COACH_RULES, dateInstruction(context), extra || ""].filter(Boolean).join(" ");
}

function contextBlock(context) {
  return "Current app context (JSON):\n" + JSON.stringify(compactContext(withClock(context || {})), null, 2);
}

function jobFromContext(context) {
  const ctx = context && typeof context === "object" ? context : {};
  if (ctx.job && typeof ctx.job === "object") return ctx.job;
  if (ctx.offload && typeof ctx.offload === "object") return ctx.offload;
  return {};
}

function offloadLiveInfo(context) {
  const ctx = context && typeof context === "object" ? context : {};
  const job = jobFromContext(ctx);
  const phase = String(ctx.livePhase || job.phase || "").trim();
  const status = String(job.status || "").toLowerCase();
  const liveHint = /^(uploading|waiting_batch|batch_create|waiting_google|exporting|continue_failed|continue_rest|retrying_failed|retrying_leftover)$/i.test(phase);
  const live = !!(job.live === true || status === "running" || status === "live" || liveHint
    || Number(job.inFlight) > 0);
  if (live && phase !== "album_full") {
    return { live: true, phase: phase || "uploading", job };
  }
  return { live: false, phase, job };
}

function localLiveCoach(context) {
  const info = offloadLiveInfo(context);
  if (!info.live) return null;
  const n = Number(info.job.batchSize || info.job.albumBatchSize || 50) || 50;
  const waiting = /waiting_batch|batch_create|waiting_google|uploading|continue_/i.test(info.phase);
  if (!waiting) return null;
  return {
    title: "Leave this run",
    body: "Leave this run. Waiting on a Google batch of " + n + ". Do not Cancel. Do not Remove from Apple yet.",
    steps: [
      "Leave Offload running.",
      "Waiting on a Google batch of " + n + ".",
      "Do not press Cancel.",
      "Do not Remove from Apple yet.",
    ],
    actions: [],
  };
}

function localLiveNarrate(context) {
  const info = offloadLiveInfo(context);
  if (!info.live) return "";
  const n = Number(info.job.batchSize || info.job.albumBatchSize || 50) || 50;
  if (info.phase === "waiting_batch") return "Filling a Google batch of " + n + ".";
  if (info.phase === "batch_create") return "Waiting on a Google batchCreate of " + n + ".";
  if (info.phase === "waiting_google") return "Waiting on Google. Leave this run.";
  if (/continue_|uploading|retrying/i.test(info.phase)) {
    return "Leave this run. Waiting on a Google batch of " + n + ". Do not Cancel. Do not Remove from Apple yet.";
  }
  return "";
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === "user") return String(messages[i].content || "");
  }
  return "";
}

function normQuestion(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[?!.,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isDateTimeQuestion(s) {
  const q = normQuestion(s);
  if (!q) return false;
  if (/\btoday'?s?\s+date\b/.test(q)) return true;
  if (/\bwhat(?:'?s|s| is)?\s+(?:the\s+)?(?:current\s+)?date\b/.test(q)) return true;
  if (/\bwhat\s+day\s+(?:is\s+it|is\s+today)\b/.test(q)) return true;
  if (/\bwhat\s+time\s+is\s+it\b/.test(q)) return true;
  if (/\bcurrent\s+(?:date|time)\b/.test(q)) return true;
  if (/\bdate\s+today\b/.test(q)) return true;
  if (/\btell me (?:the |today'?s? )?(?:date|time)\b/.test(q)) return true;
  return false;
}

function localDateReply(context, userText) {
  if (!isDateTimeQuestion(userText)) return "";
  const clock = clockFromContext(context);
  const q = normQuestion(userText);
  if (/\btime\b/.test(q) && !/\bdate\b/.test(q)) {
    const parsed = new Date(clock.now);
    const when = isNaN(parsed.getTime()) ? new Date() : parsed;
    return when.toLocaleString("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }) + ".";
  }
  return String(clock.today).replace(/\.$/, "") + ".";
}

function localChatText(context, userText) {
  const dateReply = localDateReply(context, userText);
  if (dateReply) return dateReply;
  const q = normQuestion(userText);
  const info = offloadLiveInfo(context);
  const n = Number(info.job.batchSize || info.job.albumBatchSize || 50) || 50;
  const live = !!info.live;
  const isWhat = q === "what should i do" || q.indexOf("what should i do") === 0;
  const isRemove = /when can i remove from apple|remove from apple/.test(q);
  const isCap = /google album hit 20|hit 20 ?000|20 ?000/.test(q);
  const isContinue = /continue leftover|leftover to a new album/.test(q);

  if (live && (isWhat || isRemove || isCap || isContinue)) {
    if (isRemove) {
      return "Not yet. Leave this run. Waiting on a Google batch of " + n + ". Do not Remove from Apple until leftover is on Google and this upload has finished.";
    }
    if (isCap) {
      return "Album 1 already hit 20,000. Continue into the next Google album is already running. Leave this run. Waiting on a Google batch of " + n + ". Do not start leftover continue again.";
    }
    if (isContinue) {
      return "Continue leftover is already in progress. Leave this run. Waiting on a Google batch of " + n + ". Do not press Continue again. Do not Cancel. Do not Remove from Apple yet.";
    }
    return "Leave this run. Waiting on a Google batch of " + n + ". Do not Cancel. Do not Remove from Apple yet. Continue leftover to a new album is already in progress, so that is not the current action.";
  }

  if (isWhat) {
    const liveCoach = localLiveCoach(context);
    if (liveCoach && liveCoach.body) return liveCoach.body;
  }
  if (isRemove) {
    return "Do not Remove from Apple until leftover photos are on Google and the upload has finished.";
  }
  if (isCap) {
    return "Google albums cap at 20,000. If album 1 is full, continue leftover into a new Google album name. Do not reuse the full album.";
  }
  if (isContinue) {
    return "If leftover remains because album 1 hit 20,000, continue into a NEW Google album name. Do not reuse the full album. Do not Remove from Apple yet.";
  }
  return "";
}

function normalizeCoach(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const actions = Array.isArray(obj.actions) ? obj.actions : [];
  return {
    title: asString(obj.title, "PhotoTriage").slice(0, 80),
    body: asString(obj.body, "").slice(0, 800),
    steps: asStringList(obj.steps, 6),
    actions: actions.slice(0, 6).map((a) => ({
      id: asString(a && a.id, "").slice(0, 64),
      label: asString(a && a.label, "").slice(0, 80),
    })).filter((a) => a.id && a.label),
  };
}

function normalizeErrorItems(errors, parsed) {
  const src = Array.isArray(parsed && parsed.items) ? parsed.items : [];
  const byMessage = new Map(src.map((it) => [String(it && it.message || ""), it]));
  const items = (Array.isArray(errors) ? errors : []).map((e) => {
    const message = asString(e && e.message, "");
    const hit = byMessage.get(message) || src.find((it) => it && it.message === message) || {};
    return {
      message,
      plain: asString(hit.plain, message).slice(0, 400),
      retryable: hit.retryable !== false,
      whatToDo: asString(hit.whatToDo, "Retry from the Offload screen.").slice(0, 240),
    };
  });
  return {
    summary: asString(parsed && parsed.summary, items.length ? "Some photos did not upload." : "No errors to explain."),
    items,
  };
}

function register(app, opts) {
  const sidecar = !!(opts && opts.sidecar);

  app.get("/api/ai/status", (_req, res) => {
    res.json({
      ok: true,
      hasKey: hasKey(),
      model: getAssistModel(),
      sidecar,
    });
  });

  app.post("/api/ai/chat", wrap(async (req, res) => {
    const body = req.body || {};
    const incoming = Array.isArray(body.messages) ? body.messages : [];
    const messages = incoming
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-20)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));
    if (!messages.length) return sendError(res, 400, "messages required");
    const image = sanitizeImage(body.image);
    const userText = lastUserText(messages);
    const local = localChatText(body.context, userText);
    if (local && !isScreenQuestion(userText)) {
      return res.json({ text: local, sawPage: !!image });
    }
    try {
      const text = await openRouterChat([
        { role: "system", content: assistSystem(body.context, visionHint(!!image)) + " " + contextBlock(body.context) },
        ...withImage(messages, image),
      ], { maxTokens: 500, temperature: 0.4, vision: !!image, model: image ? visionModelId() : undefined });
      res.json({ text: text || "Got it. Ask another question if you need more.", sawPage: !!image });
    } catch (e) {
      const fallback = localChatText(body.context, lastUserText(messages));
      if (fallback) return res.json({ text: fallback, sawPage: !!image });
      throw e;
    }
  }));

  app.post("/api/ai/coach", wrap(async (req, res) => {
    const context = (req.body && req.body.context) || {};
    const image = sanitizeImage(req.body && req.body.image);
    const live = localLiveCoach(context);
    if (live) return res.json(normalizeCoach(live));
    const extra = ACTION_HINT
      + " Return JSON only: {title, body, steps: string[], actions: [{id, label}]}. Coach the current screen. If the job is a live continue/upload/batch wait, do not mention picking a new album name. "
      + visionHint(!!image);
    const userContent = image
      ? [
          { type: "text", text: contextBlock(context) },
          { type: "image_url", image_url: { url: image } },
        ]
      : contextBlock(context);
    const raw = await openRouterChat([
      { role: "system", content: assistSystem(context, extra) },
      { role: "user", content: userContent },
    ], { json: true, maxTokens: 500, vision: !!image, model: image ? visionModelId() : undefined });
    res.json(normalizeCoach(extractJson(raw)));
  }));

  app.post("/api/ai/suggest-rules", wrap(async (req, res) => {
    const prompt = asString(req.body && req.body.prompt, "").slice(0, 4000);
    const currentRules = asString(req.body && req.body.currentRules, "").slice(0, 4000);
    if (!prompt.trim()) return sendError(res, 400, "prompt required");
    const raw = await openRouterChat([
      { role: "system", content: COACH_RULES + " PhotoTriage rules are comma or newline separated match terms. A photo matching any term is a match. Keep the user's wording when it already works. Return JSON only: {rules, explanation}." },
      { role: "user", content: "Current rules:\n" + (currentRules || "(empty)") + "\n\nRequest:\n" + prompt },
    ], { json: true, maxTokens: 500 });
    const parsed = extractJson(raw);
    res.json({
      rules: asString(parsed.rules, currentRules),
      explanation: asString(parsed.explanation, ""),
    });
  }));

  app.post("/api/ai/name-album", wrap(async (req, res) => {
    const purpose = asString(req.body && req.body.purpose, "").slice(0, 1000);
    const existingNames = asStringList(req.body && req.body.existingNames, 80);
    const raw = await openRouterChat([
      { role: "system", content: COACH_RULES + " Suggest a short Photos/Google album name. Prefer PhotoTriage style like 'PhotoTriage Women Matches'. Must not duplicate existing names. Continue leftover needs a NEW name. Return JSON only: {name, alternatives: string[]}." },
      { role: "user", content: "Purpose: " + (purpose || "new album") + "\nExisting names:\n" + (existingNames.join("\n") || "(none)") },
    ], { json: true, maxTokens: 300 });
    const parsed = extractJson(raw);
    const name = asString(parsed.name, "PhotoTriage Album").trim() || "PhotoTriage Album";
    const alternatives = asStringList(parsed.alternatives, 5).filter((n) => n !== name);
    res.json({ name, alternatives });
  }));

  app.post("/api/ai/explain-errors", wrap(async (req, res) => {
    const errors = Array.isArray(req.body && req.body.errors) ? req.body.errors : [];
    const compact = errors.slice(0, 20).map((e) => ({
      message: asString(e && e.message, "").slice(0, 240),
      count: parseInt(e && e.count, 10) || 1,
    })).filter((e) => e.message);
    const raw = await openRouterChat([
      { role: "system", content: COACH_RULES + " Explain offload/upload errors in plain English. Google album cap is 20,000. Do not invent billed costs. retryable true if they should retry from Offload. Return JSON only: {summary, items: [{message, plain, retryable, whatToDo}]}." },
      { role: "user", content: JSON.stringify({ errors: compact }) },
    ], { json: true, maxTokens: 700 });
    res.json(normalizeErrorItems(compact, extractJson(raw)));
  }));

  app.post("/api/ai/summarize-job", wrap(async (req, res) => {
    const job = compactContext((req.body && req.body.job) || {});
    const raw = await openRouterChat([
      { role: "system", content: COACH_RULES + " Summarize this PhotoTriage job. If leftover remains, next step is Continue leftover with a NEW Google album, not Remove from Apple. Return JSON only: {headline, summary, nextStep}." },
      { role: "user", content: JSON.stringify(job) },
    ], { json: true, maxTokens: 400 });
    const parsed = extractJson(raw);
    res.json({
      headline: asString(parsed.headline, "Job").slice(0, 120),
      summary: asString(parsed.summary, ""),
      nextStep: asString(parsed.nextStep, ""),
    });
  }));

  app.post("/api/ai/explain-duplicates", wrap(async (req, res) => {
    const group = compactContext((req.body && req.body.group) || {});
    const raw = await openRouterChat([
      { role: "system", content: COACH_RULES + " Explain a duplicate photo group. Keep the sharper, more complete original when unsure. Return JSON only: {summary, keepHint}." },
      { role: "user", content: JSON.stringify(group) },
    ], { json: true, maxTokens: 300 });
    const parsed = extractJson(raw);
    res.json({
      summary: asString(parsed.summary, "These look like duplicates."),
      keepHint: asString(parsed.keepHint, "Keep the sharpest, most complete photo."),
    });
  }));

  app.post("/api/ai/narrate", wrap(async (req, res) => {
    const context = (req.body && req.body.context) || {};
    const liveLine = localLiveNarrate(context);
    if (liveLine) return res.json({ line: liveLine });
    const raw = await openRouterChat([
      { role: "system", content: assistSystem(context, "Return JSON only: {line}. line is one short sentence for the live progress subtitle when idle or waiting. No costs. No script-delete. If continue/upload is live, do not mention album-full leftover.") },
      { role: "user", content: contextBlock(context) },
    ], { json: true, maxTokens: 120, temperature: 0.4 });
    let line = "";
    try { line = asString(extractJson(raw).line, ""); } catch { line = raw.split("\n")[0]; }
    line = line.replace(/^["']|["']$/g, "").slice(0, 160);
    res.json({ line: line || "Waiting on the current step." });
  }));
}

module.exports = { register, getAssistModel, sanitizeImage, visionModelId };
