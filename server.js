import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";

// ====== Config (from Render Environment Variables) ======
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_URL = process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/+$/, "") : "";
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || "";
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || "change-this-secret-in-render";
const AI_PROVIDER = (process.env.AI_PROVIDER || "gemini").toLowerCase();
const AI_MODEL = (process.env.AI_MODEL || "gemini-3.5-flash-lite").trim();
const AI_API_KEY = process.env.AI_API_KEY || process.env.GEMINI_API_KEY || "";
const AI_BASE_URL = process.env.AI_BASE_URL || "https://api.openai.com/v1";
const DIRECT_PUSH = process.env.DIRECT_PUSH === "true";

const GITHUB_API = "https://api.github.com";

// ====== Session & OAuth State Store ======
const DATA_FILE = path.resolve(process.cwd(), "data", "sessions.json");
const oauthStates = new Map();
const sessions = new Map();

function loadSessions() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    for (const [k, v] of Object.entries(raw)) {
      sessions.set(Number(k), v);
    }
  } catch (err) {
    console.warn("Could not load sessions:", err);
  }
}

function saveSessions() {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const obj = {};
    for (const [k, v] of sessions.entries()) obj[String(k)] = v;
    fs.writeFileSync(DATA_FILE, JSON.stringify(obj, null, 2), "utf8");
  } catch (err) {
    console.warn("Could not save sessions:", err);
  }
}

loadSessions();

// ====== Encryption Helpers (Web Crypto AES-GCM) ======
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function deriveKey(secret) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

async function encryptText(plainText, secret) {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv },
    key,
    encoder.encode(plainText)
  );
  return Buffer.from(iv).toString("base64") + ":" + Buffer.from(encrypted).toString("base64");
}

async function decryptText(payload, secret) {
  const parts = payload.split(":");
  const ivB64 = parts[0];
  const dataB64 = parts[1];
  if (!ivB64 || !dataB64) throw new Error("Invalid encrypted token");
  const key = await deriveKey(secret);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: Buffer.from(ivB64, "base64") },
    key,
    Buffer.from(dataB64, "base64")
  );
  return decoder.decode(decrypted);
}

function randomStateToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ====== Telegram Helpers ======
async function sendTelegramMessage(chatId, text) {
  const url = "https://api.telegram.org/bot" + TELEGRAM_BOT_TOKEN + "/sendMessage";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    console.error("Telegram sendMessage failed:", res.status, await res.text());
  }
}

async function setTelegramWebhook(webhookUrl) {
  const body = { url: webhookUrl };
  if (TELEGRAM_WEBHOOK_SECRET) body.secret_token = TELEGRAM_WEBHOOK_SECRET;
  const url = "https://api.telegram.org/bot" + TELEGRAM_BOT_TOKEN + "/setWebhook";
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

// ====== GitHub Helpers ======
function ghHeaders(token) {
  return {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "User-Agent": "github-telegram-gemini-agent",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function exchangeCodeForToken(code, redirectUri) {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: GITHUB_CLIENT_ID,
      client_secret: GITHUB_CLIENT_SECRET,
      code: code,
      redirect_uri: redirectUri,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "Failed to exchange OAuth code");
  }
  return data.access_token;
}

async function getGitHubUser(token) {
  const res = await fetch(GITHUB_API + "/user", { headers: ghHeaders(token) });
  if (!res.ok) throw new Error("Failed to fetch GitHub user: " + res.status);
  return res.json();
}

async function getDefaultBranch(token, repo) {
  const res = await fetch(GITHUB_API + "/repos/" + repo, { headers: ghHeaders(token) });
  if (!res.ok) throw new Error("Repository not accessible (" + repo + "): " + res.status);
  const data = await res.json();
  return data.default_branch;
}

async function createBranch(token, repo, baseBranch, newBranch) {
  const refUrl =
    GITHUB_API + "/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(baseBranch);
  const refRes = await fetch(refUrl, { headers: ghHeaders(token) });
  if (!refRes.ok) throw new Error("Branch not found (" + baseBranch + "): " + refRes.status);
  const refData = await refRes.json();

  const res = await fetch(GITHUB_API + "/repos/" + repo + "/git/refs", {
    method: "POST",
    headers: Object.assign({}, ghHeaders(token), { "Content-Type": "application/json" }),
    body: JSON.stringify({ ref: "refs/heads/" + newBranch, sha: refData.object.sha }),
  });
  if (!res.ok) {
    throw new Error("Failed to create branch: " + res.status + " " + (await res.text()));
  }
}

async function getExistingFileSha(token, repo, filePath, branch) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const url =
    GITHUB_API +
    "/repos/" +
    repo +
    "/contents/" +
    cleanPath +
    "?ref=" +
    encodeURIComponent(branch);
  const res = await fetch(url, { headers: ghHeaders(token) });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error("Failed checking file " + cleanPath + ": " + res.status);
  const data = await res.json();
  return data.sha;
}

