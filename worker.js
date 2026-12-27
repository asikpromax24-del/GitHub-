// Cloudflare Worker: Multi-Agent GitHub Studio Pro
// Zero dependencies, Zero KV required (optional env.BOT_KV supported for persistent active repo/mode).
//
// Required Worker Variables:
// 1. TELEGRAM_BOT_TOKEN
// 2. GITHUB_TOKEN (GitHub Personal Access Token with "repo" permission)
// 3. AI_API_KEY (Gemini API Key)
// Optional:
// - AI_MODEL (default: "gemini-3.5-flash-lite")
// - ALLOWED_USER_IDS (comma-separated Telegram user IDs)
// - BOT_KV (optional Cloudflare KV namespace for persistent state across restarts)

const GH = "https://api.github.com";

// Persistent in-memory fallback (works immediately without KV)
const MEM_STATE = new Map();
const REPO_LOCKS = new Map();

// ====== Reply Keyboard Labels ======
const BTN = {
  PROMPT: "✍️ Write Prompt",
  REPOS: "📂 My Repos",
  ACTIVE: "📌 Active Repo",
  FIX: "🛠️ Problem Fix",
  CODE: "💻 Coding Agent",
  RESEARCH: "🔍 Research",
  PLAN: "🗺️ Planning",
  REVIEW: "📝 Code Review",
  PR: "🔀 Pull Request",
  TEST: "🧪 Live Test",
  UPLOAD: "📦 Upload ZIP / File",
  REPLACE: "🔁 Replace File",
  NEW_REPO: "➕ New Repo",
};

const CORE_CONFIG_FILES = [
  "package.json",
  "wrangler.toml",
  "wrangler.jsonc",
  "requirements.txt",
  "pyproject.toml",
  "tsconfig.json",
  "Cargo.toml",
  "go.mod",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "pubspec.yaml",
  ".env.example",
  "Dockerfile",
];

// ====== Basic Helpers ======
function ghHeaders(env) {
  return {
    Authorization: "Bearer " + env.GITHUB_TOKEN.trim(),
    Accept: "application/vnd.github+json",
    "User-Agent": "telegram-multi-agent-studio-pro",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  return bytesToBase64(bytes);
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function fromBase64(b64) {
  const bin = atob(b64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function isAllowedUser(env, userId) {
  const raw = (env.ALLOWED_USER_IDS || "").trim();
  if (!raw) return true;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.includes(String(userId));
}

function isLikelyText(bytes) {
  const limit = Math.min(bytes.length, 4096);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return false;
  }
  return true;
}

function normalizePath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^\.\//, "")
    .trim();
}

function isSafeRepoPath(p) {
  if (!p) return false;
  if (p.includes("..") || p.startsWith("/")) return false;
  return true;
}

function basenameOf(p) {
  const parts = normalizePath(p).split("/");
  return parts[parts.length - 1] || "file.txt";
}

function guessMimeType(fileName) {
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  const map = {
    js: "text/javascript",
    mjs: "text/javascript",
    cjs: "text/javascript",
    ts: "text/plain",
    tsx: "text/plain",
    jsx: "text/plain",
    py: "text/x-python",
    html: "text/html",
    htm: "text/html",
    css: "text/css",
    json: "application/json",
    xml: "application/xml",
    yaml: "text/plain",
    yml: "text/plain",
    toml: "text/plain",
    md: "text/markdown",
    txt: "text/plain",
    csv: "text/csv",
    sql: "text/plain",
    sh: "text/plain",
    php: "text/plain",
    java: "text/plain",
    kt: "text/plain",
    go: "text/plain",
    rs: "text/plain",
    c: "text/plain",
    cpp: "text/plain",
    h: "text/plain",
    cs: "text/plain",
    dart: "text/plain",
    rb: "text/plain",
    pdf: "application/pdf",
    zip: "application/zip",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  };
  return map[ext] || "application/octet-stream";
}

// ====== User State (Active Repo & Mode) ======
async function getUserState(env, chatId) {
  const key = "state:" + String(chatId);
  if (env.BOT_KV && typeof env.BOT_KV.get === "function") {
    try {
      const raw = await env.BOT_KV.get(key);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
  }
  return MEM_STATE.get(key) || { repo: "", mode: "", pendingIssue: "", pendingFile: "", draftPrompt: "", draftAgent: "" };
}

async function setUserState(env, chatId, patch) {
  const key = "state:" + String(chatId);
  const current = await getUserState(env, chatId);
  const next = {
    repo: patch.repo !== undefined ? patch.repo : current.repo || "",
    mode: patch.mode !== undefined ? patch.mode : current.mode || "",
    pendingIssue: patch.pendingIssue !== undefined ? patch.pendingIssue : current.pendingIssue || "",
    pendingFile: patch.pendingFile !== undefined ? patch.pendingFile : current.pendingFile || "",
    draftPrompt: patch.draftPrompt !== undefined ? patch.draftPrompt : current.draftPrompt || "",
    draftAgent: patch.draftAgent !== undefined ? patch.draftAgent : current.draftAgent || "",
  };
  MEM_STATE.set(key, next);
  if (env.BOT_KV && typeof env.BOT_KV.put === "function") {
    try {
      await env.BOT_KV.put(key, JSON.stringify(next));
    } catch (_) {}
  }
  return next;
}

// ====== Telegram API Helpers ======
function tgUrl(env, method) {
  return "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN.trim() + "/" + method;
}

function mainReplyKeyboard() {
  return {
    keyboard: [
      [{ text: BTN.PROMPT }, { text: BTN.REPOS }],
      [{ text: BTN.ACTIVE }, { text: BTN.FIX }],
      [{ text: BTN.CODE }, { text: BTN.RESEARCH }],
      [{ text: BTN.PLAN }, { text: BTN.REVIEW }],
      [{ text: BTN.PR }, { text: BTN.TEST }],
      [{ text: BTN.UPLOAD }, { text: BTN.REPLACE }],
      [{ text: BTN.NEW_REPO }],
    ],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: "সমস্যা, কোডের নির্দেশনা, স্ক্রিনশট, PDF বা ZIP পাঠান...",
  };
}

function repoInlineActions(shortName) {
  return {
    inline_keyboard: [
      [
        { text: "🌲 File Tree", callback_data: "act:tree:" + shortName },
        { text: "📜 Last Commits", callback_data: "act:log:" + shortName },
      ],
      [
        { text: "🧪 Live Test", callback_data: "act:test:" + shortName },
        { text: "📦 Unzip Repo ZIP", callback_data: "act:unzip:" + shortName },
      ],
      [{ text: "🗑️ Delete Files", callback_data: "act:delmenu:" + shortName }],
    ],
  };
}

async function sendTelegram(env, chatId, text, replyMarkup) {
  const str = String(text || "");
  const limit = 3900;
  for (let i = 0; i < str.length || i === 0; i += limit) {
    const chunk = str.slice(i, i + limit) || " ";
    const isLast = i + limit >= str.length;
    const body = {
      chat_id: chatId,
      text: chunk,
      disable_web_page_preview: true,
    };
    if (isLast && replyMarkup) {
      body.reply_markup = replyMarkup;
    } else if (isLast && !replyMarkup) {
      body.reply_markup = mainReplyKeyboard();
    }
    await fetch(tgUrl(env, "sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
}

async function sendTelegramDocument(env, chatId, fileName, contentBytesOrString, caption) {
  const bytes =
    contentBytesOrString instanceof Uint8Array
      ? contentBytesOrString
      : new TextEncoder().encode(String(contentBytesOrString));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  const blob = new Blob([bytes], { type: guessMimeType(fileName) });
  form.append("document", blob, fileName);
  if (caption) form.append("caption", String(caption).slice(0, 950));
  await fetch(tgUrl(env, "sendDocument"), {
    method: "POST",
    body: form,
  });
}

async function answerCallback(env, callbackQueryId, text) {
  await fetch(tgUrl(env, "answerCallbackQuery"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text: text || "" }),
  });
}

async function downloadTelegramFile(env, fileId) {
  const infoRes = await fetch(tgUrl(env, "getFile"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: fileId }),
  });
  const infoData = await infoRes.json();
  if (!infoData.ok || !infoData.result || !infoData.result.file_path) {
    throw new Error("Telegram থেকে ফাইল ডাউনলোড লিংক পাওয়া যায়নি।");
  }
  const filePath = infoData.result.file_path;
  const dlUrl =
    "https://api.telegram.org/file/bot" + env.TELEGRAM_BOT_TOKEN.trim() + "/" + filePath;
  const fileRes = await fetch(dlUrl);
  if (!fileRes.ok) {
    throw new Error("Telegram ফাইল ডাউনলোড ব্যর্থ হয়েছে: " + fileRes.status);
  }
  const buf = await fileRes.arrayBuffer();
  return { filePath: filePath, bytes: new Uint8Array(buf) };
}

function statusText(state) {
  const repoLine = state.repo ? "📌 অ্যাক্টিভ রিপো: " + state.repo : "📌 অ্যাক্টিভ রিপো: এখনো সিলেক্ট করা হয়নি";
  const modeNames = {
    fix: "🛠️ Problem Fix",
    code: "💻 Coding Agent",
    research: "🔍 Research",
    plan: "🗺️ Planning",
    review: "📝 Code Review",
    pr: "🔀 Pull Request",
    test: "🧪 Live Test",
    prompt_draft: "✍️ Write Prompt",
    replace: "🔁 Replace File",
    new_repo: "➕ New Repo",
  };
  const modeLine = state.mode
    ? "🤖 অ্যাক্টিভ মোড: " + (modeNames[state.mode] || state.mode)
    : "🤖 অ্যাক্টিভ মোড: Auto (বাটন চাপুন অথবা সরাসরি লিখুন)";

  return [
    "✨ GitHub Multi-Agent Studio Pro",
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    repoLine,
    modeLine,
    "",
    "যা পাঠাতে পারবেন:",
    "• যেকোনো কোডের সমস্যা / নতুন ফিচারের টেক্সট",
    "• এররের স্ক্রিনশট / ফটো (অটো অ্যানালাইসিস ও ফিক্স)",
    "• ZIP ফাইল বা যেকোনো কোড ফাইল (.js, .py, .php, .html, .java ইত্যাদি)",
    "• PDF ফাইল (স্পেক/ডকুমেন্টেশন দেখে কোড তৈরি বা ফিক্স)",
    "",
    "নিচের স্থায়ী কিবোর্ড থেকে মোড বেছে নিন।",
  ].join("\n");
}

// ====== GitHub API Helpers ======
async function ghFetch(env, path, options) {
  const res = await fetch(GH + path, Object.assign({ headers: ghHeaders(env) }, options || {}));
  const text = await res.text();
  if (!res.ok) throw new Error("GitHub " + res.status + ": " + text.slice(0, 260));
  return text ? JSON.parse(text) : {};
}

async function resolveRepo(env, repoInput) {
  const clean = String(repoInput || "").trim().replace(/^\/+|\/+$/g, "");
  if (!clean) throw new Error("রিপোজিটরির নাম দিন (যেমন: my-repo বা owner/my-repo)।");
  if (clean.includes("/")) return clean;
  const user = await ghFetch(env, "/user");
  return user.login + "/" + clean;
}

async function getRepoInfo(env, fullRepo) {
  return ghFetch(env, "/repos/" + fullRepo);
}

async function getRecursiveTree(env, fullRepo, branch) {
  const data = await ghFetch(
    env,
    "/repos/" + fullRepo + "/git/trees/" + encodeURIComponent(branch) + "?recursive=1"
  );
  if (!data.tree) return [];
  return data.tree
    .filter((item) => {
      if (item.type !== "blob") return false;
      if (item.path.includes("node_modules/")) return false;
      if (item.path.includes(".git/")) return false;
      if (item.path.includes("dist/")) return false;
      if (item.path.includes("build/")) return false;
      return true;
    })
    .map((item) => ({ path: item.path, size: item.size || 0 }));
}

async function readFileContent(env, fullRepo, filePath, branch) {
  try {
    const encoded = normalizePath(filePath).split("/").map(encodeURIComponent).join("/");
    const data = await ghFetch(
      env,
      "/repos/" + fullRepo + "/contents/" + encoded + "?ref=" + encodeURIComponent(branch)
    );
    if (!data || !data.content) return null;
    return fromBase64(data.content);
  } catch (_) {
    return null;
  }
}

async function readBinaryFileBytes(env, fullRepo, filePath, branch) {
  const encoded = normalizePath(filePath).split("/").map(encodeURIComponent).join("/");
  const res = await fetch(
    GH + "/repos/" + fullRepo + "/contents/" + encoded + "?ref=" + encodeURIComponent(branch),
    { headers: ghHeaders(env) }
  );
  if (!res.ok) throw new Error("GitHub থেকে ফাইল পড়া যায়নি: " + res.status);
  const data = await res.json();
  if (data.content && data.encoding === "base64") {
    const bin = atob(data.content.replace(/\s+/g, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (data.download_url) {
    const dl = await fetch(data.download_url, {
      headers: { Authorization: "Bearer " + env.GITHUB_TOKEN.trim() },
    });
    if (!dl.ok) throw new Error("ZIP ডাউনলোড ব্যর্থ: " + dl.status);
    return new Uint8Array(await dl.arrayBuffer());
  }
  throw new Error("ফাইলের কনটেন্ট পাওয়া যায়নি।");
}

// Fallback per-file commit via Contents API (immune to git/trees 404 & missing workflow scope!)
async function commitChangesViaContentsFallback(env, fullRepo, targetBranch, changes, commitMessage) {
  let lastSha = "";
  const skipped = [];

  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i];
    const cleanPath = normalizePath(ch.path);
    if (!isSafeRepoPath(cleanPath)) continue;
    const encoded = cleanPath.split("/").map(encodeURIComponent).join("/");

    try {
      // Check existing sha if file already exists
      let existingSha = null;
      const getRes = await fetch(
        GH + "/repos/" + fullRepo + "/contents/" + encoded + "?ref=" + encodeURIComponent(targetBranch),
        { headers: ghHeaders(env) }
      );
      if (getRes.ok) {
        const gData = await getRes.json();
        existingSha = gData.sha || null;
      }

      if (ch.action === "delete") {
        if (!existingSha) continue;
        const delRes = await fetch(GH + "/repos/" + fullRepo + "/contents/" + encoded, {
          method: "DELETE",
          headers: ghHeaders(env),
          body: JSON.stringify({
            message: commitMessage + " (delete " + cleanPath + ")",
            sha: existingSha,
            branch: targetBranch,
          }),
        });
        if (!delRes.ok) throw new Error("DELETE " + delRes.status);
        const delData = await delRes.json();
        if (delData.commit && delData.commit.sha) lastSha = delData.commit.sha;
      } else {
        const b64 = ch.encoding === "base64" ? ch.content : toBase64(String(ch.content || ""));
        const body = {
          message: commitMessage + " (" + cleanPath + ")",
          content: b64,
          branch: targetBranch,
        };
        if (existingSha) body.sha = existingSha;

        const putRes = await fetch(GH + "/repos/" + fullRepo + "/contents/" + encoded, {
          method: "PUT",
          headers: ghHeaders(env),
          body: JSON.stringify(body),
        });
        const putText = await putRes.text();
        if (!putRes.ok) throw new Error("PUT " + putRes.status + ": " + putText.slice(0, 120));
        const putData = putText ? JSON.parse(putText) : {};
        if (putData.commit && putData.commit.sha) lastSha = putData.commit.sha;
      }
    } catch (err) {
      skipped.push(cleanPath);
    }
  }

  if (!lastSha && skipped.length > 0) {
    throw new Error("কোনো ফাইলই কমিট করা যায়নি। স্কিপড: " + skipped.join(", "));
  }
  return lastSha || "committed";
}

async function commitChangesAtomic(
  env,
  fullRepo,
  baseBranch,
  targetBranch,
  createNewBranch,
  changes,
  commitMessage
) {
  const lockKey = fullRepo + ":" + targetBranch;
  const prevLock = REPO_LOCKS.get(lockKey) || Promise.resolve();
  let releaseLock;
  const myLock = new Promise((res) => { releaseLock = res; });
  REPO_LOCKS.set(lockKey, prevLock.then(() => myLock, () => myLock));
  await prevLock;

  const maxAttempts = createNewBranch ? 1 : 5;
  let lastErr = null;

  try {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const refData = await ghFetch(env, "/repos/" + fullRepo + "/git/ref/heads/" + baseBranch);
      const baseCommitSha = refData.object.sha;

      if (createNewBranch && attempt === 1) {
        await ghFetch(env, "/repos/" + fullRepo + "/git/refs", {
          method: "POST",
          body: JSON.stringify({
            ref: "refs/heads/" + targetBranch,
            sha: baseCommitSha,
          }),
        });
      }

      const baseCommit = await ghFetch(env, "/repos/" + fullRepo + "/git/commits/" + baseCommitSha);
      const treeItems = [];

      for (let i = 0; i < changes.length; i++) {
        const ch = changes[i];
        const cleanPath = normalizePath(ch.path);
        if (!isSafeRepoPath(cleanPath)) continue;

        if (ch.action === "delete") {
          treeItems.push({ path: cleanPath, mode: "100644", type: "blob", sha: null });
        } else {
          const b64 =
            ch.encoding === "base64" ? ch.content : toBase64(String(ch.content || ""));
          const blob = await ghFetch(env, "/repos/" + fullRepo + "/git/blobs", {
            method: "POST",
            body: JSON.stringify({ content: b64, encoding: "base64" }),
          });
          treeItems.push({ path: cleanPath, mode: "100644", type: "blob", sha: blob.sha });
        }
      }

      if (treeItems.length === 0) throw new Error("কোনো বৈধ ফাইল পরিবর্তনের তালিকা পাওয়া যায়নি।");

      const newTree = await ghFetch(env, "/repos/" + fullRepo + "/git/trees", {
        method: "POST",
        body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: treeItems }),
      });

      const newCommit = await ghFetch(env, "/repos/" + fullRepo + "/git/commits", {
        method: "POST",
        body: JSON.stringify({
          message: commitMessage,
          tree: newTree.sha,
          parents: [baseCommitSha],
        }),
      });

      await ghFetch(env, "/repos/" + fullRepo + "/git/refs/heads/" + targetBranch, {
        method: "PATCH",
        body: JSON.stringify({ sha: newCommit.sha, force: false }),
      });

      return newCommit.sha;
    } catch (err) {
      lastErr = err;
      const em = err instanceof Error ? err.message : String(err);
      if (em.includes("404") || em.includes("403") || em.includes("git/trees")) {
        // Permanent fix: never crash on git/trees 404 (e.g. missing workflow scope or empty tree)
        return await commitChangesViaContentsFallback(env, fullRepo, targetBranch, changes, commitMessage);
      }
      if (attempt < maxAttempts && (em.includes("422") || em.includes("Reference cannot be updated") || em.includes("fast forward"))) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error("GitHub commit failed.");
  } finally {
    if (releaseLock) releaseLock();
  }
}

async function openPullRequest(env, fullRepo, headBranch, baseBranch, title, body) {
  const pr = await ghFetch(env, "/repos/" + fullRepo + "/pulls", {
    method: "POST",
    body: JSON.stringify({ title: title, head: headBranch, base: baseBranch, body: body }),
  });
  return pr.html_url;
}

// ====== Gemini AI Helpers (Text + Vision + PDF) ======
function parseJsonSafe(raw) {
  const trimmed = String(raw || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error("AI সঠিক JSON উত্তর দেয়নি।");
  }
}

function parseCodeBlocks(raw) {
  const text = String(raw || "");
  const meta = {
    rootCause: "",
    riskLevel: "Low",
    commitMessage: "",
    summary: "",
  };
  const changes = [];

  const metaMatch = text.match(/<<<META>>>([\s\S]*?)<<<END_META>>>/);
  if (metaMatch) {
    const lines = metaMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("COMMIT:")) meta.commitMessage = line.slice(7).trim();
      else if (line.startsWith("RISK:")) meta.riskLevel = line.slice(5).trim();
      else if (line.startsWith("ROOT_CAUSE:")) meta.rootCause = line.slice(11).trim();
      else if (line.startsWith("SUMMARY:")) meta.summary = line.slice(8).trim();
    }
  }

  const fileRegex = /<<<FILE:\s*([^>]+?)>>>\r?\n([\s\S]*?)\r?\n<<<END_FILE>>>/g;
  let m;
  while ((m = fileRegex.exec(text)) !== null) {
    const filePath = normalizePath(m[1]);
    if (filePath) {
      changes.push({ path: filePath, action: "upsert", content: m[2] });
    }
  }

  const delRegex = /<<<DELETE:\s*([^>]+?)>>>/g;
  while ((m = delRegex.exec(text)) !== null) {
    const delPath = normalizePath(m[1]);
    if (delPath) {
      changes.push({ path: delPath, action: "delete" });
    }
  }

  // Fallback if AI still returned JSON
  if (changes.length === 0) {
    try {
      const j = parseJsonSafe(text);
      if (Array.isArray(j.changes)) {
        return {
          rootCause: j.rootCause || j.analysis || "",
          riskLevel: j.riskLevel || "Low",
          commitMessage: j.commitMessage || "",
          summary: j.summary || j.analysis || "",
          changes: j.changes,
        };
      }
      if (Array.isArray(j.files)) {
        return {
          rootCause: j.analysis || "",
          riskLevel: "Low",
          commitMessage: "",
          summary: j.analysis || "",
          changes: j.files.map((f) => ({ path: f.path, action: "upsert", content: f.content })),
        };
      }
    } catch (_) {}
  }

  return {
    rootCause: meta.rootCause,
    riskLevel: meta.riskLevel || "Low",
    commitMessage: meta.commitMessage,
    summary: meta.summary,
    changes: changes,
  };
}

