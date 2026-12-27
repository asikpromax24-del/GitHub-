```javascript
// Cloudflare Worker (1-file, zero dependencies, zero backticks)
// Dashboard Setup:
// 1. Workers & Pages -> Create Worker -> Edit Code -> Paste this file -> Deploy
// 2. Storage & Databases -> KV -> Create namespace (e.g. BOT_KV)
// 3. Worker Settings -> Bindings -> Add KV binding with Variable name: BOT_KV
// 4. Worker Settings -> Variables and Secrets -> Add:
//    - TELEGRAM_BOT_TOKEN
//    - GITHUB_CLIENT_ID
//    - GITHUB_CLIENT_SECRET
//    - AI_API_KEY
//    - ENCRYPTION_KEY (any random text)
//    Optional: AI_PROVIDER ("gemini" or "custom"), AI_MODEL, AI_BASE_URL, DIRECT_PUSH ("true"/"false")

const GITHUB_API = "https://api.github.com";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ====== Encryption Helpers (Web Crypto AES-GCM) ======
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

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
  return bytesToBase64(iv) + ":" + bytesToBase64(new Uint8Array(encrypted));
}

async function decryptText(payload, secret) {
  const parts = payload.split(":");
  if (!parts[0] || !parts[1]) throw new Error("Invalid encrypted token");
  const key = await deriveKey(secret);
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(parts[0]) },
    key,
    base64ToBytes(parts[1])
  );
  return decoder.decode(decrypted);
}

function randomStateToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, function (b) {
    return b.toString(16).padStart(2, "0");
  }).join("");
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj, null, 2), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// ====== Telegram Helper ======
async function sendTelegramMessage(env, chatId, text) {
  const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
  if (!token) return;
  const res = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: text,
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) {
    console.error("Telegram error:", res.status, await res.text());
  }
}

// ====== GitHub Helpers ======
function ghHeaders(token) {
  return {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "User-Agent": "github-telegram-ai-worker",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function exchangeCodeForToken(code, redirectUri, env) {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: (env.GITHUB_CLIENT_ID || "").trim(),
      client_secret: (env.GITHUB_CLIENT_SECRET || "").trim(),
      code: code,
      redirect_uri: redirectUri,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "OAuth exchange failed");
  }
  return data.access_token;
}

async function getGitHubUser(token) {
  const res = await fetch(GITHUB_API + "/user", { headers: ghHeaders(token) });
  if (!res.ok) throw new Error("GitHub user fetch failed: " + res.status);
  return res.json();
}

async function getDefaultBranch(token, repo) {
  const res = await fetch(GITHUB_API + "/repos/" + repo, { headers: ghHeaders(token) });
  if (!res.ok) throw new Error("Repository not accessible (" + repo + "): " + res.status);
  const data = await res.json();
  return data.default_branch;
}

async function createBranch(token, repo, baseBranch, newBranch) {
  const refRes = await fetch(
    GITHUB_API + "/repos/" + repo + "/git/ref/heads/" + encodeURIComponent(baseBranch),
    { headers: ghHeaders(token) }
  );
  if (!refRes.ok) throw new Error("Branch not found (" + baseBranch + "): " + refRes.status);
  const refData = await refRes.json();

  const res = await fetch(GITHUB_API + "/repos/" + repo + "/git/refs", {
    method: "POST",
    headers: Object.assign({}, ghHeaders(token), { "Content-Type": "application/json" }),
    body: JSON.stringify({ ref: "refs/heads/" + newBranch, sha: refData.object.sha }),
  });
  if (!res.ok) throw new Error("Failed to create branch: " + res.status);
}

async function getExistingFileSha(token, repo, filePath, branch) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const res = await fetch(
    GITHUB_API + "/repos/" + repo + "/contents/" + cleanPath + "?ref=" + encodeURIComponent(branch),
    { headers: ghHeaders(token) }
  );
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error("Failed checking file: " + res.status);
  const data = await res.json();
  return data.sha;
}

async function upsertFile(token, repo, filePath, content, message, branch) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const sha = await getExistingFileSha(token, repo, cleanPath, branch);
  const body = {
    message: message,
    content: bytesToBase64(encoder.encode(content)),
    branch: branch,
  };
  if (sha) body.sha = sha;

  const res = await fetch(GITHUB_API + "/repos/" + repo + "/contents/" + cleanPath, {
    method: "PUT",
    headers: Object.assign({}, ghHeaders(token), { "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("Commit failed: " + res.status + " " + (await res.text()));
  const data = await res.json();
  return data.content.html_url;
}

async function createPullRequest(token, repo, head, base, title, body) {
  const res = await fetch(GITHUB_API + "/repos/" + repo + "/pulls", {
    method: "POST",
    headers: Object.assign({}, ghHeaders(token), { "Content-Type": "application/json" }),
    body: JSON.stringify({ title: title, head: head, base: base, body: body }),
  });
  if (!res.ok) throw new Error("PR failed: " + res.status + " " + (await res.text()));
  const data = await res.json();
  return data.html_url;
}

async function pushFileChange(env, session, filePath, content, commitMessage, summary) {
  const token = await decryptText(session.encryptedToken, env.ENCRYPTION_KEY || "change-me");
  const repo = session.defaultRepo;
  const defaultBranch = await getDefaultBranch(token, repo);

  if (env.DIRECT_PUSH === "true") {
    const url = await upsertFile(token, repo, filePath, content, commitMessage, defaultBranch);
    return { url: url, mode: "direct", branch: defaultBranch };
  }

  const branchName = "ai-agent/" + Date.now();
  await createBranch(token, repo, defaultBranch, branchName);
  await upsertFile(token, repo, filePath, content, commitMessage, branchName);
  const prUrl = await createPullRequest(
    token,
    repo,
    branchName,
    defaultBranch,
    commitMessage,
    summary || "Automated commit via Telegram AI Agent for " + filePath
  );
  return { url: prUrl, mode: "pr", branch: branchName };
}

// ====== AI Coding Agent (Gemini or Groq/OpenAI-compatible) ======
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
    const nl = cleaned.indexOf("\n");
    if (nl !== -1) cleaned = cleaned.slice(nl + 1);
    if (cleaned.endsWith(fence)) cleaned = cleaned.slice(0, -3);
  }
  const parsed = JSON.parse(cleaned.trim());
  if (!parsed.path || typeof parsed.content !== "string" || !parsed.commitMessage) {
    throw new Error("AI response missing path/content/commitMessage");
  }
  return {
    path: parsed.path.replace(/^\/+/, ""),
    content: parsed.content,
    commitMessage: parsed.commitMessage,
    summary: parsed.summary,
  };
}

async function generateCodeWithAI(instruction, repo, env) {
  const apiKey = (env.AI_API_KEY || "").trim();
  if (!apiKey) throw new Error("AI_API_KEY সেট করা নেই।");
  const provider = (env.AI_PROVIDER || "gemini").toLowerCase();
  const model = env.AI_MODEL || (provider === "gemini" ? "gemini-2.5-flash" : "llama-3.3-70b-versatile");
  const userPrompt = "Target repository: " + repo + "\nTask:\n" + instruction;

  if (provider === "gemini") {
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      model +
      ":generateContent?key=" +
      apiKey;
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

  const baseUrl = (env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const res = await fetch(baseUrl + "/chat/completions", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model,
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
    data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error("AI returned empty response");
  return parseJsonChange(text);
}

// ====== Telegram Message Handler ======
async function handleMessage(msg, origin, env) {
  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = msg.text.trim();

  try {
    if (text.startsWith("/start") || text.startsWith("/help")) {
      await sendTelegramMessage(
        env,
        chatId,
        [
          "🤖 GitHub AI Agent (Cloudflare Worker)",
          "",
          "/connect — GitHub অ্যাকাউন্ট কানেক্ট করুন",
          "/repo owner/repo — কাজের রিপোজিটরি সেট করুন",
          "/status — স্ট্যাটাস দেখুন",
          "/agent <নির্দেশনা> — AI দিয়ে কোড লিখে পুশ/PR করুন",
          "/write <path>\n<code> — সরাসরি একটি ফাইল পুশ করুন",
          "/disconnect — GitHub কানেকশন সরান",
        ].join("\n")
      );
      return;
    }

    if (text.startsWith("/connect")) {
      await sendTelegramMessage(
        env,
        chatId,
        "GitHub কানেক্ট করতে নিচের লিংকে ক্লিক করুন:\n" + origin + "/auth/github?tg=" + telegramId
      );
      return;
    }

    if (text.startsWith("/disconnect")) {
      await env.BOT_KV.delete("user:" + telegramId);
      await sendTelegramMessage(env, chatId, "GitHub কানেকশন মুছে ফেলা হয়েছে।");
      return;
    }

    const session = await env.BOT_KV.get("user:" + telegramId, "json");
    if (!session) {
      await sendTelegramMessage(env, chatId, "প্রথমে /connect দিয়ে GitHub কানেক্ট করুন।");
      return;
    }

    if (text.startsWith("/status")) {
      await sendTelegramMessage(
        env,
        chatId,
        [
          "GitHub: @" + session.githubLogin,
          "Active Repo: " + (session.defaultRepo || "সেট করা হয়নি (/repo owner/repo)"),
          "Mode: " + (env.DIRECT_PUSH === "true" ? "Direct Push" : "Branch + Pull Request"),
          "AI Provider: " + (env.AI_PROVIDER || "gemini"),
        ].join("\n")
      );
      return;
    }

    if (text.startsWith("/repo")) {
      const repoArg = text.replace(/^\/repo\s*/i, "").trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repoArg)) {
        await sendTelegramMessage(env, chatId, "সঠিক ফরম্যাট দিন: /repo owner/repo-name");
        return;
      }
      const token = await decryptText(session.encryptedToken, env.ENCRYPTION_KEY || "change-me");
      await getDefaultBranch(token, repoArg);
      session.defaultRepo = repoArg;
      await env.BOT_KV.put("user:" + telegramId, JSON.stringify(session));
      await sendTelegramMessage(env, chatId, "✅ ডিফল্ট রিপোজিটরি সেট হয়েছে: " + repoArg);
      return;
    }

    if (!session.defaultRepo) {
      await sendTelegramMessage(env, chatId, "আগে রিপোজিটরি সেট করুন: /repo owner/repo-name");
      return;
    }

    if (text.startsWith("/write")) {
      const body = text.replace(/^\/write\s*/i, "");
      const idx = body.indexOf("\n");
      if (idx === -1) {
        await sendTelegramMessage(env, chatId, "ব্যবহারবিধি:\n/write hello.js\nconsole.log('hi');");
        return;
      }
      const filePath = body.slice(0, idx).trim();
      const fileContent = body.slice(idx + 1);
      const res = await pushFileChange(
        env,
        session,
        filePath,
        fileContent,
        "feat: update " + filePath + " via Telegram bot"
      );
      await sendTelegramMessage(
        env,
        chatId,
        "✅ সফল (" + (res.mode === "direct" ? "Direct Push" : "PR তৈরি") + " — " + res.branch + ")\n" + res.url
      );
      return;
    }

    if (text.startsWith("/agent")) {
      const instruction = text.replace(/^\/agent\s*/i, "").trim();
      if (!instruction) {
        await sendTelegramMessage(env, chatId, "উদাহরণ: /agent একটি responsive index.html ফাইল বানাও");
        return;
      }
      await sendTelegramMessage(env, chatId, "⏳ AI কোড লিখছে এবং GitHub-এ পুশ করছে...");
      const change = await generateCodeWithAI(instruction, session.defaultRepo, env);
      const res = await pushFileChange(
        env,
        session,
        change.path,
        change.content,
        change.commitMessage,
        change.summary
      );
      await sendTelegramMessage(
        env,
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

    await sendTelegramMessage(env, chatId, "কমান্ড বুঝতে পারিনি। সব কমান্ড দেখতে /help পাঠান।");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await sendTelegramMessage(env, chatId, "❌ ত্রুটি: " + message);
  }
}

// ====== Cloudflare Worker Entry ======
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/") {
      return jsonResponse({
        ok: true,
        platform: "cloudflare-worker",
        kvConnected: Boolean(env.BOT_KV),
        telegramTokenSet: Boolean((env.TELEGRAM_BOT_TOKEN || "").trim()),
        githubClientSet: Boolean(
          (env.GITHUB_CLIENT_ID || "").trim() && (env.GITHUB_CLIENT_SECRET || "").trim()
        ),
        aiKeySet: Boolean((env.AI_API_KEY || "").trim()),
        aiProvider: env.AI_PROVIDER || "gemini",
        webhookSetupUrl: origin + "/setup-webhook",
      });
    }

    if (url.pathname === "/setup-webhook") {
      const token = (env.TELEGRAM_BOT_TOKEN || "").trim();
      if (!token) {
        return jsonResponse({ ok: false, error: "TELEGRAM_BOT_TOKEN is missing in Worker Variables" }, 400);
      }
      const webhookUrl = origin + "/webhook/telegram";
      const res = await fetch("https://api.telegram.org/bot" + token + "/setWebhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: webhookUrl }),
      });
      const data = await res.json();
      return jsonResponse(Object.assign({ webhookUrl: webhookUrl }, data));
    }

    if (url.pathname === "/auth/github") {
      const tg = url.searchParams.get("tg");
      if (!tg || !/^\d+$/.test(tg)) return new Response("Invalid Telegram id", { status: 400 });
      const state = randomStateToken();
      await env.BOT_KV.put("oauth_state:" + state, tg, { expirationTtl: 600 });

      const authUrl = new URL("https://github.com/login/oauth/authorize");
      authUrl.searchParams.set("client_id", (env.GITHUB_CLIENT_ID || "").trim());
      authUrl.searchParams.set("redirect_uri", origin + "/auth/github/callback");
      authUrl.searchParams.set("scope", "repo");
      authUrl.searchParams.set("state", state);
      return Response.redirect(authUrl.toString(), 302);
    }

    if (url.pathname === "/auth/github/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state) return new Response("Missing code or state", { status: 400 });

      const tgStr = await env.BOT_KV.get("oauth_state:" + state);
      if (!tgStr) return new Response("Invalid or expired state. Send /connect again.", { status: 400 });
      await env.BOT_KV.delete("oauth_state:" + state);

      const telegramId = Number(tgStr);
      const token = await exchangeCodeForToken(code, origin + "/auth/github/callback", env);
      const ghUser = await getGitHubUser(token);
      const encryptedToken = await encryptText(token, env.ENCRYPTION_KEY || "change-me");

      const existing = await env.BOT_KV.get("user:" + telegramId, "json");
      await env.BOT_KV.put(
        "user:" + telegramId,
        JSON.stringify({
          telegramId: telegramId,
          githubLogin: ghUser.login,
          encryptedToken: encryptedToken,
          defaultRepo: existing ? existing.defaultRepo : undefined,
          connectedAt: new Date().toISOString(),
        })
      );

      ctx.waitUntil(
        sendTelegramMessage(
          env,
          telegramId,
          "✅ GitHub কানেক্ট হয়েছে (@" + ghUser.login + ")!\n\nএখন রিপোজিটরি সেট করুন:\n/repo owner/repo-name"
        )
      );

      return new Response(
        '<!doctype html><html lang="bn"><body style="font-family:sans-serif;text-align:center;padding:40px;"><h2>✅ GitHub কানেক্ট হয়েছে (@' +
          ghUser.login +
          ")</h2><p>এই ট্যাব বন্ধ করে Telegram-এ ফিরে যান।</p></body></html>",
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    if (url.pathname === "/webhook/telegram" && request.method === "POST") {
      const update = await request.json();
      if (update.message && update.message.text && update.message.from) {
        ctx.waitUntil(handleMessage(update.message, origin, env));
      }
      return jsonResponse({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  },
};
```