async function upsertFile({ token, repo, filePath, content, message, branch }) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const sha = await getExistingFileSha(token, repo, cleanPath, branch);
  const body = {
    message: message,
    content: Buffer.from(content, "utf8").toString("base64"),
    branch: branch,
  };
  if (sha) body.sha = sha;

  const url = GITHUB_API + "/repos/" + repo + "/contents/" + cleanPath;
  const res = await fetch(url, {
    method: "PUT",
    headers: Object.assign({}, ghHeaders(token), { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error("Failed to commit " + cleanPath + ": " + res.status + " " + (await res.text()));
  }
  const data = await res.json();
  return { htmlUrl: data.content.html_url, commitSha: data.commit.sha };
}

async function createPullRequest({ token, repo, head, base, title, body }) {
  const url = GITHUB_API + "/repos/" + repo + "/pulls";
  const res = await fetch(url, {
    method: "POST",
    headers: Object.assign({}, ghHeaders(token), { "Content-Type": "application/json" }),
    body: JSON.stringify({ title: title, head: head, base: base, body: body }),
  });
  if (!res.ok) {
    throw new Error("Failed to open PR: " + res.status + " " + (await res.text()));
  }
  const data = await res.json();
  return data.html_url;
}

async function pushFileChange({ session, filePath, content, commitMessage, summary }) {
  const token = await decryptText(session.encryptedToken, ENCRYPTION_KEY);
  const repo = session.defaultRepo;
  const defaultBranch = await getDefaultBranch(token, repo);

  if (DIRECT_PUSH) {
    const result = await upsertFile({
      token: token,
      repo: repo,
      filePath: filePath,
      content: content,
      message: commitMessage,
      branch: defaultBranch,
    });
    return { url: result.htmlUrl, mode: "direct", branch: defaultBranch };
  }

  const branchName = "ai-agent/" + Date.now();
  await createBranch(token, repo, defaultBranch, branchName);
  await upsertFile({
    token: token,
    repo: repo,
    filePath: filePath,
    content: content,
    message: commitMessage,
    branch: branchName,
  });
  const prUrl = await createPullRequest({
    token: token,
    repo: repo,
    head: branchName,
    base: defaultBranch,
    title: commitMessage,
    body: summary || "Automated commit via Telegram Gemini Agent for " + filePath + ".",
  });
  return { url: prUrl, mode: "pr", branch: branchName };
}

// ====== Gemini / AI Coding Agent ======
const SYSTEM_PROMPT = [
  "You are a coding agent that creates or updates one file in a GitHub repository.",
  "Respond ONLY with valid JSON matching this schema (no markdown fences, no extra prose):",
  "{",
  '  "path": "relative/path/to/file.ext",',
  '  "content": "full file content",',
  '  "commitMessage": "short conventional commit message",',
  '  "summary": "1-sentence summary of the change"',
  "}",
].join("\n");

function parseJsonChange(raw) {
  let cleaned = raw.trim();
  const fence = String.fromCharCode(96, 96, 96);
  if (cleaned.startsWith(fence)) {
    const firstNewline = cleaned.indexOf("\n");
    if (firstNewline !== -1) cleaned = cleaned.slice(firstNewline + 1);
    if (cleaned.endsWith(fence)) cleaned = cleaned.slice(0, -3);
  }
  const parsed = JSON.parse(cleaned.trim());
  if (!parsed.path || typeof parsed.content !== "string" || !parsed.commitMessage) {
    throw new Error("AI response missing required fields: path, content, commitMessage");
  }
  return {
    path: parsed.path.replace(/^\/+/, ""),
    content: parsed.content,
    commitMessage: parsed.commitMessage,
    summary: parsed.summary,
  };
}

async function generateCodeWithAI(instruction, repo) {
  if (!AI_API_KEY) {
    throw new Error("AI_API_KEY (বা GEMINI_API_KEY) Render-এর Environment ট্যাবে সেট করা নেই।");
  }
  const userPrompt = "Target repository: " + repo + "\nTask:\n" + instruction;

  if (AI_PROVIDER === "gemini") {
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      AI_MODEL.replace(/^models\//, "") +
      ":generateContent?key=" +
      AI_API_KEY;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });
    if (!res.ok) throw new Error("Gemini API error: " + res.status + " " + (await res.text()));
    const data = await res.json();
    const text =
      data.candidates &&
      data.candidates[0] &&
      data.candidates[0].content &&
      data.candidates[0].content.parts &&
      data.candidates[0].content.parts[0] &&
      data.candidates[0].content.parts[0].text;
    if (!text) throw new Error("Gemini returned empty response");
    return parseJsonChange(text);
  }

  const baseUrl = AI_BASE_URL.replace(/\/+$/, "");
  const res = await fetch(baseUrl + "/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + AI_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: AI_MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) throw new Error("AI API error: " + res.status + " " + (await res.text()));
  const data = await res.json();
  const text =
    data.choices &&
    data.choices[0] &&
    data.choices[0].message &&
    data.choices[0].message.content;
  if (!text) throw new Error("AI provider returned empty response");
  return parseJsonChange(text);
}

// ====== HTTP Server (Hono) ======
const app = new Hono();

function getBaseUrl(requestUrl) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const u = new URL(requestUrl);
  const proto = u.hostname === "localhost" || u.hostname === "127.0.0.1" ? u.protocol : "https:";
  return proto + "//" + u.host;
}

app.get("/", (c) => {
  return c.json({
    ok: true,
    service: "github-telegram-gemini-agent",
    aiProvider: AI_PROVIDER,
    aiModel: AI_MODEL,
    directPush: DIRECT_PUSH,
  });
});

app.get("/setup-webhook", async (c) => {
  if (!TELEGRAM_BOT_TOKEN) {
    return c.json({ ok: false, error: "TELEGRAM_BOT_TOKEN is missing" }, 400);
  }
  const webhookUrl = getBaseUrl(c.req.url) + "/webhook/telegram";
  const result = await setTelegramWebhook(webhookUrl);
  return c.json(Object.assign({ webhookUrl: webhookUrl }, result));
});

app.get("/auth/github", (c) => {
  const tg = c.req.query("tg");
  if (!tg || !/^\d+$/.test(tg)) return c.text("Invalid Telegram user id", 400);
  const state = randomStateToken();
  oauthStates.set(state, { telegramId: Number(tg), expiresAt: Date.now() + 10 * 60 * 1000 });

  const redirectUri = getBaseUrl(c.req.url) + "/auth/github/callback";
  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", GITHUB_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "repo");
  authUrl.searchParams.set("state", state);

  return c.redirect(authUrl.toString());
});

app.get("/auth/github/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) return c.text("Missing code or state parameter", 400);

  const entry = oauthStates.get(state);
  oauthStates.delete(state);
  if (!entry || Date.now() > entry.expiresAt) {
    return c.text("Invalid or expired state. Please send /connect again.", 400);
  }

  const telegramId = entry.telegramId;
  const redirectUri = getBaseUrl(c.req.url) + "/auth/github/callback";
  const token = await exchangeCodeForToken(code, redirectUri);
  const ghUser = await getGitHubUser(token);
  const encryptedToken = await encryptText(token, ENCRYPTION_KEY);

  const existing = sessions.get(telegramId);
  sessions.set(telegramId, {
    telegramId: telegramId,
    githubLogin: ghUser.login,
    encryptedToken: encryptedToken,
    defaultRepo: existing ? existing.defaultRepo : undefined,
    connectedAt: new Date().toISOString(),
  });
  saveSessions();

  sendTelegramMessage(
    telegramId,
    "GitHub কানেক্ট হয়েছে (@" +
      ghUser.login +
      ")!\n\nএখন রিপোজিটরি সেট করুন:\n/repo owner/repo-name"
  ).catch(console.error);

  return c.html(
    '<!doctype html><html lang="bn"><body style="font-family:sans-serif;text-align:center;padding:40px;">' +
      "<h2>GitHub সফলভাবে কানেক্ট হয়েছে (@" +
      ghUser.login +
      ")</h2>" +
      "<p>এই ট্যাবটি বন্ধ করে Telegram-এ ফিরে যান।</p>" +
      "</body></html>"
  );
});