async function callGemini(env, systemPrompt, userPrompt, asJson, mediaParts) {
  const model = (env.AI_MODEL || "gemini-3.5-flash-lite").trim().replace(/^models\//, "");
  const key = (env.AI_API_KEY || "").trim();
  if (!key) throw new Error("AI_API_KEY সেট করা নেই।");

  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    model +
    ":generateContent?key=" +
    key;

  const parts = [{ text: String(userPrompt || "") }];
  if (Array.isArray(mediaParts)) {
    for (let i = 0; i < mediaParts.length; i++) {
      parts.push(mediaParts[i]);
    }
  }

  const genConfig = { temperature: 0.2, maxOutputTokens: 65536 };
  if (asJson) genConfig.responseMimeType = "application/json";

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: parts }],
      generationConfig: genConfig,
    }),
  });

  if (!res.ok) {
    throw new Error("Gemini API " + res.status + ": " + (await res.text()).slice(0, 300));
  }
  const data = await res.json();
  const text =
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts
      .map((p) => p.text || "")
      .join("");
  if (!text) throw new Error("Gemini খালি উত্তর দিয়েছে।");
  return asJson ? parseJsonSafe(text) : text;
}

// ====== Improved Reference-Based Context Scanner ======
function extractMentionedPaths(tree, taskText) {
  const lower = String(taskText || "").toLowerCase();
  const matches = [];
  for (let i = 0; i < tree.length; i++) {
    const p = tree[i].path;
    const base = basenameOf(p).toLowerCase();
    if (lower.includes(p.toLowerCase()) || (base.length >= 4 && lower.includes(base))) {
      matches.push(p);
    }
  }
  return matches;
}

async function gatherRepoContext(env, fullRepo, task) {
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  const tree = await getRecursiveTree(env, fullRepo, branch);
  const treeList = tree.slice(0, 200).map((f) => f.path + " (" + f.size + "b)");

  const pinned = [];
  // 1. Always include core config files if they exist
  for (let i = 0; i < CORE_CONFIG_FILES.length; i++) {
    const target = CORE_CONFIG_FILES[i];
    const found = tree.find((f) => f.path === target || f.path.endsWith("/" + target));
    if (found && !pinned.includes(found.path)) pinned.push(found.path);
  }
  // 2. Include any files directly mentioned in the error/task/stacktrace
  const mentioned = extractMentionedPaths(tree, task);
  for (let i = 0; i < mentioned.length && pinned.length < 7; i++) {
    if (!pinned.includes(mentioned[i])) pinned.push(mentioned[i]);
  }

  let selectedPaths = pinned.slice(0, 10);

  // 3. Ask AI to pick additional relevant files up to 10 total
  if (tree.length > 0 && selectedPaths.length < 10) {
    try {
      const plan = await callGemini(
        env,
        'You are a Principal Engineer. Pick the most relevant files to inspect so you can accurately understand dependencies and fix the task/error. Respond ONLY with JSON: {"filesToRead":["path1","path2"]}',
        "Repo: " +
          fullRepo +
          "\nTask / Error:\n" +
          task +
          "\n\nAlready selected:\n" +
          selectedPaths.join("\n") +
          "\n\nRepository File Tree:\n" +
          treeList.join("\n"),
        true
      );
      if (Array.isArray(plan.filesToRead)) {
        for (let i = 0; i < plan.filesToRead.length && selectedPaths.length < 10; i++) {
          const cand = normalizePath(plan.filesToRead[i]);
          if (cand && !selectedPaths.includes(cand)) selectedPaths.push(cand);
        }
      }
    } catch (_) {}
  }

  const fileContext = [];
  for (let i = 0; i < selectedPaths.length; i++) {
    const content = await readFileContent(env, fullRepo, selectedPaths[i], branch);
    if (content !== null && content.length <= 150000) {
      fileContext.push("=== FILE: " + selectedPaths[i] + " ===\n" + content);
    }
  }

  return {
    branch: branch,
    treeList: treeList,
    selectedPaths: selectedPaths,
    fileContext: fileContext,
  };
}

// ====== 6 Specialized Agents ======
async function runReportAgent(env, chatId, fullRepo, instruction, agentType, mediaParts) {
  const titles = {
    research: "🔍 Research Agent",
    plan: "🗺️ Planning Agent",
    review: "🧪 Code Review Agent",
  };
  const systemPrompts = {
    research:
      "You are a Principal Technical Research Agent. Inspect the provided repository files, configs, and any attached image/PDF. Reply clearly in Bengali with structured bullet points covering: architecture, dependencies, exact file locations, how the feature works, and risks. Never invent files that aren't in the tree.",
    plan:
      "You are a Software Architecture Planning Agent. Create a crisp, numbered implementation plan in Bengali covering: exact files to modify/create (with proper extensions), step-by-step order, edge cases, and verification steps. Make it detailed enough that a Coding Agent can execute it directly.",
    review:
      "You are a Senior Security & Code Review Agent. Audit the repository files strictly for bugs, runtime errors, security issues, missing imports, and edge cases. Reply in concise Bengali with numbered issues (#1, #2, ...) including severity (Critical/High/Medium), exact file path + line/function, root cause, and exact fix suggestion.",
  };

  await sendTelegram(env, chatId, titles[agentType] + " — " + fullRepo + " বিশ্লেষণ করছি...");
  const ctx = await gatherRepoContext(env, fullRepo, instruction);

  const userPrompt = [
    "Repository: " + fullRepo + " (branch: " + ctx.branch + ")",
    "Focus / Question: " + instruction,
    "",
    "File tree:",
    ctx.treeList.join("\n") || "(empty repository)",
    "",
    "Selected files read (" + ctx.selectedPaths.join(", ") + "):",
    ctx.fileContext.join("\n\n") || "(none)",
  ].join("\n");

  const report = await callGemini(env, systemPrompts[agentType], userPrompt, false, mediaParts);
  const shortName = fullRepo.split("/")[1] || fullRepo;
  await sendTelegram(
    env,
    chatId,
    titles[agentType] + " — " + fullRepo + "\n━━━━━━━━━━━━━━━━━━━━━━━━\n" + report,
    repoInlineActions(shortName)
  );
}