app.post("/webhook/telegram", async (c) => {
  if (TELEGRAM_WEBHOOK_SECRET) {
    const headerSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    if (headerSecret !== TELEGRAM_WEBHOOK_SECRET) return c.text("Unauthorized", 401);
  }

  const update = await c.req.json();
  const msg = update.message;
  if (!msg || !msg.text || !msg.from) return c.json({ ok: true });

  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = msg.text.trim();
  const baseUrl = getBaseUrl(c.req.url);

  void (async () => {
    try {
      if (text.startsWith("/start") || text.startsWith("/help")) {
        await sendTelegramMessage(
          chatId,
          [
            "🤖 GitHub Gemini Coding Agent",
            "",
            "/connect — GitHub অ্যাকাউন্ট কানেক্ট করুন",
            "/repo owner/repo — কাজের রিপোজিটরি সেট করুন",
            "/status — কানেকশন স্ট্যাটাস দেখুন",
            "/agent <নির্দেশনা> — Gemini দিয়ে কোড লিখে পুশ/PR করুন",
            "/write <path>\n<code> — সরাসরি একটি ফাইল পুশ করুন",
            "/disconnect — GitHub কানেকশন সরান",
          ].join("\n")
        );
        return;
      }

      if (text.startsWith("/connect")) {
        await sendTelegramMessage(
          chatId,
          "GitHub কানেক্ট করতে নিচের লিংকে ক্লিক করুন:\n" + baseUrl + "/auth/github?tg=" + telegramId
        );
        return;
      }

      if (text.startsWith("/disconnect")) {
        sessions.delete(telegramId);
        saveSessions();
        await sendTelegramMessage(chatId, "GitHub কানেকশন মুছে ফেলা হয়েছে।");
        return;
      }

      const session = sessions.get(telegramId);
      if (!session) {
        await sendTelegramMessage(chatId, "প্রথমে /connect দিয়ে GitHub অ্যাকাউন্ট কানেক্ট করুন।");
        return;
      }

      if (text.startsWith("/status")) {
        await sendTelegramMessage(
          chatId,
          [
            "GitHub: @" + session.githubLogin,
            "Active Repo: " + (session.defaultRepo || "সেট করা হয়নি (/repo owner/repo)"),
            "Mode: " + (DIRECT_PUSH ? "Direct Push" : "Branch + Pull Request"),
            "AI Model: " + AI_PROVIDER + " (" + AI_MODEL + ")",
          ].join("\n")
        );
        return;
      }

      if (text.startsWith("/repo")) {
        const repoArg = text.replace(/^\/repo\s*/i, "").trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(repoArg)) {
          await sendTelegramMessage(chatId, "সঠিক ফরম্যাট দিন: /repo owner/repo-name");
          return;
        }
        const token = await decryptText(session.encryptedToken, ENCRYPTION_KEY);
        await getDefaultBranch(token, repoArg);
        session.defaultRepo = repoArg;
        saveSessions();
        await sendTelegramMessage(chatId, "✅ ডিফল্ট রিপোজিটরি সেট হয়েছে: " + repoArg);
        return;
      }

      if (!session.defaultRepo) {
        await sendTelegramMessage(chatId, "আগে একটি রিপোজিটরি সেট করুন: /repo owner/repo-name");
        return;
      }

      if (text.startsWith("/write")) {
        const body = text.replace(/^\/write\s*/i, "");
        const idx = body.indexOf("\n");
        if (idx === -1) {
          await sendTelegramMessage(chatId, "ব্যবহারবিধি:\n/write hello.js\nconsole.log('hello');");
          return;
        }
        const filePath = body.slice(0, idx).trim();
        const fileContent = body.slice(idx + 1);
        const res = await pushFileChange({
          session: session,
          filePath: filePath,
          content: fileContent,
          commitMessage: "feat: update " + filePath + " via Telegram bot",
        });
        const modeText = res.mode === "direct" ? "Direct Push" : "PR তৈরি";
        await sendTelegramMessage(
          chatId,
          "✅ সফল (" + modeText + " — " + res.branch + ")\n" + res.url
        );
        return;
      }

      if (text.startsWith("/agent")) {
        const instruction = text.replace(/^\/agent\s*/i, "").trim();
        if (!instruction) {
          await sendTelegramMessage(chatId, "উদাহরণ: /agent একটি responsive index.html ফাইল বানাও");
          return;
        }
        await sendTelegramMessage(chatId, "⏳ Gemini কোড লিখছে এবং GitHub-এ পুশ করছে...");
        const change = await generateCodeWithAI(instruction, session.defaultRepo);
        const res = await pushFileChange({
          session: session,
          filePath: change.path,
          content: change.content,
          commitMessage: change.commitMessage,
          summary: change.summary,
        });
        await sendTelegramMessage(
          chatId,
          [
            "✅ সম্পন্ন!",
            "ফাইল: " + change.path,
            "কমিট: " + change.commitMessage,
            "ব্রাঞ্চ: " + res.branch,
            "লিংক: " + res.url,
          ].join("\n")
        );
        return;
      }

      await sendTelegramMessage(chatId, "কমান্ড বুঝতে পারিনি। সব কমান্ড দেখতে /help পাঠান।");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Bot error:", message);
      await sendTelegramMessage(chatId, "❌ ত্রুটি: " + message);
    }
  })();

  return c.json({ ok: true });
});

serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" }, (info) => {
  console.log("Server listening on http://0.0.0.0:" + info.port);
});