async function runWriteAgent(env, chatId, fullRepo, instruction, mode, mediaParts) {
  const labels = {
    fix: "🛠️ Problem Fix Agent",
    code: "💻 Coding Agent",
    pr: "🔀 Pull Request Agent",
  };
  const roles = {
    fix:
      "You are a Principal Debugging & Problem Fix Agent. Find the EXACT root cause in the repository (or attached screenshot/PDF/error log). Apply the minimal, clean, verified fix without breaking unrelated code or changing working conventions.",
    code:
      "You are a Senior Polyglot Coding Agent fluent in ALL programming languages (JavaScript, TypeScript, Python, PHP, Java, Kotlin, Go, Rust, C/C++/C#, Dart/Flutter, HTML, CSS, SQL, Shell, etc.). Implement complete, production-ready code with exact matching file extensions, clean imports, proper error handling, and zero TODO stubs or placeholders.",
    pr:
      "You are a careful Pull Request Agent. Implement the requested change cleanly across the exact required files so a reviewer can safely merge the PR.",
  };

  await sendTelegram(env, chatId, labels[mode] + "\n1/3 রিপো রেফারেন্স স্ক্যান করছি (" + fullRepo + ")...");
  const ctx = await gatherRepoContext(env, fullRepo, instruction);

  await sendTelegram(
    env,
    chatId,
    labels[mode] + "\n2/3 কোড লিখছি (" + ctx.selectedPaths.length + "টি ফাইল পড়া হয়েছে)..."
  );

  const systemPrompt = [
    roles[mode],
    "Always write COMPLETE, full, production-ready file contents (unlimited lines and columns; NEVER truncate or use '// ... rest of code').",
    "Do NOT create or modify .github/workflows/*.yml files unless the user explicitly asks for GitHub Actions CI.",
    "Verify syntax, imports, variable names, and exact matching file extensions before responding.",
    "IMPORTANT: Do NOT wrap code in JSON or markdown fences. Use EXACTLY this raw block format so quotes and backslashes never break:",
    "<<<META>>>",
    "COMMIT: conventional commit message",
    "RISK: Low | Medium | High",
    "ROOT_CAUSE: short Bengali explanation of root cause or goal",
    "SUMMARY: short Bengali summary of exact changes made",
    "<<<END_META>>>",
    "<<<FILE: relative/path/file.ext>>>",
    "<RAW FULL FILE CONTENT HERE>",
    "<<<END_FILE>>>",
    "(Repeat <<<FILE: ...>>> blocks for every file to create/update. For deletion use: <<<DELETE: old/path.ext>>>)",
  ].join("\n");

  const userPrompt = [
    "Repository: " + fullRepo + " (branch: " + ctx.branch + ")",
    "Task / Error / Reference:",
    instruction,
    "",
    "File tree:",
    ctx.treeList.join("\n") || "(empty repository)",
    "",
    "Existing reference files read:",
    ctx.fileContext.join("\n\n") || "(none)",
  ].join("\n");

  const rawOutput = await callGemini(env, systemPrompt, userPrompt, false, mediaParts);
  const output = parseCodeBlocks(rawOutput);
  if (!Array.isArray(output.changes) || output.changes.length === 0) {
    throw new Error("এজেন্ট কোনো ফাইল পরিবর্তনের তালিকা দেয়নি।");
  }

  // Filter & validate paths (self-check)
  const validChanges = output.changes.filter((c) => {
    const p = normalizePath(c.path);
    if (!isSafeRepoPath(p)) return false;
    if (c.action !== "delete" && (c.content === undefined || c.content === null || String(c.content).trim() === "")) {
      return false;
    }
    c.path = p;
    return true;
  });

  if (validChanges.length === 0) {
    throw new Error("বৈধ কোনো ফাইল কনটেন্ট পাওয়া যায়নি।");
  }

  const commitMessage = output.commitMessage || "fix: update via " + mode + " agent";
  const changedPaths = validChanges.map((c) => (c.action === "delete" ? "[-] " : "[+] ") + c.path);

  await sendTelegram(
    env,
    chatId,
    labels[mode] + "\n3/3 GitHub-এ কমিট করছি (" + validChanges.length + "টি ফাইল)..."
  );

  const shortName = fullRepo.split("/")[1] || fullRepo;

  if (mode === "pr") {
    const branchName = "agent/" + Date.now();
    await commitChangesAtomic(env, fullRepo, ctx.branch, branchName, true, validChanges, commitMessage);
    const prBody = [
      "**Root Cause / Goal:** " + (output.rootCause || instruction),
      "**Risk Level:** " + (output.riskLevel || "Low"),
      "",
      output.summary || "",
      "",
      "Changed files:",
      changedPaths.join("\n"),
    ].join("\n");
    const prUrl = await openPullRequest(env, fullRepo, branchName, ctx.branch, commitMessage, prBody);
    await sendTelegram(
      env,
      chatId,
      [
        "✅ Pull Request তৈরি হয়েছে!",
        "রিপো: " + fullRepo,
        "ব্রাঞ্চ: " + branchName + " → " + ctx.branch,
        "কারণ/লক্ষ্য: " + (output.rootCause || "-"),
        "রিস্ক: " + (output.riskLevel || "Low"),
        "",
        "সারাংশ: " + (output.summary || ""),
        "ফাইলসমূহ:\n" + changedPaths.join("\n"),
        "",
        "PR লিংক: " + prUrl,
      ].join("\n"),
      repoInlineActions(shortName)
    );
  } else {
    const sha = await commitChangesAtomic(
      env,
      fullRepo,
      ctx.branch,
      ctx.branch,
      false,
      validChanges,
      commitMessage
    );
    await sendTelegram(
      env,
      chatId,
      [
        "✅ " + labels[mode] + " সম্পন্ন হয়েছে!",
        "রিপো: " + fullRepo + " (" + ctx.branch + ")",
        "Commit: " + sha.slice(0, 7) + " — " + commitMessage,
        "কারণ/লক্ষ্য: " + (output.rootCause || "-"),
        "রিস্ক: " + (output.riskLevel || "Low"),
        "",
        "সারাংশ: " + (output.summary || ""),
        "ফাইলসমূহ:\n" + changedPaths.join("\n"),
        "",
        "GitHub: https://github.com/" + fullRepo + "/commit/" + sha,
      ].join("\n"),
      repoInlineActions(shortName)
    );
  }

  // Also send up to 5 created/updated files directly in Telegram with proper extensions
  const upserts = validChanges.filter((c) => c.action !== "delete").slice(0, 15);
  for (let i = 0; i < upserts.length; i++) {
    await sendTelegramDocument(
      env,
      chatId,
      basenameOf(upserts[i].path),
      String(upserts[i].content),
      "📄 " + upserts[i].path
    );
  }
}

// Standalone AI Code / Fix Generator (when no active repo is selected or fixing uploaded files/ZIP/PDF)
async function runStandaloneCodeAgent(env, chatId, instruction, filesContext, mediaParts, modeLabel) {
  await sendTelegram(env, chatId, (modeLabel || "💻 Coding Agent") + " — বিশ্লেষণ ও কোড তৈরি করছি...");

  const systemPrompt = [
    "You are a Principal Polyglot Software Engineer fluent in ALL programming languages (JS/TS, Python, PHP, Java, Kotlin, Go, Rust, C/C++/C#, Dart/Flutter, HTML/CSS/SQL, Shell, etc.).",
    "Analyze the user's request and any attached files, ZIP contents, screenshot, or PDF carefully.",
    "Always generate COMPLETE, working, production-ready files with exact matching file extensions (unlimited lines and columns; NEVER truncate, NEVER leave TODOs).",
    "IMPORTANT: Do NOT wrap code in JSON or markdown fences. Use EXACTLY this raw block format:",
    "<<<META>>>",
    "SUMMARY: clear Bengali explanation of what was wrong (or built) and exact fixes",
    "<<<END_META>>>",
    "<<<FILE: relative/path/file.ext>>>",
    "<RAW FULL FILE CONTENT HERE>",
    "<<<END_FILE>>>",
  ].join("\n");

  const userPrompt = [
    "User Request / Problem:",
    instruction || "Analyze the attached content, identify any bugs/errors, and provide fixed complete files.",
    "",
    filesContext ? "Attached Files Content:\n" + filesContext : "",
  ].join("\n");

  const rawOutput = await callGemini(env, systemPrompt, userPrompt, false, mediaParts);
  const parsed = parseCodeBlocks(rawOutput);
  const files = parsed.changes.filter((c) => c.action !== "delete").map((c) => ({ path: c.path, content: c.content }));

  await sendTelegram(
    env,
    chatId,
    (modeLabel || "💻 AI Result") +
      "\n━━━━━━━━━━━━━━━━━━━━━━━━\n" +
      (parsed.summary || parsed.rootCause || "কাজ সম্পন্ন হয়েছে।") +
      (files.length > 0 ? "\n\nনিচে ফিক্সড/তৈরি করা ফাইলগুলো দেওয়া হলো (" + files.length + "টি):" : "")
  );

  for (let i = 0; i < Math.min(files.length, 15); i++) {
    const f = files[i];
    if (!f || !f.path || f.content === undefined) continue;
    await sendTelegramDocument(
      env,
      chatId,
      basenameOf(f.path),
      String(f.content),
      "📄 " + normalizePath(f.path)
    );
  }

  return files;
}

// ====== Live Testing Agent (GitHub Actions CI + URL Health Check + AI Dry-Run) ======
async function runLiveUrlTest(env, chatId, targetUrl) {
  await sendTelegram(env, chatId, "🧪 Live URL টেস্ট করছি: " + targetUrl);
  const start = Date.now();
  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      headers: { "User-Agent": "telegram-github-live-test-agent" },
    });
    const elapsed = Date.now() - start;
    const contentType = res.headers.get("content-type") || "unknown";
    const bodyText = (await res.text()).slice(0, 600);
    const ok = res.ok;

    const lines = [
      (ok ? "✅" : "❌") + " Live URL Health Check",
      "━━━━━━━━━━━━━━━━━━━━━━━━",
      "URL: " + targetUrl,
      "HTTP Status: " + res.status + " " + (res.statusText || ""),
      "Latency: " + elapsed + " ms",
      "Content-Type: " + contentType,
      "",
      ok ? "রেসপন্স প্রিভিউ:" : "এরর রেসপন্স প্রিভিউ:",
      bodyText.replace(/\s+/g, " ").slice(0, 350) || "(empty body)",
    ];
    await sendTelegram(env, chatId, lines.join("\n"));
  } catch (err) {
    const elapsed = Date.now() - start;
    await sendTelegram(
      env,
      chatId,
      [
        "❌ Live URL কানেক্ট করা যায়নি",
        "URL: " + targetUrl,
        "সময়: " + elapsed + " ms",
        "কারণ: " + (err instanceof Error ? err.message : String(err)),
      ].join("\n")
    );
  }
}

async function setupGitHubActionsCI(env, chatId, fullRepo) {
  await sendTelegram(env, chatId, "⚙️ " + fullRepo + "-এর জন্য GitHub Actions CI সেটআপ করছি...");
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  const tree = await getRecursiveTree(env, fullRepo, branch);
  const paths = tree.map((f) => f.path.toLowerCase());

  const hasPy = paths.some((p) => p.endsWith(".py") || p.endsWith("requirements.txt") || p.endsWith("pyproject.toml"));
  const hasNode = paths.some((p) => p.endsWith("package.json") || p.endsWith(".js") || p.endsWith(".ts"));
  const hasGo = paths.some((p) => p.endsWith("go.mod"));
  const hasPhp = paths.some((p) => p.endsWith(".php") || p.endsWith("composer.json"));

  const steps = ["      - uses: actions/checkout@v4"];
  if (hasPy) {
    steps.push(
      "      - name: Setup Python",
      "        uses: actions/setup-python@v5",
      "        with:",
      '          python-version: "3.11"',
      "      - name: Python Syntax & Import Check",
      "        run: |",
      "          if [ -f requirements.txt ]; then pip install -r requirements.txt || true; fi",
      "          python -m compileall -q ."
    );
  }
  if (hasNode) {
    steps.push(
      "      - name: Setup Node.js",
      "        uses: actions/setup-node@v4",
      "        with:",
      '          node-version: "20"',
      "      - name: Node.js Syntax Check",
      "        run: |",
      '          find . -maxdepth 4 -name "*.js" -not -path "./node_modules/*" -print0 | xargs -0 -r -n1 node --check',
      '          if [ -f package.json ] && grep -q \'"test"\' package.json; then npm test || true; fi'
    );
  }
  if (hasGo) {
    steps.push(
      "      - name: Setup Go",
      "        uses: actions/setup-go@v5",
      "        with:",
      '          go-version: "1.22"',
      "      - name: Go Vet & Build Check",
      "        run: go vet ./... && go build ./..."
    );
  }
  if (hasPhp) {
    steps.push(
      "      - name: PHP Syntax Lint",
      "        run: find . -maxdepth 4 -name '*.php' -print0 | xargs -0 -r -n1 php -l"
    );
  }
  if (!hasPy && !hasNode && !hasGo && !hasPhp) {
    steps.push(
      "      - name: Basic Repo Structure Check",
      "        run: ls -la"
    );
  }

  const workflowYaml = [
    "name: Live CI Test",
    "on:",
    "  push:",
    "    branches: [" + branch + "]",
    "  pull_request:",
    "    branches: [" + branch + "]",
    "  workflow_dispatch:",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    steps.join("\n"),
    "",
  ].join("\n");

  let sha = "";
  try {
    sha = await commitChangesAtomic(
      env,
      fullRepo,
      branch,
      branch,
      false,
      [{ path: ".github/workflows/ci-test.yml", action: "upsert", content: workflowYaml }],
      "ci: add automated GitHub Actions live test workflow"
    );
  } catch (err) {
    const em = err instanceof Error ? err.message : String(err);
    await sendTelegramDocument(
      env,
      chatId,
      "ci-test.yml",
      workflowYaml,
      "📄 .github/workflows/ci-test.yml (ম্যানুয়ালি আপলোডের জন্য)"
    );
    if (em.includes("404") || em.includes("403") || em.includes("workflow")) {
      await sendTelegram(
        env,
        chatId,
        [
          "⚠️ GitHub টোকেনে workflow পারমিশন না থাকায় ফাইলটি সরাসরি কমিট হয়নি।",
          "",
          "সমাধান (যেকোনো একটি করুন):",
          "১) আপনার GitHub Token-এ `workflow` স্কোপ (Classic PAT) অথবা `Workflows: Read and write` (Fine-grained PAT) চালু করুন।",
          "২) অথবা উপরের `ci-test.yml` ফাইলটি ডাউনলোড করে রিপোর `.github/workflows/ci-test.yml` পাথে আপলোড করে দিন।",
        ].join("\n")
      );
      return;
    }
    throw err;
  }

  const shortName = fullRepo.split("/")[1] || fullRepo;
  await sendTelegram(
    env,
    chatId,
    [
      "✅ GitHub Actions CI সেটআপ সম্পন্ন হয়েছে!",
      "ফাইল: .github/workflows/ci-test.yml",
      "Commit: " + sha.slice(0, 7),
      "",
      "এখন থেকে প্রতিবার কোড পুশ হলেই GitHub সার্ভারে অটোমেটিক সিনট্যাক্স ও বিল্ড টেস্ট রান হবে।",
      "রেজাল্ট দেখতে কয়েক সেকেন্ড পর আবার 🧪 Live Test চাপুন।",
    ].join("\n"),
    {
      inline_keyboard: [
        [{ text: "🧪 টেস্ট স্ট্যাটাস দেখুন", callback_data: "act:test:" + shortName }],
        [{ text: "📂 Actions পেজ খুলুন", url: "https://github.com/" + fullRepo + "/actions" }],
      ],
    }
  );
}

async function runLiveTestAgent(env, chatId, fullRepo, focus) {
  await sendTelegram(env, chatId, "🧪 Live Test Agent — " + fullRepo + " পরীক্ষা করছি (CI + Dry-Run)...");
  const shortName = fullRepo.split("/")[1] || fullRepo;

  // 1. Check real GitHub Actions CI runs
  let ciSummaryLines = [];
  let failedDetail = "";
  let hasCiWorkflow = false;

  try {
    const runsData = await ghFetch(env, "/repos/" + fullRepo + "/actions/runs?per_page=3");
    const runs = Array.isArray(runsData.workflow_runs) ? runsData.workflow_runs : [];
    if (runs.length > 0) {
      hasCiWorkflow = true;
      ciSummaryLines.push("📡 GitHub Actions CI (সর্বশেষ রান):");
      for (let i = 0; i < runs.length; i++) {
        const r = runs[i];
        const icon = r.status !== "completed" ? "⏳" : r.conclusion === "success" ? "✅" : "❌";
        ciSummaryLines.push(
          icon + " " + (r.name || "CI") + " [" + (r.head_branch || "") + "] — " + (r.conclusion || r.status)
        );
        if (i === 0 && r.conclusion === "failure") {
          try {
            const jobsData = await ghFetch(env, "/repos/" + fullRepo + "/actions/runs/" + r.id + "/jobs");
            const failedJobs = (jobsData.jobs || []).filter((j) => j.conclusion === "failure");
            const failedSteps = [];
            for (let j = 0; j < failedJobs.length; j++) {
              const steps = (failedJobs[j].steps || []).filter((st) => st.conclusion === "failure");
              for (let k = 0; k < steps.length; k++) {
                failedSteps.push(failedJobs[j].name + " → " + steps[k].name);
              }
            }
            if (failedSteps.length > 0) {
              failedDetail = "GitHub Actions CI failed at: " + failedSteps.join(", ") + " (" + r.html_url + ")";
              ciSummaryLines.push("   ↳ ফেইলড স্টেপ: " + failedSteps.join(", "));
            } else {
              failedDetail = "GitHub Actions CI run failed: " + r.html_url;
            }
          } catch (_) {
            failedDetail = "GitHub Actions CI run failed: " + r.html_url;
          }
        }
      }
    } else {
      ciSummaryLines.push("📡 GitHub Actions CI: এখনো কোনো রান পাওয়া যায়নি (নিচের বাটনে চাপলে অটো-সেটআপ হবে)।");
    }
  } catch (err) {
    ciSummaryLines.push("📡 GitHub Actions CI চেক করা যায়নি: " + (err instanceof Error ? err.message : String(err)));
  }

  // 2. AI Static Dry-Run Test (trace imports, syntax, missing env vars, runtime errors)
  const ctx = await gatherRepoContext(env, fullRepo, focus || "syntax error import bug crash runtime test");
  const systemPrompt = [
    "You are a Senior QA & Live Test Automation Engineer.",
    "Perform a strict static dry-run test across all provided repository files.",
    "Trace: (1) syntax errors / unclosed brackets, (2) missing or broken imports/packages, (3) undefined variables/functions, (4) invalid JSON/TOML/YAML configs, (5) missing environment variables, (6) obvious runtime crashes.",
    "Respond ONLY with valid JSON:",
    "{",
    '  "status": "PASS | WARNING | FAIL",',
    '  "report": "concise Bengali QA report listing PASS/FAIL checks with exact file names",',
    '  "fixInstruction": "exact fix instruction if WARNING/FAIL, else empty string"',
    "}",
  ].join("\n");

  const userPrompt = [
    "Repository: " + fullRepo + " (branch: " + ctx.branch + ")",
    "Focus: " + (focus || "Full smoke test & runtime verification"),
    failedDetail ? "Recent CI Failure: " + failedDetail : "",
    "",
    "File tree:",
    ctx.treeList.join("\n") || "(empty)",
    "",
    "Files read:",
    ctx.fileContext.join("\n\n") || "(none)",
  ].join("\n");

  const qa = await callGemini(env, systemPrompt, userPrompt, true);
  const qaStatus = (qa && qa.status) || "WARNING";
  const qaIcon = qaStatus === "PASS" ? "✅" : qaStatus === "FAIL" ? "❌" : "⚠️";
  const combinedFix = [failedDetail, (qa && qa.fixInstruction) || ""].filter(Boolean).join("\n");

  if (combinedFix) {
    await setUserState(env, chatId, { repo: fullRepo, mode: "fix", pendingIssue: combinedFix });
  }

  const finalMsg = [
    "🧪 Live Test রিপোর্ট — " + fullRepo,
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    ciSummaryLines.join("\n"),
    "",
    qaIcon + " AI Dry-Run স্ট্যাটাস: " + qaStatus,
    (qa && qa.report) || "কোনো বিস্তারিত রিপোর্ট পাওয়া যায়নি।",
    "",
    "টিপস: কোনো লাইভ URL চেক করতে চাইলে সরাসরি লিংক পাঠান (যেমন: https://example.com)।",
  ].join("\n");

  const buttons = [];
  if (combinedFix) {
    buttons.push([{ text: "🛠️ সমস্যা অটো-ফিক্স করুন (" + shortName + ")", callback_data: "autofix:" + shortName }]);
  }
  if (!hasCiWorkflow) {
    buttons.push([{ text: "⚙️ GitHub Actions CI সেটআপ করুন", callback_data: "ci:setup:" + shortName }]);
  } else {
    buttons.push([{ text: "📂 Actions পেজ খুলুন", url: "https://github.com/" + fullRepo + "/actions" }]);
  }

  await sendTelegram(env, chatId, finalMsg, { inline_keyboard: buttons });
}

// ====== Native Zero-Dependency ZIP Extractor (Web Standard DecompressionStream) ======
async function inflateRawBytes(compressedBytes) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(compressedBytes);
  writer.close();
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const res = await reader.read();
    if (res.done) break;
    chunks.push(res.value);
    total += res.value.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].length;
  }
  return out;
}

async function parseZipFiles(zipBytes) {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const files = [];
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBytes.length - 65557);
  for (let i = zipBytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) throw new Error("সঠিক ZIP ফাইল নয় (EOCD পাওয়া যায়নি)।");

  const cdCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const nameDecoder = new TextDecoder("utf-8");

  for (let i = 0; i < cdCount; i++) {
    if (view.getUint32(cdOffset, true) !== 0x02014b50) {
      throw new Error("ZIP Central Directory পড়া যায়নি।");
    }
    const method = view.getUint16(cdOffset + 10, true);
    const compSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const fileName = nameDecoder.decode(zipBytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!fileName || fileName.endsWith("/") || fileName.includes("__MACOSX/")) continue;
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const compData = zipBytes.subarray(dataStart, dataStart + compSize);

    let rawData;
    if (method === 0) {
      rawData = compData;
    } else if (method === 8) {
      rawData = await inflateRawBytes(compData);
    } else {
      throw new Error("অসমর্থিত ZIP কম্প্রেশন মেথড: " + method + " (" + fileName + ")");
    }
    files.push({ path: normalizePath(fileName), bytes: rawData });
  }

  // Strip single top-level wrapper folder
  if (files.length > 0) {
    const firstParts = files[0].path.split("/");
    if (firstParts.length > 1) {
      const prefix = firstParts[0] + "/";
      if (files.every((f) => f.path.startsWith(prefix))) {
        for (let i = 0; i < files.length; i++) {
          files[i].path = files[i].path.slice(prefix.length);
        }
      }
    }
  }
  return files;
}

async function unzipRepoFile(env, chatId, fullRepo, zipPath) {
  await sendTelegram(env, chatId, "📦 " + fullRepo + " থেকে ZIP ফাইল খুঁজছি...");
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  const tree = await getRecursiveTree(env, fullRepo, branch);

  let targetZip = normalizePath(zipPath);
  if (!targetZip) {
    const found = tree.find((f) => f.path.toLowerCase().endsWith(".zip"));
    if (!found) {
      throw new Error("এই রিপোতে কোনো .zip ফাইল পাওয়া যায়নি।");
    }
    targetZip = found.path;
  }

  await sendTelegram(env, chatId, "⏳ ডাউনলোড ও Unzip করছি: " + targetZip);
  const zipBytes = await readBinaryFileBytes(env, fullRepo, targetZip, branch);
  const extracted = await parseZipFiles(zipBytes);
  if (extracted.length === 0) throw new Error("ZIP ফাইলটি খালি।");
  if (extracted.length > 250) {
    throw new Error("ZIP-এ অনেক বেশি ফাইল আছে (" + extracted.length + "টি)। সর্বোচ্চ ২৫০টি ফাইল সমর্থিত।");
  }

  const decoder = new TextDecoder("utf-8");
  const changes = [];
  for (let i = 0; i < extracted.length; i++) {
    const f = extracted[i];
    if (f.bytes.length > 4000000) continue;
    if (isLikelyText(f.bytes)) {
      changes.push({ path: f.path, action: "upsert", content: decoder.decode(f.bytes) });
    } else {
      changes.push({ path: f.path, action: "upsert", encoding: "base64", content: bytesToBase64(f.bytes) });
    }
  }

  await sendTelegram(env, chatId, "⬆️ GitHub-এ " + changes.length + "টি ফাইল কমিট করছি...");
  const sha = await commitChangesAtomic(
    env,
    fullRepo,
    branch,
    branch,
    false,
    changes,
    "chore: extract " + targetZip
  );
  const preview = extracted.slice(0, 25).map((f) => "• " + f.path);
  await sendTelegram(
    env,
    chatId,
    [
      "✅ Unzip সম্পন্ন হয়েছে!",
      "রিপো: " + fullRepo + " (" + branch + ")",
      "Commit: " + sha.slice(0, 7),
      "মোট ফাইল: " + changes.length,
      "",
      preview.join("\n"),
      extracted.length > 25 ? "... এবং আরও " + (extracted.length - 25) + "টি ফাইল" : "",
      "",
      "GitHub: https://github.com/" + fullRepo + "/commit/" + sha,
    ].join("\n")
  );
}

// ====== Telegram Photo / Screenshot Handler ======
// ====== Auto-Detect Repo & Probable File from Error/Screenshot ======
async function autoDetectRepoFromIssue(env, issueText, mediaParts) {
  let repos = [];
  try {
    repos = await ghFetch(env, "/user/repos?sort=updated&per_page=20");
  } catch (_) {}
  const repoSummary = (Array.isArray(repos) ? repos : []).map(
    (r) => r.full_name + " | lang: " + (r.language || "Mixed") + (r.description ? " | " + r.description : "")
  );

  const systemPrompt = [
    "You are an expert debugging engineer.",
    "Step 1: Inspect the screenshot/error/text carefully and explain what the exact problem is in concise Bengali.",
    "Step 2: Identify the most likely file names/functions causing it.",
    "Step 3: Pick the single BEST matching GitHub repository from the provided list (if any match).",
    "Respond ONLY with valid JSON:",
    "{",
    '  "analysis": "concise Bengali diagnosis of the problem and solution",',
    '  "probableFiles": ["file1.js", "file2.py"],',
    '  "matchedRepo": "owner/repo or empty string",',
    '  "confidence": "high | medium | low",',
    '  "fixInstruction": "concise English/Bengali fix instruction for the Coding/Fix Agent"',
    "}",
  ].join("\n");

  const userPrompt = [
    "User Problem / Caption:",
    issueText || "Analyze the attached screenshot and identify the problem, probable file, and matching repository.",
    "",
    "User's GitHub Repositories:",
    repoSummary.join("\n") || "(no repositories found)",
  ].join("\n");

  return callGemini(env, systemPrompt, userPrompt, true, mediaParts);
}

async function handlePhotoMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from ? msg.from.id : 0;
  if (!isAllowedUser(env, userId)) {
    await sendTelegram(env, chatId, "এই বটটি ব্যবহারের অনুমতি আপনার নেই।");
    return;
  }

  const caption = (msg.caption || "").trim();
  const state = await getUserState(env, chatId);
  const largest = msg.photo[msg.photo.length - 1];

  await sendTelegram(env, chatId, "🖼️ স্ক্রিনশট/ফটো অ্যানালাইসিস করছি...");
  const dl = await downloadTelegramFile(env, largest.file_id);
  const mediaParts = [
    {
      inline_data: {
        mime_type: "image/jpeg",
        data: bytesToBase64(dl.bytes),
      },
    },
  ];

  // If user has active repo & write/report mode, run directly with screenshot attached as reference!
  if (state.repo && ["fix", "code", "pr"].includes(state.mode)) {
    const prompt =
      (caption ? caption + "\n\n" : "") +
      "Inspect the attached screenshot carefully to identify the exact error, UI issue, or requirement, then fix/implement it in the repository.";
    await runWriteAgent(env, chatId, state.repo, prompt, state.mode, mediaParts);
    return;
  }

  if (state.repo && ["research", "plan", "review"].includes(state.mode)) {
    const prompt =
      (caption ? caption + "\n\n" : "") +
      "Inspect the attached screenshot carefully along with the repository files and answer in Bengali.";
    await runReportAgent(env, chatId, state.repo, prompt, state.mode, mediaParts);
    return;
  }

  // Otherwise diagnose the problem, identify probable files, and AUTO-DETECT the best matching repo!
  const diag = await autoDetectRepoFromIssue(env, caption, mediaParts);
  const matchedRepo = (diag && diag.matchedRepo ? String(diag.matchedRepo).trim() : "") || state.repo || "";
  const shortName = matchedRepo ? (matchedRepo.split("/")[1] || matchedRepo) : "";
  const filesList = Array.isArray(diag && diag.probableFiles) ? diag.probableFiles : [];
  const fixInst = (diag && diag.fixInstruction) || caption || (diag && diag.analysis) || "Fix the error shown in the screenshot.";

  if (matchedRepo) {
    await setUserState(env, chatId, { repo: matchedRepo, mode: "fix", pendingIssue: fixInst });
  }

  const msgLines = [
    "🖼️ স্ক্রিনশট বিশ্লেষণ ও অটো-ডিটেক্ট",
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    (diag && diag.analysis) || "সমস্যা বিশ্লেষণ করা হয়েছে।",
    "",
    filesList.length > 0 ? "📄 সম্ভাব্য ফাইল: " + filesList.join(", ") : "",
    matchedRepo
      ? "🎯 অটো-সিলেক্টেড রিপো: " + matchedRepo + " (" + ((diag && diag.confidence) || "medium") + ")"
      : "🎯 কোনো রিপো অটো-ম্যাচ হয়নি — নিচ থেকে সিলেক্ট করুন।",
    shortName ? "\nরেডি কমান্ড:\n/fix " + shortName + " " + fixInst.slice(0, 120) : "",
  ].filter(Boolean);

  const inlineKb = matchedRepo
    ? {
        inline_keyboard: [
          [{ text: "✅ এই রিপোতে অটো ফিক্স করুন (" + shortName + ")", callback_data: "autofix:" + shortName }],
          [{ text: "📂 অন্য রিপো সিলেক্ট করুন", callback_data: "menu:repos" }],
        ],
      }
    : {
        inline_keyboard: [[{ text: "📂 রিপো সিলেক্ট করুন", callback_data: "menu:repos" }]],
      };

  await sendTelegram(env, chatId, msgLines.join("\n"), inlineKb);
}

// ====== Telegram Document Handler (ZIP / PDF / Any Code File) ======
// ====== Direct Verbatim File Replace (No AI Modification) ======
async function replaceRepoFileDirect(env, chatId, fullRepo, targetPath, contentBytesOrString) {
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  let cleanPath = normalizePath(targetPath);

  // If only basename given (e.g. "worker.js"), auto-locate exact path inside repo tree if it exists
  if (cleanPath && !cleanPath.includes("/")) {
    const tree = await getRecursiveTree(env, fullRepo, branch);
    const exactMatch = tree.find((f) => f.path === cleanPath);
    if (!exactMatch) {
      const endsMatch = tree.find((f) => f.path.endsWith("/" + cleanPath));
      if (endsMatch) cleanPath = endsMatch.path;
    }
  }

  if (!isSafeRepoPath(cleanPath)) {
    throw new Error("বৈধ ফাইল পাথ দিন (যেমন: worker.js বা src/bot.py)।");
  }

  let change;
  if (contentBytesOrString instanceof Uint8Array) {
    if (isLikelyText(contentBytesOrString)) {
      change = {
        path: cleanPath,
        action: "upsert",
        content: new TextDecoder("utf-8").decode(contentBytesOrString),
      };
    } else {
      change = {
        path: cleanPath,
        action: "upsert",
        encoding: "base64",
        content: bytesToBase64(contentBytesOrString),
      };
    }
  } else {
    change = {
      path: cleanPath,
      action: "upsert",
      content: String(contentBytesOrString),
    };
  }

  const sha = await commitChangesAtomic(
    env,
    fullRepo,
    branch,
    branch,
    false,
    [change],
    "chore: replace " + cleanPath + " via Telegram"
  );

  await setUserState(env, chatId, { repo: fullRepo, mode: "", pendingFile: "" });
  const shortName = fullRepo.split("/")[1] || fullRepo;
  await sendTelegram(
    env,
    chatId,
    [
      "✅ ফাইলটি হুবহু রিপ্লেস করা হয়েছে (AI পরিবর্তন ছাড়াই)!",
      "রিপো: " + fullRepo + " (" + branch + ")",
      "ফাইল: " + cleanPath,
      "Commit: " + sha.slice(0, 7),
      "https://github.com/" + fullRepo + "/commit/" + sha,
    ].join("\n"),
    repoInlineActions(shortName)
  );
}

async function handleDocumentMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from ? msg.from.id : 0;
  if (!isAllowedUser(env, userId)) {
    await sendTelegram(env, chatId, "এই বটটি ব্যবহারের অনুমতি আপনার নেই।");
    return;
  }

  const doc = msg.document;
  const fileName = doc.file_name || "file.txt";
  const lowerName = fileName.toLowerCase();
  const mime = (doc.mime_type || guessMimeType(fileName)).toLowerCase();
  const caption = (msg.caption || "").trim();
  const state = await getUserState(env, chatId);

  if (doc.file_size && doc.file_size > 15 * 1024 * 1024) {
    await sendTelegram(env, chatId, "❌ ফাইলটি অনেক বড় (সর্বোচ্চ ১৫MB)।");
    return;
  }

  await sendTelegram(env, chatId, "📥 ফাইল গ্রহণ করেছি: " + fileName + " — প্রসেস করছি...");
  const dl = await downloadTelegramFile(env, doc.file_id);

  // Case 0: Direct verbatim file replace when in replace mode OR caption starts with /replace
  const lowerCap = caption.toLowerCase();
  if (lowerCap.startsWith("/replace") || (state.mode === "replace" && state.repo)) {
    let targetRepo = state.repo;
    let targetPath = state.pendingFile || fileName;
    if (lowerCap.startsWith("/replace")) {
      const parts = caption.slice(8).trim().split(/\s+/).filter(Boolean);
      if (parts.length === 1) {
        if (state.repo) {
          targetPath = parts[0];
        } else {
          targetRepo = await resolveRepo(env, parts[0]);
          targetPath = fileName;
        }
      } else if (parts.length >= 2) {
        targetRepo = await resolveRepo(env, parts[0]);
        targetPath = parts[1];
      }
    }
    if (!targetRepo) {
      await sendTelegram(env, chatId, "আগে 📂 My Repos থেকে একটি রিপো সিলেক্ট করুন অথবা ক্যাপশনে `/replace repo " + fileName + "` লিখুন।");
      return;
    }
    await replaceRepoFileDirect(env, chatId, targetRepo, targetPath, dl.bytes);
    return;
  }

  // Case 1: Image sent as document
  if (mime.startsWith("image/")) {
    const mediaParts = [{ inline_data: { mime_type: mime, data: bytesToBase64(dl.bytes) } }];
    if (state.repo && ["fix", "code", "pr"].includes(state.mode)) {
      await runWriteAgent(
        env,
        chatId,
        state.repo,
        caption || "Analyze this image and fix the issue in the repository.",
        state.mode,
        mediaParts
      );
      return;
    }
    const analysis = await callGemini(
      env,
      "You are an expert debugging engineer. Reply clearly in Bengali explaining what is shown, any errors, and exact fixes.",
      caption || "এই ছবিটি বিশ্লেষণ করে সমাধান বলো।",
      false,
      mediaParts
    );
    await sendTelegram(env, chatId, "🖼️ ইমেজ বিশ্লেষণ\n━━━━━━━━━━━━━━━━━━━━━━━━\n" + analysis);
    return;
  }

  // Case 2: PDF file
  if (lowerName.endsWith(".pdf") || mime === "application/pdf") {
    const mediaParts = [{ inline_data: { mime_type: "application/pdf", data: bytesToBase64(dl.bytes) } }];
    if (state.repo && ["fix", "code", "pr"].includes(state.mode)) {
      await runWriteAgent(
        env,
        chatId,
        state.repo,
        caption || "Follow the attached PDF specification/instructions and implement/fix the repository code.",
        state.mode,
        mediaParts
      );
      return;
    }
    await runStandaloneCodeAgent(
      env,
      chatId,
      caption || "Read this PDF completely and generate the required complete code files (with proper extensions) or fix any issues described in it.",
      "",
      mediaParts,
      "📕 PDF → Code Agent"
    );
    return;
  }

  // Case 3: ZIP archive
  if (lowerName.endsWith(".zip") || mime === "application/zip") {
    const extracted = await parseZipFiles(dl.bytes);
    if (extracted.length === 0) throw new Error("ZIP ফাইলটি খালি।");

    const decoder = new TextDecoder("utf-8");
    const textEntries = [];
    const fileListLines = [];
    let totalChars = 0;

    for (let i = 0; i < extracted.length; i++) {
      const f = extracted[i];
      fileListLines.push("• " + f.path + " (" + f.bytes.length + "b)");
      if (isLikelyText(f.bytes) && f.bytes.length <= 45000 && totalChars < 120000) {
        const content = decoder.decode(f.bytes);
        textEntries.push("=== FILE: " + f.path + " ===\n" + content);
        totalChars += content.length;
      }
    }

    const wantsUploadOnly =
      caption && (caption.toLowerCase().includes("upload only") || caption.toLowerCase().includes("unzip only"));

    if (wantsUploadOnly && state.repo) {
      const info = await getRepoInfo(env, state.repo);
      const changes = extracted.slice(0, 250).map((f) =>
        isLikelyText(f.bytes)
          ? { path: f.path, action: "upsert", content: decoder.decode(f.bytes) }
          : { path: f.path, action: "upsert", encoding: "base64", content: bytesToBase64(f.bytes) }
      );
      const sha = await commitChangesAtomic(
        env,
        state.repo,
        info.default_branch,
        info.default_branch,
        false,
        changes,
        "chore: upload and extract " + fileName
      );
      await sendTelegram(
        env,
        chatId,
        "✅ ZIP থেকে " +
          changes.length +
          "টি ফাইল " +
          state.repo +
          "-এ আপলোড হয়েছে!\nCommit: " +
          sha.slice(0, 7) +
          "\nhttps://github.com/" +
          state.repo +
          "/commit/" +
          sha
      );
      return;
    }

    // Default for uploaded ZIP: AI inspects, fixes bugs, sends back fixed files (and commits to active repo if in fix/code mode)
    const files = await runStandaloneCodeAgent(
      env,
      chatId,
      caption ||
        "Inspect all files in this uploaded ZIP project, identify all bugs/errors/misconfigurations, and return the complete fixed files with exact relative paths and extensions.",
      "ZIP Contents:\n" + fileListLines.join("\n") + "\n\n" + textEntries.join("\n\n"),
      null,
      "📦 ZIP Repair Agent"
    );

    if (state.repo && files.length > 0 && ["fix", "code", "pr"].includes(state.mode)) {
      const info = await getRepoInfo(env, state.repo);
      const branch = info.default_branch;
      const changes = files.map((f) => ({
        path: normalizePath(f.path),
        action: "upsert",
        content: String(f.content),
      }));
      const targetBranch = state.mode === "pr" ? "agent/zip-" + Date.now() : branch;
      const sha = await commitChangesAtomic(
        env,
        state.repo,
        branch,
        targetBranch,
        state.mode === "pr",
        changes,
        "fix: repair files from " + fileName
      );
      if (state.mode === "pr") {
        const prUrl = await openPullRequest(
          env,
          state.repo,
          targetBranch,
          branch,
          "fix: repair files from " + fileName,
          "Automated repair from uploaded ZIP: " + fileName
        );
        await sendTelegram(env, chatId, "🔀 রিপোতে PR খোলা হয়েছে: " + prUrl);
      } else {
        await sendTelegram(
          env,
          chatId,
          "✅ " + state.repo + "-এও ফিক্সড ফাইল কমিট হয়েছে!\nhttps://github.com/" + state.repo + "/commit/" + sha
        );
      }
    }
    return;
  }

  // Case 4: Any single code/text/config file
  if (isLikelyText(dl.bytes)) {
    const content = new TextDecoder("utf-8").decode(dl.bytes);
    const files = await runStandaloneCodeAgent(
      env,
      chatId,
      caption ||
        "Analyze this file (" +
          fileName +
          "), find any bugs/errors/improvements, and return the complete fixed file keeping its proper filename and extension.",
      "=== FILE: " + fileName + " ===\n" + content.slice(0, 80000),
      null,
      "📄 File Fix Agent (" + fileName + ")"
    );

    if (state.repo && files.length > 0 && ["fix", "code", "pr"].includes(state.mode)) {
      const info = await getRepoInfo(env, state.repo);
      const changes = files.map((f) => ({
        path: normalizePath(f.path),
        action: "upsert",
        content: String(f.content),
      }));
      const sha = await commitChangesAtomic(
        env,
        state.repo,
        info.default_branch,
        info.default_branch,
        false,
        changes,
        "fix: update " + fileName + " via Telegram"
      );
      await sendTelegram(
        env,
        chatId,
        "✅ " + state.repo + "-এ কমিট করা হয়েছে!\nhttps://github.com/" + state.repo + "/commit/" + sha
      );
    }
    return;
  }

  await sendTelegram(env, chatId, "⚠️ এই বাইনারি ফাইল টাইপটি পড়া যায়নি। টেক্সট, কোড, PDF, ইমেজ বা ZIP ফাইল পাঠান।");
}

// ====== Callback Button Handler (Only Dynamic Repo Actions) ======
// ====== Safe File Delete Helpers (Uses Contents API DELETE — avoids git/trees 404!) ======
async function deleteFileViaContentsApi(env, fullRepo, branch, filePath, fileSha, message) {
  const encoded = normalizePath(filePath).split("/").map(encodeURIComponent).join("/");
  let sha = fileSha;
  if (!sha) {
    const info = await ghFetch(
      env,
      "/repos/" + fullRepo + "/contents/" + encoded + "?ref=" + encodeURIComponent(branch)
    );
    sha = info.sha;
  }
  const res = await fetch(GH + "/repos/" + fullRepo + "/contents/" + encoded, {
    method: "DELETE",
    headers: ghHeaders(env),
    body: JSON.stringify({
      message: message || "chore: delete " + filePath + " via Telegram",
      sha: sha,
      branch: branch,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error("GitHub " + res.status + ": " + text.slice(0, 200));
  return text ? JSON.parse(text) : {};
}

async function deleteSingleRepoFile(env, chatId, fullRepo, filePath) {
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  let cleanPath = normalizePath(filePath);
  if (cleanPath && !cleanPath.includes("/")) {
    const tree = await getRecursiveTree(env, fullRepo, branch);
    const exact = tree.find((f) => f.path === cleanPath);
    if (!exact) {
      const ends = tree.find((f) => f.path.endsWith("/" + cleanPath));
      if (ends) cleanPath = ends.path;
    }
  }
  if (!isSafeRepoPath(cleanPath)) throw new Error("বৈধ ফাইল পাথ দিন।");

  await deleteFileViaContentsApi(
    env,
    fullRepo,
    branch,
    cleanPath,
    null,
    "chore: delete " + cleanPath + " via Telegram"
  );
  await setUserState(env, chatId, { pendingFile: "" });
  const shortName = fullRepo.split("/")[1] || fullRepo;
  await sendTelegram(
    env,
    chatId,
    "✅ ফাইল ডিলিট হয়েছে: `" + cleanPath + "`\nরিপো: " + fullRepo + " (" + branch + ")",
    repoInlineActions(shortName)
  );
}

async function deleteAllRepoFiles(env, chatId, fullRepo) {
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  const data = await ghFetch(
    env,
    "/repos/" + fullRepo + "/git/trees/" + encodeURIComponent(branch) + "?recursive=1"
  );
  const blobs = (data.tree || []).filter((item) => item.type === "blob");
  if (blobs.length === 0) {
    await sendTelegram(env, chatId, "ℹ️ " + fullRepo + " রিপোজিটরি ইতিমধ্যেই খালি।");
    return;
  }

  await sendTelegram(env, chatId, "🗑️ " + fullRepo + " থেকে " + blobs.length + "টি ফাইল ডিলিট করছি...");

  let deleted = 0;
  const skipped = [];

  // Delete via Contents API so we never hit git/trees 404 when clearing a repo or having workflow files
  for (let i = 0; i < blobs.length; i++) {
    const f = blobs[i];
    try {
      await deleteFileViaContentsApi(
        env,
        fullRepo,
        branch,
        f.path,
        f.sha,
        "chore: delete " + f.path + " (clear repo)"
      );
      deleted++;
    } catch (err) {
      skipped.push(f.path);
    }
  }

  const shortName = fullRepo.split("/")[1] || fullRepo;
  const lines = [
    deleted > 0 ? "✅ " + fullRepo + "-এর ফাইল ডিলিট সম্পন্ন!" : "❌ কোনো ফাইল ডিলিট করা যায়নি।",
    "ডিলিট হয়েছে: " + deleted + "টি / মোট: " + blobs.length + "টি",
  ];
  if (skipped.length > 0) {
    lines.push("");
    lines.push("⚠️ ডিলিট করা যায়নি (" + skipped.length + "টি):");
    lines.push(skipped.slice(0, 10).map((x) => "• " + x).join("\n"));
    if (skipped.some((x) => x.startsWith(".github/workflows/"))) {
      lines.push("(workflow ফাইল ডিলিট করতে GitHub টোকেনে `workflow` পারমিশন লাগবে)");
    }
  }
  await sendTelegram(env, chatId, lines.join("\n"), repoInlineActions(shortName));
}

async function handleCallback(cb, env) {
  const chatId = cb.message.chat.id;
  const userId = cb.from ? cb.from.id : 0;
  const data = cb.data || "";

  if (!isAllowedUser(env, userId)) {
    await answerCallback(env, cb.id, "অনুমতি নেই।");
    return;
  }
  await answerCallback(env, cb.id, "⏳ প্রসেস হচ্ছে...");

  try {
    if (data === "prompt:clear") {
      await setUserState(env, chatId, { mode: "", draftPrompt: "", draftAgent: "" });
      await sendTelegram(env, chatId, "🧹 প্রম্পট ড্রাফট মুছে ফেলা হয়েছে।", mainReplyKeyboard());
      return;
    }

    if (data === "prompt:more") {
      await setUserState(env, chatId, { mode: "prompt_draft" });
      await sendTelegram(env, chatId, "✍️ প্রম্পটের বাকি অংশ পাঠাতে থাকুন। শেষ হলে আবার **✅ শেষ! এজেন্ট বাছুন** চাপুন।");
      return;
    }

    if (data === "prompt:pickagent") {
      const cur = await getUserState(env, chatId);
      if (!cur.draftPrompt || !cur.draftPrompt.trim()) {
        await sendTelegram(env, chatId, "⚠️ কোনো প্রম্পট এখনো লেখা হয়নি। প্রথমে প্রম্পট লিখে পাঠান।");
        return;
      }
      await sendTelegram(
        env,
        chatId,
        [
          "🤖 প্রম্পট সংরক্ষিত হয়েছে (" + cur.draftPrompt.length + " অক্ষর)।",
          "এখন কোন AI এজেন্ট দিয়ে কাজ করাতে চান সিলেক্ট করুন:",
        ].join("\n"),
        {
          inline_keyboard: [
            [
              { text: "🛠️ Problem Fix", callback_data: "pagent:fix" },
              { text: "💻 Coding Agent", callback_data: "pagent:code" },
            ],
            [
              { text: "🔍 Research", callback_data: "pagent:research" },
              { text: "🗺️ Planning", callback_data: "pagent:plan" },
            ],
            [
              { text: "📝 Code Review", callback_data: "pagent:review" },
              { text: "🔀 Pull Request", callback_data: "pagent:pr" },
            ],
            [{ text: "🧪 Live Test", callback_data: "pagent:test" }],
            [
              { text: "⬅️ আরও লিখুন", callback_data: "prompt:more" },
              { text: "🧹 বাতিল", callback_data: "prompt:clear" },
            ],
          ],
        }
      );
      return;
    }

    if (data.startsWith("pagent:")) {
      const chosenAgent = data.slice(7);
      const cur = await getUserState(env, chatId);
      if (!cur.draftPrompt || !cur.draftPrompt.trim()) {
        await sendTelegram(env, chatId, "⚠️ কোনো প্রম্পট পাওয়া যায়নি। ✍️ Write Prompt চেপে আবার লিখুন।");
        return;
      }
      await setUserState(env, chatId, { draftAgent: chosenAgent });

      const repos = await ghFetch(env, "/user/repos?sort=updated&per_page=14");
      const rows = [];
      if (cur.repo) {
        const activeShort = cur.repo.split("/")[1] || cur.repo;
        rows.push([{ text: "📌 " + activeShort + " (অ্যাক্টিভ রিপো)", callback_data: "prepo:" + activeShort }]);
      }
      const list = Array.isArray(repos) ? repos : [];
      for (let i = 0; i < list.length; i += 2) {
        const pair = [
          {
            text: (list[i].private ? "🔒 " : "🌐 ") + list[i].name,
            callback_data: "prepo:" + list[i].name,
          },
        ];
        if (list[i + 1]) {
          pair.push({
            text: (list[i + 1].private ? "🔒 " : "🌐 ") + list[i + 1].name,
            callback_data: "prepo:" + list[i + 1].name,
          });
        }
        rows.push(pair);
      }
      rows.push([{ text: "🧹 বাতিল", callback_data: "prompt:clear" }]);

      const agentLabels = {
        fix: "🛠️ Problem Fix",
        code: "💻 Coding Agent",
        research: "🔍 Research",
        plan: "🗺️ Planning",
        review: "📝 Code Review",
        pr: "🔀 Pull Request",
        test: "🧪 Live Test",
      };
      await sendTelegram(
        env,
        chatId,
        "এজেন্ট: " + (agentLabels[chosenAgent] || chosenAgent) + "\nএখন কোন রিপোজিটরিতে কাজ করবে সিলেক্ট করুন:",
        { inline_keyboard: rows }
      );
      return;
    }

    if (data.startsWith("prepo:")) {
      const shortName = data.slice(6);
      const cur = await getUserState(env, chatId);
      const combinedPrompt = (cur.draftPrompt || "").trim();
      const chosenAgent = cur.draftAgent || "code";
      if (!combinedPrompt) {
        await sendTelegram(env, chatId, "⚠️ প্রম্পট ড্রাফট খালি অথবা ইতিমধ্যেই রান হয়েছে।");
        return;
      }
      const fullRepo = await resolveRepo(env, shortName);
      // Clear draft immediately to prevent double execution!
      await setUserState(env, chatId, { repo: fullRepo, mode: chosenAgent, draftPrompt: "", draftAgent: "" });

      if (["fix", "code", "pr"].includes(chosenAgent)) {
        await runWriteAgent(env, chatId, fullRepo, combinedPrompt, chosenAgent);
      } else if (["research", "plan", "review"].includes(chosenAgent)) {
        await runReportAgent(env, chatId, fullRepo, combinedPrompt, chosenAgent);
      } else if (chosenAgent === "test") {
        await runLiveTestAgent(env, chatId, fullRepo, combinedPrompt);
      }
      return;
    }

    if (data === "del:cancel") {
      await sendTelegram(env, chatId, "❌ ডিলিট বাতিল করা হয়েছে। কোনো ফাইল পরিবর্তন করা হয়নি।");
      return;
    }

    if (data.startsWith("act:delmenu:")) {
      const shortName = data.slice(12);
      const fullRepo = await resolveRepo(env, shortName);
      const info = await getRepoInfo(env, fullRepo);
      const tree = await getRecursiveTree(env, fullRepo, info.default_branch);
      await sendTelegram(
        env,
        chatId,
        [
          "🗑️ ফাইল ডিলিট মেনু — " + fullRepo,
          "মোট ফাইল: " + tree.length + "টি",
          "",
          "• নির্দিষ্ট একটি ফাইল ডিলিট করতে লিখুন:",
          "/delete " + shortName + " file.ext",
          "• অথবা সব ফাইল একসাথে ডিলিট করতে নিচের বাটন চাপুন:",
        ].join("\n"),
        {
          inline_keyboard: [
            [{ text: "⚠️ সব ফাইল ডিলিট করুন (" + tree.length + "টি)", callback_data: "del:allask:" + shortName }],
            [{ text: "❌ বাতিল", callback_data: "del:cancel" }],
          ],
        }
      );
      return;
    }

    if (data.startsWith("del:allask:")) {
      const shortName = data.slice(11);
      const fullRepo = await resolveRepo(env, shortName);
      await sendTelegram(
        env,
        chatId,
        "⚠️ সতর্কবার্তা! আপনি কি নিশ্চিতভাবে **" + fullRepo + "** রিপোর **সকল ফাইল** ডিলিট করতে চান?\n(কমিট হিস্ট্রি থেকে পরে ফেরত আনা যাবে, কিন্তু বর্তমান ব্রাঞ্চ সম্পূর্ণ খালি হয়ে যাবে।)",
        {
          inline_keyboard: [
            [{ text: "🗑️ হ্যাঁ, সব ফাইল ডিলিট করুন", callback_data: "del:allok:" + shortName }],
            [{ text: "❌ না, বাতিল করুন", callback_data: "del:cancel" }],
          ],
        }
      );
      return;
    }

    if (data.startsWith("del:allok:")) {
      const shortName = data.slice(10);
      const fullRepo = await resolveRepo(env, shortName);
      await deleteAllRepoFiles(env, chatId, fullRepo);
      return;
    }

    if (data.startsWith("del:oneok:")) {
      const shortName = data.slice(10);
      const fullRepo = await resolveRepo(env, shortName);
      const cur = await getUserState(env, chatId);
      if (!cur.pendingFile) {
        await sendTelegram(env, chatId, "⚠️ কোনো ফাইল নির্বাচিত নেই। আবার `/delete " + shortName + " file.ext` লিখুন।");
        return;
      }
      await deleteSingleRepoFile(env, chatId, fullRepo, cur.pendingFile);
      return;
    }

    if (data === "menu:repos") {
      await showReposList(env, chatId);
      return;
    }

    if (data.startsWith("autofix:")) {
      const shortName = data.slice(8);
      const fullRepo = await resolveRepo(env, shortName);
      const curState = await getUserState(env, chatId);
      const task = curState.pendingIssue || "Analyze the repository and fix the most recent reported issue.";
      await setUserState(env, chatId, { repo: fullRepo, mode: "fix", pendingIssue: "" });
      await runWriteAgent(env, chatId, fullRepo, task, "fix");
      return;
    }

    if (data.startsWith("repo:")) {
      const shortName = data.slice(5);
      const fullRepo = await resolveRepo(env, shortName);
      await setUserState(env, chatId, { repo: fullRepo });
      const info = await getRepoInfo(env, fullRepo);
      await sendTelegram(
        env,
        chatId,
        [
          "✅ অ্যাক্টিভ রিপো সেট হয়েছে: " + fullRepo,
          "ব্রাঞ্চ: " + info.default_branch,
          "ভাষা: " + (info.language || "Mixed"),
          info.description ? "বিবরণ: " + info.description : "",
          "",
          "নিচের স্থায়ী কিবোর্ড থেকে সরাসরি বাটন চাপুন অথবা নিচের কমান্ড ব্যবহার করুন:",
          "/fix " + shortName + " আপনার সমস্যার বিবরণ",
          "/code " + shortName + " নতুন ফিচারের বিবরণ",
          "/review " + shortName + " চেক করার বিষয়",
          "/pr " + shortName + " পরিবর্তনের বিবরণ",
          "/replace " + shortName + " file.ext (সরাসরি ফাইল রিপ্লেস)",
        ]
          .filter(Boolean)
          .join("\n"),
        repoInlineActions(shortName)
      );
      return;
    }

    if (data.startsWith("act:test:")) {
      const shortName = data.slice(9);
      const fullRepo = await resolveRepo(env, shortName);
      await setUserState(env, chatId, { repo: fullRepo, mode: "test" });
      await runLiveTestAgent(env, chatId, fullRepo, "");
      return;
    }

    if (data.startsWith("ci:setup:")) {
      const shortName = data.slice(9);
      const fullRepo = await resolveRepo(env, shortName);
      await setupGitHubActionsCI(env, chatId, fullRepo);
      return;
    }

    if (data.startsWith("act:tree:")) {
      const shortName = data.slice(9);
      const fullRepo = await resolveRepo(env, shortName);
      const info = await getRepoInfo(env, fullRepo);
      const tree = await getRecursiveTree(env, fullRepo, info.default_branch);
      const lines = tree.slice(0, 100).map((f) => "• " + f.path);
      await sendTelegram(
        env,
        chatId,
        "🌲 " + fullRepo + " (" + tree.length + " ফাইল):\n" + (lines.join("\n") || "(খালি)"),
        repoInlineActions(shortName)
      );
      return;
    }

    if (data.startsWith("act:log:")) {
      const shortName = data.slice(8);
      const fullRepo = await resolveRepo(env, shortName);
      const commits = await ghFetch(env, "/repos/" + fullRepo + "/commits?per_page=8");
      const lines = commits.map(
        (c) => "• " + c.sha.slice(0, 7) + " — " + (c.commit.message || "").split("\n")[0]
      );
      await sendTelegram(
        env,
        chatId,
        "📜 সাম্প্রতিক কমিট (" + fullRepo + "):\n" + (lines.join("\n") || "(নেই)"),
        repoInlineActions(shortName)
      );
      return;
    }

    if (data.startsWith("act:unzip:")) {
      const shortName = data.slice(10);
      const fullRepo = await resolveRepo(env, shortName);
      await unzipRepoFile(env, chatId, fullRepo, "");
      return;
    }
  } catch (err) {
    await sendTelegram(env, chatId, "❌ Error: " + (err instanceof Error ? err.message : String(err)));
  }
}

// ====== Show Repos Helper ======
async function showReposList(env, chatId) {
  const repos = await ghFetch(env, "/user/repos?sort=updated&per_page=14");
  if (!Array.isArray(repos) || repos.length === 0) {
    await sendTelegram(env, chatId, "কোনো রিপোজিটরি পাওয়া যায়নি।");
    return;
  }
  const rows = [];
  for (let i = 0; i < repos.length; i += 2) {
    const pair = [
      {
        text: (repos[i].private ? "🔒 " : "🌐 ") + repos[i].name,
        callback_data: "repo:" + repos[i].name,
      },
    ];
    if (repos[i + 1]) {
      pair.push({
        text: (repos[i + 1].private ? "🔒 " : "🌐 ") + repos[i + 1].name,
        callback_data: "repo:" + repos[i + 1].name,
      });
    }
    rows.push(pair);
  }
  await sendTelegram(
    env,
    chatId,
    "📂 আপনার রিপোজিটরি সিলেক্ট করুন (সিলেক্ট করলে সেটি অ্যাক্টিভ রিপো হয়ে যাবে):",
    { inline_keyboard: rows }
  );
}

// ====== Text Message & Reply Keyboard Handler ======
async function handleMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from ? msg.from.id : 0;
  const text = (msg.text || "").trim();

  if (!isAllowedUser(env, userId)) {
    await sendTelegram(env, chatId, "এই বটটি ব্যবহারের অনুমতি আপনার নেই।");
    return;
  }

  try {
    const state = await getUserState(env, chatId);

    // Commands
    if (text === "/start" || text === "/menu" || text === "/help") {
      await sendTelegram(env, chatId, statusText(state), mainReplyKeyboard());
      return;
    }

    if (text === "/clear") {
      const cleared = await setUserState(env, chatId, { repo: "", mode: "" });
      await sendTelegram(env, chatId, "🧹 অ্যাক্টিভ রিপো ও মোড রিসেট করা হয়েছে।\n\n" + statusText(cleared));
      return;
    }

    if (text === "/prompt" || text === BTN.PROMPT) {
      await setUserState(env, chatId, { mode: "prompt_draft", draftPrompt: "", draftAgent: "" });
      await sendTelegram(
        env,
        chatId,
        [
          "✍️ Write Prompt মোড চালু হয়েছে!",
          "━━━━━━━━━━━━━━━━━━━━━━━━",
          "এখন আপনার সম্পূর্ণ প্রম্পট লিখুন বা পেস্ট করুন (যত বড়ই হোক, Telegram ভেঙে পাঠালেও সব অংশ একসাথে জমা হবে)।",
          "",
          "লেখা শেষ হলে **✅ শেষ! এজেন্ট বাছুন** বাটনে চাপবেন — তারপর এজেন্ট ও রিপোজিটরি সিলেক্ট করলেই একবারে কাজ শুরু হবে।",
        ].join("\n"),
        {
          inline_keyboard: [
            [{ text: "🧹 বাতিল", callback_data: "prompt:clear" }],
          ],
        }
      );
      return;
    }

    if (text === "/repos" || text === BTN.REPOS) {
      await showReposList(env, chatId);
      return;
    }

    if (text === BTN.ACTIVE) {
      await sendTelegram(env, chatId, statusText(state), mainReplyKeyboard());
      return;
    }

    if (text === BTN.UPLOAD) {
      await sendTelegram(
        env,
        chatId,
        [
          "📦 ফাইল / ZIP / PDF / স্ক্রিনশট আপলোড করুন",
          "• যেকোনো ভাষার কোড ফাইল (.js, .py, .php, .html, .java, .ts, .go ইত্যাদি)",
          "• প্রজেক্টের .zip ফাইল (ফিক্স করে নতুন ফাইল ফেরত দেবে বা রিপোতে পুশ করবে)",
          "• স্পেসিফিকেশন PDF ফাইল (পড়ে কোড তৈরি করবে)",
          "• এররের স্ক্রিনশট (ভিশন AI দিয়ে পড়ে সমাধান করবে)",
          "",
          state.repo ? "অ্যাক্টিভ রিপো: " + state.repo : "টিপস: রিপো সিলেক্ট না করলেও সরাসরি ফিক্সড ফাইল ডাউনলোড পাবেন।",
        ].join("\n")
      );
      return;
    }

    // Mode switch buttons from persistent Reply Keyboard
    const modeButtons = [
      { btn: BTN.FIX, mode: "fix", prompt: "🛠️ Problem Fix মোড চালু হয়েছে।\nসমস্যার বিবরণ, এরর লগ, স্ক্রিনশট, কোড ফাইল বা ZIP পাঠান:" },
      { btn: BTN.CODE, mode: "code", prompt: "💻 Coding Agent মোড চালু হয়েছে।\nযেকোনো ভাষায় কী কোড/ফিচার লিখতে হবে তা লিখুন (অথবা PDF/ফাইল পাঠান):" },
      { btn: BTN.RESEARCH, mode: "research", prompt: "🔍 Research মোড চালু হয়েছে।\nরিপোজিটরি সম্পর্কে কী জানতে চান লিখুন:" },
      { btn: BTN.PLAN, mode: "plan", prompt: "🗺️ Planning মোড চালু হয়েছে।\nকী ফিচার বা আর্কিটেকচারের প্ল্যান চান লিখুন:" },
      { btn: BTN.REVIEW, mode: "review", prompt: "🧪 Code Review মোড চালু হয়েছে।\nকোন অংশ বা পুরো রিপো রিভিউ করতে চান লিখুন:" },
      { btn: BTN.PR, mode: "pr", prompt: "🔀 Pull Request মোড চালু হয়েছে।\nকোন পরিবর্তন নতুন ব্রাঞ্চে PR করতে চান লিখুন:" },
      { btn: BTN.TEST, mode: "test", prompt: "🧪 Live Test মোড চালু হয়েছে।\n• অ্যাক্টিভ রিপো টেস্ট করতে যেকোনো কিছু লিখুন (যেমন: run)\n• লাইভ ওয়েবসাইট/বট URL টেস্ট করতে সরাসরি লিংক পাঠান (https://...)" },
      { btn: BTN.REPLACE, mode: "replace", prompt: "🔁 Replace File মোড চালু হয়েছে (AI পরিবর্তন ছাড়াই হুবহু রিপ্লেস হবে)।\n• সরাসরি ফাইল আপলোড করুন (যেমন: worker.js বা bot.py)\n• অথবা কোড পেস্ট করতে লিখুন:\n/replace <filePath>\n<আপনার সম্পূর্ণ কোড>" },
      { btn: BTN.NEW_REPO, mode: "new_repo", prompt: "➕ নতুন রিপো তৈরি করতে নাম লিখুন (যেমন: my-app অথবা my-app private):" },
    ];

    for (let i = 0; i < modeButtons.length; i++) {
      if (text === modeButtons[i].btn) {
        const next = await setUserState(env, chatId, { mode: modeButtons[i].mode });
        const repoNote =
          modeButtons[i].mode !== "new_repo"
            ? next.repo
              ? "\n📌 রিপো: " + next.repo
              : "\n(কোনো রিপো সিলেক্ট নেই — স্ট্যান্ডঅ্যালোন মোডে ফাইল ফেরত পাবেন, অথবা 📂 My Repos চাপুন)"
            : "";
        await sendTelegram(env, chatId, modeButtons[i].prompt + repoNote);
        return;
      }
    }

    // Explicit slash commands
    if (text.startsWith("/repo ")) {
      const fullRepo = await resolveRepo(env, text.slice(6).trim());
      await setUserState(env, chatId, { repo: fullRepo });
      await sendTelegram(env, chatId, "✅ অ্যাক্টিভ রিপো সেট হয়েছে: " + fullRepo);
      return;
    }

    if (text.startsWith("/new ")) {
      const parts = text.slice(5).trim().split(/\s+/);
      const name = parts[0];
      const isPrivate = parts[1] === "private";
      const created = await ghFetch(env, "/user/repos", {
        method: "POST",
        body: JSON.stringify({ name: name, auto_init: true, private: isPrivate }),
      });
      await setUserState(env, chatId, { repo: created.full_name, mode: "code" });
      await sendTelegram(
        env,
        chatId,
        "✅ নতুন রিপো তৈরি ও অ্যাক্টিভ করা হয়েছে (" + (isPrivate ? "private" : "public") + "):\n" + created.html_url,
        repoInlineActions(created.name)
      );
      return;
    }

    if (text.startsWith("/unzip ")) {
      const rest = text.slice(7).trim();
      const sp = rest.indexOf(" ");
      const repoArg = sp === -1 ? rest : rest.slice(0, sp);
      const zipPath = sp === -1 ? "" : rest.slice(sp + 1).trim();
      const fullRepo = await resolveRepo(env, repoArg);
      await unzipRepoFile(env, chatId, fullRepo, zipPath);
      return;
    }

    if (text === "/replace" || text.startsWith("/replace ") || text.startsWith("/replace\n")) {
      const nl = text.indexOf("\n");
      const header = (nl === -1 ? text : text.slice(0, nl)).slice(8).trim();
      const bodyCode = nl === -1 ? "" : text.slice(nl + 1);
      const parts = header ? header.split(/\s+/) : [];

      if (parts.length === 0) {
        await setUserState(env, chatId, { mode: "replace", pendingFile: "" });
        await sendTelegram(
          env,
          chatId,
          [
            "🔁 Replace File মোড চালু হয়েছে।",
            "ব্যবহারবিধি:",
            "১) সরাসরি ফাইল আপলোড করুন (অ্যাক্টিভ রিপোতে হুবহু রিপ্লেস হবে)",
            "২) অথবা এভাবে কোড পেস্ট করে পাঠান:",
            "/replace my-repo worker.js",
            "<আপনার সম্পূর্ণ কোড>",
            state.repo ? "\n📌 অ্যাক্টিভ রিপো: " + state.repo : "",
          ].filter(Boolean).join("\n")
        );
        return;
      }

      let targetRepo = state.repo;
      let targetPath = "";
      if (parts.length === 1) {
        if (!state.repo) {
          await sendTelegram(env, chatId, "আগে রিপো সিলেক্ট করুন অথবা লিখুন:\n/replace my-repo worker.js");
          return;
        }
        targetPath = parts[0];
      } else {
        targetRepo = await resolveRepo(env, parts[0]);
        targetPath = parts[1];
      }

      if (bodyCode.trim().length > 0) {
        await replaceRepoFileDirect(env, chatId, targetRepo, targetPath, bodyCode);
        return;
      }

      await setUserState(env, chatId, { repo: targetRepo, mode: "replace", pendingFile: normalizePath(targetPath) });
      await sendTelegram(
        env,
        chatId,
        "🔁 প্রস্তুত! এখন **" + targetRepo + "** রিপোর `" + normalizePath(targetPath) + "` ফাইলটি রিপ্লেস করতে:\n• ফাইলটি আপলোড করুন, অথবা\n• সরাসরি নতুন কোডটি পেস্ট করে পাঠান।"
      );
      return;
    }

    if (text === "/delete" || text.startsWith("/delete ")) {
      const parts = text.slice(7).trim().split(/\s+/).filter(Boolean);
      if (parts.length === 0) {
        if (state.repo) {
          const shortName = state.repo.split("/")[1] || state.repo;
          await sendTelegram(
            env,
            chatId,
            "🗑️ " + state.repo + "-এ ডিলিট করতে:\n• একটি ফাইল: `/delete file.ext`\n• সব ফাইল: নিচের বাটন চাপুন",
            {
              inline_keyboard: [
                [{ text: "⚠️ সব ফাইল ডিলিট করুন", callback_data: "del:allask:" + shortName }],
                [{ text: "❌ বাতিল", callback_data: "del:cancel" }],
              ],
            }
          );
          return;
        }
        await sendTelegram(env, chatId, "উদাহরণ:\n/delete my-repo file.ext\n/delete my-repo all");
        return;
      }

      let targetRepo = state.repo;
      let targetFile = "";
      if (parts.length === 1) {
        if (!state.repo) {
          targetRepo = await resolveRepo(env, parts[0]);
          const shortName = targetRepo.split("/")[1] || targetRepo;
          await sendTelegram(
            env,
            chatId,
            "🗑️ " + targetRepo + "-এ সব ফাইল ডিলিট করবেন?",
            {
              inline_keyboard: [
                [{ text: "⚠️ হ্যাঁ, সব ফাইল ডিলিট করুন", callback_data: "del:allask:" + shortName }],
                [{ text: "❌ বাতিল", callback_data: "del:cancel" }],
              ],
            }
          );
          return;
        }
        targetFile = parts[0];
      } else {
        targetRepo = await resolveRepo(env, parts[0]);
        targetFile = parts[1];
      }

      const shortName = targetRepo.split("/")[1] || targetRepo;
      if (targetFile.toLowerCase() === "all") {
        await sendTelegram(
          env,
          chatId,
          "⚠️ আপনি কি নিশ্চিতভাবে **" + targetRepo + "**-এর **সকল ফাইল** ডিলিট করতে চান?",
          {
            inline_keyboard: [
              [{ text: "🗑️ হ্যাঁ, সব ফাইল ডিলিট করুন", callback_data: "del:allok:" + shortName }],
              [{ text: "❌ না, বাতিল করুন", callback_data: "del:cancel" }],
            ],
          }
        );
        return;
      }

      await setUserState(env, chatId, { repo: targetRepo, pendingFile: normalizePath(targetFile) });
      await sendTelegram(
        env,
        chatId,
        "⚠️ আপনি কি নিশ্চিতভাবে **" + targetRepo + "** থেকে `" + normalizePath(targetFile) + "` ফাইলটি ডিলিট করতে চান?",
        {
          inline_keyboard: [
            [{ text: "✅ হ্যাঁ, ডিলিট করুন", callback_data: "del:oneok:" + shortName }],
            [{ text: "❌ না, বাতিল করুন", callback_data: "del:cancel" }],
          ],
        }
      );
      return;
    }

    if (text === "/test" || text.startsWith("/test ")) {
      const arg = text === "/test" ? "" : text.slice(6).trim();
      if (/^https?:\/\//i.test(arg)) {
        await runLiveUrlTest(env, chatId, arg);
        return;
      }
      if (arg) {
        const sp = arg.indexOf(" ");
        const repoArg = sp === -1 ? arg : arg.slice(0, sp);
        const focus = sp === -1 ? "" : arg.slice(sp + 1).trim();
        const fullRepo = await resolveRepo(env, repoArg);
        await setUserState(env, chatId, { repo: fullRepo, mode: "test" });
        await runLiveTestAgent(env, chatId, fullRepo, focus);
        return;
      }
      if (state.repo) {
        await runLiveTestAgent(env, chatId, state.repo, "");
        return;
      }
      await sendTelegram(env, chatId, "উদাহরণ:\n/test my-repo\n/test https://your-live-url.com");
      return;
    }

    const reportCmds = [
      { prefix: "/research ", type: "research" },
      { prefix: "/plan ", type: "plan" },
      { prefix: "/review ", type: "review" },
    ];
    for (let i = 0; i < reportCmds.length; i++) {
      if (text.startsWith(reportCmds[i].prefix)) {
        const rest = text.slice(reportCmds[i].prefix.length).trim();
        const sp = rest.indexOf(" ");
        const repoArg = sp === -1 ? rest : rest.slice(0, sp);
        const task = sp === -1 ? "General analysis and recommendations" : rest.slice(sp + 1).trim();
        const fullRepo = await resolveRepo(env, repoArg);
        await setUserState(env, chatId, { repo: fullRepo, mode: reportCmds[i].type });
        await runReportAgent(env, chatId, fullRepo, task, reportCmds[i].type);
        return;
      }
    }

    const writeCmds = [
      { prefix: "/fix ", mode: "fix" },
      { prefix: "/code ", mode: "code" },
      { prefix: "/pr ", mode: "pr" },
    ];
    for (let i = 0; i < writeCmds.length; i++) {
      if (text.startsWith(writeCmds[i].prefix)) {
        const rest = text.slice(writeCmds[i].prefix.length).trim();
        const sp = rest.indexOf(" ");
        if (sp === -1 && state.repo) {
          await runWriteAgent(env, chatId, state.repo, rest, writeCmds[i].mode);
          return;
        }
        if (sp === -1) {
          await runStandaloneCodeAgent(env, chatId, rest, "", null, "💻 Coding Agent");
          return;
        }
        const fullRepo = await resolveRepo(env, rest.slice(0, sp));
        const task = rest.slice(sp + 1).trim();
        await setUserState(env, chatId, { repo: fullRepo, mode: writeCmds[i].mode });
        await runWriteAgent(env, chatId, fullRepo, task, writeCmds[i].mode);
        return;
      }
    }

    // Natural conversation flow based on active mode
    if (state.mode === "new_repo") {
      const parts = text.split(/\s+/);
      const name = parts[0];
      const isPrivate = parts[1] === "private";
      const created = await ghFetch(env, "/user/repos", {
        method: "POST",
        body: JSON.stringify({ name: name, auto_init: true, private: isPrivate }),
      });
      await setUserState(env, chatId, { repo: created.full_name, mode: "code" });
      await sendTelegram(
        env,
        chatId,
        "✅ নতুন রিপো তৈরি ও অ্যাক্টিভ করা হয়েছে:\n" + created.html_url,
        repoInlineActions(created.name)
      );
      return;
    }

    if (state.mode === "prompt_draft") {
      const updatedPrompt = state.draftPrompt ? state.draftPrompt + "\n\n" + msg.text : msg.text;
      await setUserState(env, chatId, { mode: "prompt_draft", draftPrompt: updatedPrompt });
      await sendTelegram(
        env,
        chatId,
        "📥 প্রম্পটের অংশ জমা হয়েছে! (মোট: " + updatedPrompt.length + " অক্ষর)\nআরও লিখতে পারেন অথবা নিচের বাটনে চাপুন:",
        {
          inline_keyboard: [
            [{ text: "✅ শেষ! এজেন্ট বাছুন", callback_data: "prompt:pickagent" }],
            [{ text: "🧹 ড্রাফট মুছুন", callback_data: "prompt:clear" }],
          ],
        }
      );
      return;
    }

    if (state.mode === "replace") {
      if (state.repo && state.pendingFile) {
        await replaceRepoFileDirect(env, chatId, state.repo, state.pendingFile, msg.text);
        return;
      }
      await sendTelegram(
        env,
        chatId,
        "🔁 কোন ফাইলটি রিপ্লেস করবেন তা জানান:\n• সরাসরি ফাইলটি আপলোড করুন, অথবা\n• লিখুন: /replace worker.js\n<আপনার সম্পূর্ণ কোড>"
      );
      return;
    }

    if (state.mode === "test") {
      if (/^https?:\/\//i.test(text)) {
        await runLiveUrlTest(env, chatId, text);
        return;
      }
      if (state.repo) {
        await runLiveTestAgent(env, chatId, state.repo, text);
        return;
      }
      await sendTelegram(env, chatId, "লাইভ টেস্ট করতে প্রথমে 📂 My Repos থেকে একটি রিপো সিলেক্ট করুন অথবা https://... URL পাঠান।");
      return;
    }

    if (state.repo && ["research", "plan", "review"].includes(state.mode)) {
      await runReportAgent(env, chatId, state.repo, text, state.mode);
      return;
    }

    if (state.repo && ["fix", "code", "pr"].includes(state.mode)) {
      await runWriteAgent(env, chatId, state.repo, text, state.mode);
      return;
    }

    if (state.repo) {
      // Default to fix/code on active repo if user directly pastes a problem
      await runWriteAgent(env, chatId, state.repo, text, "fix");
      return;
    }

    // No active repo -> standalone polyglot coding / debugging agent returning real files!
    await runStandaloneCodeAgent(env, chatId, text, "", null, "💻 Polyglot Coding Agent");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await sendTelegram(env, chatId, "❌ Error: " + message, mainReplyKeyboard());
  }
}

// ====== Cloudflare Worker Entrypoint ======
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/setup-webhook") {
      const webhookUrl = url.origin + "/webhook";
      const res = await fetch(tgUrl(env, "setWebhook"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          allowed_updates: ["message", "callback_query"],
        }),
      });
      return new Response(await res.text(), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const update = await request.json();
      if (update.callback_query) {
        ctx.waitUntil(handleCallback(update.callback_query, env));
      } else if (update.message) {
        const chatId = update.message.chat.id;
        if (update.message.photo && update.message.photo.length > 0) {
          ctx.waitUntil(
            handlePhotoMessage(update.message, env).catch((err) =>
              sendTelegram(env, chatId, "❌ ফটো প্রসেস এরর: " + (err instanceof Error ? err.message : String(err)), mainReplyKeyboard())
            )
          );
        } else if (update.message.document) {
          ctx.waitUntil(
            handleDocumentMessage(update.message, env).catch((err) =>
              sendTelegram(env, chatId, "❌ ফাইল প্রসেস এরর: " + (err instanceof Error ? err.message : String(err)), mainReplyKeyboard())
            )
          );
        } else if (update.message.text) {
          ctx.waitUntil(handleMessage(update.message, env));
        }
      }
      return new Response("ok");
    }

    return new Response("ok");
  },
};
