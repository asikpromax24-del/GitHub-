// Cloudflare Worker: Multi-Agent GitHub Studio (6 Specialized Agents + Inline Buttons)
// Zero KV, Zero dependencies, Zero backticks.
//
// Required Worker Variables:
// 1. TELEGRAM_BOT_TOKEN
// 2. GITHUB_TOKEN (GitHub Personal Access Token with "repo" permission)
// 3. AI_API_KEY (Gemini API Key)
// Optional:
// - AI_MODEL (default: "gemini-3.5-flash-lite")
// - ALLOWED_USER_IDS (comma-separated Telegram user IDs)

const GH = "https://api.github.com";

function ghHeaders(env) {
  return {
    Authorization: "Bearer " + env.GITHUB_TOKEN.trim(),
    Accept: "application/vnd.github+json",
    "User-Agent": "telegram-multi-agent-studio",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromBase64(b64) {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function isAllowedUser(env, userId) {
  const raw = (env.ALLOWED_USER_IDS || "").trim();
  if (!raw) return true;
  const list = raw.split(",").map(function (s) {
    return s.trim();
  });
  return list.indexOf(String(userId)) !== -1;
}

function tgUrl(env, method) {
  return "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN.trim() + "/" + method;
}

async function sendTelegram(env, chatId, text, replyMarkup) {
  const maxLen = 3800;
  const msg = text.length > maxLen ? text.slice(0, maxLen) + "\n...(truncated)" : text;
  const payload = {
    chat_id: chatId,
    text: msg,
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;

  const res = await fetch(tgUrl(env, "sendMessage"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) console.error("sendMessage error:", res.status, await res.text());
}

async function editTelegram(env, chatId, messageId, text, replyMarkup) {
  const maxLen = 3800;
  const msg = text.length > maxLen ? text.slice(0, maxLen) + "\n...(truncated)" : text;
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text: msg,
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;

  await fetch(tgUrl(env, "editMessageText"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function answerCallback(env, callbackQueryId, text) {
  const payload = { callback_query_id: callbackQueryId };
  if (text) payload.text = text;
  await fetch(tgUrl(env, "answerCallbackQuery"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

// ====== Inline Keyboard Builders ======
function mainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📂 My Repos", callback_data: "menu:repos" },
        { text: "➕ New Repo", callback_data: "hint:new" },
      ],
      [
        { text: "🔍 Research Agent", callback_data: "hint:research" },
        { text: "🗺️ Planning Agent", callback_data: "hint:plan" },
      ],
      [
        { text: "🛠️ Problem Fix", callback_data: "hint:fix" },
        { text: "💻 Coding Agent", callback_data: "hint:code" },
      ],
      [
        { text: "🧪 Code Review", callback_data: "hint:review" },
        { text: "🔀 Pull Request", callback_data: "hint:pr" },
      ],
    ],
  };
}

function repoPanelKeyboard(shortName) {
  return {
    inline_keyboard: [
      [
        { text: "🌲 File Tree", callback_data: "act:tree:" + shortName },
        { text: "📜 Last Commits", callback_data: "act:log:" + shortName },
      ],
      [
        { text: "🔍 Research", callback_data: "tpl:research:" + shortName },
        { text: "🗺️ Plan", callback_data: "tpl:plan:" + shortName },
      ],
      [
        { text: "🛠️ Fix Bug", callback_data: "tpl:fix:" + shortName },
        { text: "💻 Write Code", callback_data: "tpl:code:" + shortName },
      ],
      [
        { text: "🧪 Review", callback_data: "tpl:review:" + shortName },
        { text: "🔀 Open PR", callback_data: "tpl:pr:" + shortName },
      ],
      [{ text: "📦 Unzip Repo ZIP", callback_data: "act:unzip:" + shortName }],
      [{ text: "⬅️ Back to Repos", callback_data: "menu:repos" }],
    ],
  };
}

function mainMenuText() {
  return [
    "✨ GitHub Multi-Agent Studio",
    "━━━━━━━━━━━━━━━━━━━━━━━━",
    "আপনার ৬টি স্পেশালিস্ট AI এজেন্ট প্রস্তুত:",
    "",
    "🔍 Research  — রিপো বিশ্লেষণ ও তথ্য খোঁজা",
    "🗺️ Planning  — আর্কিটেকচার ও রোডম্যাপ তৈরি",
    "🛠️ Problem Fix — বাগ খুঁজে সমাধান ও পুশ",
    "💻 Coding    — নতুন ফিচার লিখে পুশ",
    "🧪 Review    — কোড কোয়ালিটি ও সিকিউরিটি চেক",
    "🔀 PR Agent  — নিরাপদ ব্রাঞ্চে Pull Request",
    "",
    "নিচের বাটন থেকে শুরু করুন:",
  ].join("\n");
}

// ====== GitHub API Helpers ======
async function ghFetch(env, path, options) {
  const url = path.startsWith("http") ? path : GH + path;
  const opts = options || {};
  opts.headers = Object.assign({}, ghHeaders(env), opts.headers || {});
  const res = await fetch(url, opts);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error("GitHub API " + res.status + ": " + errText.slice(0, 260));
  }
  return res.json();
}

async function resolveRepo(env, repoInput) {
  const clean = repoInput.trim().replace(/^\/+|\/+$/g, "");
  if (clean.indexOf("/") !== -1) return clean;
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
  const items = Array.isArray(data.tree) ? data.tree : [];
  return items
    .filter(function (item) {
      return (
        item.type === "blob" &&
        item.path.indexOf("node_modules/") === -1 &&
        item.path.indexOf(".git/") === -1 &&
        item.path.indexOf("dist/") === -1
      );
    })
    .map(function (item) {
      return { path: item.path, size: item.size || 0 };
    });
}

async function readFileContent(env, fullRepo, filePath, branch) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const encoded = cleanPath.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(
    GH + "/repos/" + fullRepo + "/contents/" + encoded + "?ref=" + encodeURIComponent(branch),
    { headers: ghHeaders(env) }
  );
  if (!res.ok) return null;
  const data = await res.json();
  if (!data.content || data.encoding !== "base64") return null;
  return fromBase64(data.content);
}

async function commitChangesAtomic(env, fullRepo, baseBranch, targetBranch, createNewBranch, changes, commitMessage) {
  const refData = await ghFetch(
    env,
    "/repos/" + fullRepo + "/git/ref/heads/" + encodeURIComponent(baseBranch)
  );
  const baseCommitSha = refData.object.sha;
  const baseCommit = await ghFetch(env, "/repos/" + fullRepo + "/git/commits/" + baseCommitSha);
  const baseTreeSha = baseCommit.tree.sha;

  const treeEntries = [];
  for (let i = 0; i < changes.length; i++) {
    const ch = changes[i];
    const cleanPath = ch.path.replace(/^\/+/, "");
    if (ch.action === "delete") {
      treeEntries.push({ path: cleanPath, mode: "100644", type: "blob", sha: null });
    } else {
      const blob = await ghFetch(env, "/repos/" + fullRepo + "/git/blobs", {
        method: "POST",
        body: JSON.stringify({ content: toBase64(ch.content), encoding: "base64" }),
      });
      treeEntries.push({ path: cleanPath, mode: "100644", type: "blob", sha: blob.sha });
    }
  }

  const newTree = await ghFetch(env, "/repos/" + fullRepo + "/git/trees", {
    method: "POST",
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
  });

  const newCommit = await ghFetch(env, "/repos/" + fullRepo + "/git/commits", {
    method: "POST",
    body: JSON.stringify({
      message: commitMessage,
      tree: newTree.sha,
      parents: [baseCommitSha],
    }),
  });

  if (createNewBranch) {
    await ghFetch(env, "/repos/" + fullRepo + "/git/refs", {
      method: "POST",
      body: JSON.stringify({ ref: "refs/heads/" + targetBranch, sha: newCommit.sha }),
    });
  } else {
    await ghFetch(
      env,
      "/repos/" + fullRepo + "/git/refs/heads/" + encodeURIComponent(targetBranch),
      {
        method: "PATCH",
        body: JSON.stringify({ sha: newCommit.sha, force: false }),
      }
    );
  }
  return newCommit.sha;
}

async function openPullRequest(env, fullRepo, headBranch, baseBranch, title, body) {
  const pr = await ghFetch(env, "/repos/" + fullRepo + "/pulls", {
    method: "POST",
    body: JSON.stringify({ title: title, head: headBranch, base: baseBranch, body: body }),
  });
  return pr.html_url;
}

// ====== Gemini AI Helpers ======
function parseJsonSafe(raw) {
  let cleaned = raw.trim();
  const fence = String.fromCharCode(96, 96, 96);
  if (cleaned.startsWith(fence)) {
    const nl = cleaned.indexOf("\n");
    if (nl !== -1) cleaned = cleaned.slice(nl + 1);
    if (cleaned.endsWith(fence)) cleaned = cleaned.slice(0, -3);
  }
  return JSON.parse(cleaned.trim());
}

async function callGemini(env, systemPrompt, userPrompt, asJson) {
  const model = (env.AI_MODEL || "gemini-3.5-flash-lite").trim().replace(/^models\//, "");
  const key = (env.AI_API_KEY || "").trim();
  if (!key) throw new Error("AI_API_KEY সেট করা নেই।");

  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    model +
    ":generateContent?key=" +
    key;

  const genConfig = { temperature: 0.25 };
  if (asJson) genConfig.responseMimeType = "application/json";

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: genConfig,
    }),
  });
  if (!res.ok) throw new Error("Gemini API " + res.status + ": " + (await res.text()).slice(0, 260));
  const data = await res.json();
  const text =
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] &&
    data.candidates[0].content.parts[0].text;
  if (!text) throw new Error("Gemini খালি উত্তর দিয়েছে।");
  return asJson ? parseJsonSafe(text) : text;
}

// Shared helper: scan tree & read top relevant files
async function gatherRepoContext(env, fullRepo, task) {
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;
  const tree = await getRecursiveTree(env, fullRepo, branch);
  const treeList = tree.slice(0, 120).map(function (f) {
    return f.path + " (" + f.size + "b)";
  });

  let selectedPaths = [];
  if (tree.length > 0) {
    const plan = await callGemini(
      env,
      'You are a lead engineer. Pick up to 6 most relevant files to read for the task. Respond ONLY with JSON: {"filesToRead":["path1"]}',
      "Repo: " + fullRepo + "\nTask: " + task + "\n\nFiles:\n" + treeList.join("\n"),
      true
    );
    if (Array.isArray(plan.filesToRead)) selectedPaths = plan.filesToRead.slice(0, 6);
  }

  const fileContext = [];
  for (let i = 0; i < selectedPaths.length; i++) {
    const content = await readFileContent(env, fullRepo, selectedPaths[i], branch);
    if (content !== null && content.length <= 22000) {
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
async function runReportAgent(env, chatId, fullRepo, instruction, agentType) {
  const titles = {
    research: "🔍 Research Agent",
    plan: "🗺️ Planning Agent",
    review: "🧪 Code Review Agent",
  };
  const systemPrompts = {
    research:
      "You are a Technical Research Agent. Inspect the repository code and answer clearly in Bengali with bullet points: architecture, dependencies, how it works, and risks/findings. Do not invent missing files.",
    plan:
      "You are a Software Architecture Planning Agent. Create a crisp, numbered implementation plan in Bengali covering: files to change/create, steps in order, edge cases, and verification steps.",
    review:
      "You are a Senior Code Review Agent. Audit the repository files strictly for bugs, security issues, edge cases, and code quality. Reply in concise Bengali with severity labels (Critical/High/Medium) and exact file names + fixes.",
  };

  await sendTelegram(env, chatId, titles[agentType] + " — রিপোজিটরি বিশ্লেষণ করছি...");
  const ctx = await gatherRepoContext(env, fullRepo, instruction);

  const userPrompt = [
    "Repository: " + fullRepo + " (" + ctx.branch + ")",
    "Focus / Question: " + instruction,
    "",
    "File tree:",
    ctx.treeList.join("\n") || "(empty repository)",
    "",
    "Selected files read:",
    ctx.fileContext.join("\n\n") || "(none)",
  ].join("\n");

  const report = await callGemini(env, systemPrompts[agentType], userPrompt, false);
  const shortName = fullRepo.split("/")[1] || fullRepo;
  await sendTelegram(
    env,
    chatId,
    titles[agentType] + " — " + fullRepo + "\n━━━━━━━━━━━━━━━━━━━━━━━━\n" + report,
    repoPanelKeyboard(shortName)
  );
}

async function runWriteAgent(env, chatId, fullRepo, instruction, mode) {
  const labels = {
    fix: "🛠️ Problem Fix Agent",
    code: "💻 Coding Agent",
    pr: "🔀 Pull Request Agent",
  };
  const roles = {
    fix: "You are an expert Problem Fix / Debugging Agent. Identify the root cause in existing files and apply the minimal clean fix.",
    code: "You are a senior Coding Agent. Implement clean, complete, production-ready features matching the repository conventions.",
    pr: "You are a careful Pull Request Agent. Implement the requested change cleanly so a reviewer can merge it safely.",
  };

  await sendTelegram(env, chatId, labels[mode] + "\n1/3 রিপো স্ক্যান করছি...");
  const ctx = await gatherRepoContext(env, fullRepo, instruction);

  await sendTelegram(
    env,
    chatId,
    labels[mode] + "\n2/3 কোড লিখছি (" + ctx.selectedPaths.length + "টি ফাইল পড়া হয়েছে)..."
  );

  const systemPrompt = [
    roles[mode],
    "Never leave placeholders, TODO stubs, or broken imports.",
    "Respond ONLY with valid JSON:",
    "{",
    '  "commitMessage": "conventional commit message",',
    '  "summary": "short Bengali summary of changes",',
    '  "changes": [',
    '    {"path": "relative/path.ext", "action": "upsert", "content": "full file content"},',
    '    {"path": "old/file.ext", "action": "delete"}',
    "  ]",
    "}",
  ].join("\n");

  const userPrompt = [
    "Repository: " + fullRepo + " (branch: " + ctx.branch + ")",
    "Task: " + instruction,
    "",
    "File tree:",
    ctx.treeList.join("\n") || "(empty repository)",
    "",
    "Existing files read:",
    ctx.fileContext.join("\n\n") || "(none)",
  ].join("\n");

  const output = await callGemini(env, systemPrompt, userPrompt, true);
  if (!Array.isArray(output.changes) || output.changes.length === 0) {
    throw new Error("এজেন্ট কোনো ফাইল পরিবর্তনের তালিকা দেয়নি।");
  }

  const commitMessage = output.commitMessage || "feat: update via " + mode + " agent";
  const changedPaths = output.changes.map(function (c) {
    return (c.action === "delete" ? "[-] " : "[+] ") + c.path;
  });

  await sendTelegram(
    env,
    chatId,
    labels[mode] + "\n3/3 GitHub-এ কমিট করছি (" + output.changes.length + "টি ফাইল)..."
  );

  const shortName = fullRepo.split("/")[1] || fullRepo;

  if (mode === "pr") {
    const branchName = "agent/" + Date.now();
    await commitChangesAtomic(env, fullRepo, ctx.branch, branchName, true, output.changes, commitMessage);
    const prUrl = await openPullRequest(
      env,
      fullRepo,
      branchName,
      ctx.branch,
      commitMessage,
      (output.summary || "") + "\n\nChanged files:\n" + changedPaths.join("\n")
    );
    await sendTelegram(
      env,
      chatId,
      [
        "✅ Pull Request তৈরি হয়েছে!",
        "━━━━━━━━━━━━━━━━━━━━━━━━",
        "Repo: " + fullRepo,
        "কাজ: " + (output.summary || commitMessage),
        "ফাইলসমূহ:",
        changedPaths.join("\n"),
        "",
        prUrl,
      ].join("\n"),
      repoPanelKeyboard(shortName)
    );
    return;
  }

  const sha = await commitChangesAtomic(env, fullRepo, ctx.branch, ctx.branch, false, output.changes, commitMessage);
  const commitUrl = "https://github.com/" + fullRepo + "/commit/" + sha;

  await sendTelegram(
    env,
    chatId,
    [
      "✅ " + labels[mode] + " সম্পন্ন!",
      "━━━━━━━━━━━━━━━━━━━━━━━━",
      "Repo: " + fullRepo + " (" + ctx.branch + ")",
      "কাজ: " + (output.summary || commitMessage),
      "কমিট: " + commitMessage,
      "ফাইলসমূহ:",
      changedPaths.join("\n"),
      "",
      commitUrl,
    ].join("\n"),
    repoPanelKeyboard(shortName)
  );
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

    if (!fileName || fileName.endsWith("/") || fileName.indexOf("__MACOSX/") !== -1) {
      continue;
    }

    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      continue;
    }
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
    files.push({ path: fileName.replace(/^\/+/, ""), bytes: rawData });
  }

  // Strip common single top-level wrapper folder (e.g. "my-proj/src/index.js" -> "src/index.js")
  if (files.length > 0) {
    const firstParts = files[0].path.split("/");
    if (firstParts.length > 1) {
      const prefix = firstParts[0] + "/";
      const allShare = files.every(function (f) {
        return f.path.startsWith(prefix);
      });
      if (allShare) {
        for (let i = 0; i < files.length; i++) {
          files[i].path = files[i].path.slice(prefix.length);
        }
      }
    }
  }
  return files;
}

async function readBinaryFileBytes(env, fullRepo, filePath, branch) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const encoded = cleanPath.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(
    GH + "/repos/" + fullRepo + "/contents/" + encoded + "?ref=" + encodeURIComponent(branch),
    { headers: ghHeaders(env) }
  );
  if (!res.ok) throw new Error("ZIP ফাইল পড়া যায়নি (" + res.status + "): " + cleanPath);
  const meta = await res.json();
  if (meta.content && meta.encoding === "base64") {
    const bin = atob(meta.content.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  // Larger files (>1MB) use Git Blobs API
  if (meta.sha) {
    const blob = await ghFetch(env, "/repos/" + fullRepo + "/git/blobs/" + meta.sha);
    const bin = atob(blob.content.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  throw new Error("ZIP ফাইলের কনটেন্ট পাওয়া যায়নি।");
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

async function unzipRepoFile(env, chatId, fullRepo, zipPath) {
  const info = await getRepoInfo(env, fullRepo);
  const branch = info.default_branch;

  let targetZip = zipPath;
  if (!targetZip) {
    const tree = await getRecursiveTree(env, fullRepo, branch);
    const found = tree.find(function (f) {
      return f.path.toLowerCase().endsWith(".zip");
    });
    if (!found) throw new Error("এই রিপোজিটরিতে কোনো .zip ফাইল পাওয়া যায়নি।");
    targetZip = found.path;
  }

  await sendTelegram(env, chatId, "📦 " + targetZip + " ডাউনলোড ও আনজিপ করছি...");
  const zipBytes = await readBinaryFileBytes(env, fullRepo, targetZip, branch);
  const extracted = await parseZipFiles(zipBytes);
  if (extracted.length === 0) throw new Error("ZIP ফাইলের ভেতরে কোনো ফাইল পাওয়া যায়নি।");
  if (extracted.length > 200) {
    throw new Error("ZIP-এ " + extracted.length + "টি ফাইল আছে (সর্বোচ্চ ২০০টি ফাইল সমর্থিত)।");
  }

  await sendTelegram(env, chatId, "📤 " + extracted.length + "টি ফাইল GitHub-এ আনজিপ করে কমিট করছি...");

  // Commit all extracted binary/text bytes atomically in ONE commit
  const refData = await ghFetch(
    env,
    "/repos/" + fullRepo + "/git/ref/heads/" + encodeURIComponent(branch)
  );
  const baseCommitSha = refData.object.sha;
  const baseCommit = await ghFetch(env, "/repos/" + fullRepo + "/git/commits/" + baseCommitSha);
  const baseTreeSha = baseCommit.tree.sha;

  function isLikelyText(bytes) {
    const checkLen = Math.min(bytes.length, 4096);
    for (let j = 0; j < checkLen; j++) {
      if (bytes[j] === 0) return false;
    }
    return true;
  }

  const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
  const treeEntries = [];
  let blobCalls = 0;
  for (let i = 0; i < extracted.length; i++) {
    const f = extracted[i];
    if (isLikelyText(f.bytes)) {
      // Inline UTF-8 content directly in git/trees (uses 0 extra subrequests!)
      treeEntries.push({
        path: f.path,
        mode: "100644",
        type: "blob",
        content: utf8Decoder.decode(f.bytes),
      });
    } else if (blobCalls < 30) {
      blobCalls++;
      const blob = await ghFetch(env, "/repos/" + fullRepo + "/git/blobs", {
        method: "POST",
        body: JSON.stringify({ content: bytesToBase64(f.bytes), encoding: "base64" }),
      });
      treeEntries.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
    }
  }

  const newTree = await ghFetch(env, "/repos/" + fullRepo + "/git/trees", {
    method: "POST",
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
  });

  const newCommit = await ghFetch(env, "/repos/" + fullRepo + "/git/commits", {
    method: "POST",
    body: JSON.stringify({
      message: "chore: extract " + targetZip + " (" + extracted.length + " files)",
      tree: newTree.sha,
      parents: [baseCommitSha],
    }),
  });

  await ghFetch(
    env,
    "/repos/" + fullRepo + "/git/refs/heads/" + encodeURIComponent(branch),
    {
      method: "PATCH",
      body: JSON.stringify({ sha: newCommit.sha, force: false }),
    }
  );

  const preview = extracted.slice(0, 25).map(function (f) {
    return "📄 " + f.path;
  });
  if (extracted.length > 25) preview.push("...এবং আরও " + (extracted.length - 25) + "টি ফাইল");

  const shortName = fullRepo.split("/")[1] || fullRepo;
  await sendTelegram(
    env,
    chatId,
    [
      "✅ আনজিপ ও পুশ সম্পন্ন!",
      "━━━━━━━━━━━━━━━━━━━━━━━━",
      "Repo: " + fullRepo + " (" + branch + ")",
      "ZIP: " + targetZip,
      "মোট ফাইল: " + extracted.length + "টি",
      "",
      preview.join("\n"),
      "",
      "https://github.com/" + fullRepo + "/commit/" + newCommit.sha,
    ].join("\n"),
    repoPanelKeyboard(shortName)
  );
}

// ====== Callback Button Handler ======
async function handleCallback(cb, env) {
  const chatId = cb.message.chat.id;
  const msgId = cb.message.message_id;
  const userId = cb.from ? cb.from.id : 0;
  const data = cb.data || "";

  if (!isAllowedUser(env, userId)) {
    await answerCallback(env, cb.id, "অনুমতি নেই।");
    return;
  }

  await answerCallback(env, cb.id, "");

  try {
    if (data === "menu:home") {
      await editTelegram(env, chatId, msgId, mainMenuText(), mainMenuKeyboard());
      return;
    }

    if (data === "menu:repos") {
      const repos = await ghFetch(env, "/user/repos?sort=updated&per_page=12");
      const rows = [];
      for (let i = 0; i < repos.length; i += 2) {
        const pair = [];
        pair.push({
          text: (repos[i].private ? "🔒 " : "🌐 ") + repos[i].name,
          callback_data: "repo:" + repos[i].name,
        });
        if (repos[i + 1]) {
          pair.push({
            text: (repos[i + 1].private ? "🔒 " : "🌐 ") + repos[i + 1].name,
            callback_data: "repo:" + repos[i + 1].name,
          });
        }
        rows.push(pair);
      }
      rows.push([{ text: "⬅️ Main Menu", callback_data: "menu:home" }]);
      await editTelegram(
        env,
        chatId,
        msgId,
        "📂 একটি রিপোজিটরি সিলেক্ট করুন:",
        { inline_keyboard: rows }
      );
      return;
    }

    if (data.startsWith("repo:")) {
      const shortName = data.slice(5);
      await editTelegram(
        env,
        chatId,
        msgId,
        "📦 Repository: " + shortName + "\n━━━━━━━━━━━━━━━━━━━━━━━━\nএই রিপোজিটরিতে কোন এজেন্ট চালাবেন?",
        repoPanelKeyboard(shortName)
      );
      return;
    }

    if (data.startsWith("act:tree:")) {
      const shortName = data.slice(9);
      const fullRepo = await resolveRepo(env, shortName);
      const info = await getRepoInfo(env, fullRepo);
      const tree = await getRecursiveTree(env, fullRepo, info.default_branch);
      const lines = tree.slice(0, 80).map(function (f) {
        return "📄 " + f.path;
      });
      await sendTelegram(
        env,
        chatId,
        "🌲 " + fullRepo + " (" + info.default_branch + ") — " + tree.length + "টি ফাইল:\n" + (lines.join("\n") || "(খালি)"),
        repoPanelKeyboard(shortName)
      );
      return;
    }

    if (data.startsWith("act:unzip:")) {
      const shortName = data.slice(10);
      const fullRepo = await resolveRepo(env, shortName);
      await unzipRepoFile(env, chatId, fullRepo, "");
      return;
    }

    if (data.startsWith("act:log:")) {
      const shortName = data.slice(8);
      const fullRepo = await resolveRepo(env, shortName);
      const commits = await ghFetch(env, "/repos/" + fullRepo + "/commits?per_page=5");
      const lines = commits.map(function (c) {
        return "• " + c.sha.slice(0, 7) + " — " + c.commit.message.split("\n")[0];
      });
      await sendTelegram(
        env,
        chatId,
        "📜 " + fullRepo + " — শেষ ৫টি কমিট:\n" + lines.join("\n"),
        repoPanelKeyboard(shortName)
      );
      return;
    }

    if (data.startsWith("tpl:")) {
      const parts = data.split(":");
      const cmd = parts[1];
      const shortName = parts[2];
      const samples = {
        research: "/research " + shortName + " পুরো প্রোজেক্টের আর্কিটেকচার বিশ্লেষণ করো",
        plan: "/plan " + shortName + " নতুন ফিচারের জন্য ধাপে ধাপে প্ল্যান দাও",
        fix: "/fix " + shortName + " এখানে বাগটি ঠিক করো",
        code: "/code " + shortName + " নতুন একটি সুন্দর পেজ/ফিচার তৈরি করো",
        review: "/review " + shortName + " সব কোডের সিকিউরিটি ও বাগ রিভিউ করো",
        pr: "/pr " + shortName + " নিরাপদ ব্রাঞ্চে এই পরিবর্তনটি করে PR খোলো",
      };
      await sendTelegram(
        env,
        chatId,
        "কমান্ডটি কপি করে নিজের মতো লিখে পাঠান:\n\n" + (samples[cmd] || "/" + cmd + " " + shortName)
      );
      return;
    }

    if (data.startsWith("hint:")) {
      const h = data.slice(5);
      const hints = {
        new: "নতুন রিপো বানাতে লিখুন:\n/new my-app\n(private চাইলে: /new my-app private)",
        research: "🔍 Research Agent:\n/research <রিপো> <কী জানতে চান>\nউদাহরণ: /research my-app এই কোড কীভাবে কাজ করে?",
        plan: "🗺️ Planning Agent:\n/plan <রিপো> <কী বানাতে চান>\nউদাহরণ: /plan my-app লগইন ও ড্যাশবোর্ড যোগ করার প্ল্যান দাও",
        fix: "🛠️ Problem Fix Agent:\n/fix <রিপো> <সমস্যার বিবরণ>\nউদাহরণ: /fix my-app index.html-এর বাগ ঠিক করো",
        code: "💻 Coding Agent:\n/code <রিপো> <কী কোড লিখবে>\nউদাহরণ: /code my-app একটি responsive login.html বানাও",
        review: "🧪 Code Review Agent:\n/review <রিপো> [কোন বিষয়ে রিভিউ]\nউদাহরণ: /review my-app সিকিউরিটি ও বাগ চেক করো",
        pr: "🔀 Pull Request Agent:\n/pr <রিপো> <কী পরিবর্তন হবে>\nউদাহরণ: /pr my-app ডার্ক মোড যোগ করে PR খোলো",
      };
      await sendTelegram(env, chatId, hints[h] || "সাহায্য দেখতে /start পাঠান।");
    }
  } catch (err) {
    await sendTelegram(env, chatId, "❌ Error: " + err.message);
  }
}

// ====== Text Command Handler ======
async function handleMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from ? msg.from.id : 0;
  const text = msg.text.trim();

  if (!isAllowedUser(env, userId)) {
    await sendTelegram(env, chatId, "এই বটটি ব্যবহারের অনুমতি আপনার নেই।");
    return;
  }

  try {
    if (text === "/start" || text === "/menu" || text === "/help") {
      await sendTelegram(env, chatId, mainMenuText(), mainMenuKeyboard());
      return;
    }

    if (text === "/repos") {
      const repos = await ghFetch(env, "/user/repos?sort=updated&per_page=12");
      const rows = [];
      for (let i = 0; i < repos.length; i += 2) {
        const pair = [{ text: (repos[i].private ? "🔒 " : "🌐 ") + repos[i].name, callback_data: "repo:" + repos[i].name }];
        if (repos[i + 1]) {
          pair.push({ text: (repos[i + 1].private ? "🔒 " : "🌐 ") + repos[i + 1].name, callback_data: "repo:" + repos[i + 1].name });
        }
        rows.push(pair);
      }
      await sendTelegram(env, chatId, "📂 আপনার রিপোজিটরি সিলেক্ট করুন:", { inline_keyboard: rows });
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

    if (text.startsWith("/new ")) {
      const parts = text.slice(5).trim().split(/\s+/);
      const name = parts[0];
      const isPrivate = parts[1] === "private";
      const created = await ghFetch(env, "/user/repos", {
        method: "POST",
        body: JSON.stringify({ name: name, auto_init: true, private: isPrivate }),
      });
      await sendTelegram(
        env,
        chatId,
        "✅ নতুন রিপো তৈরি হয়েছে (" + (isPrivate ? "private" : "public") + "):\n" + created.html_url,
        repoPanelKeyboard(created.name)
      );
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
        if (sp === -1) {
          await sendTelegram(env, chatId, "উদাহরণ:\n" + writeCmds[i].prefix + "my-app আপনার নির্দেশনা লিখুন");
          return;
        }
        const fullRepo = await resolveRepo(env, rest.slice(0, sp));
        const task = rest.slice(sp + 1).trim();
        await runWriteAgent(env, chatId, fullRepo, task, writeCmds[i].mode);
        return;
      }
    }

    await sendTelegram(env, chatId, mainMenuText(), mainMenuKeyboard());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await sendTelegram(env, chatId, "❌ Error: " + message, mainMenuKeyboard());
  }
}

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
      } else if (update.message && update.message.text) {
        ctx.waitUntil(handleMessage(update.message, env));
      }
      return new Response("ok");
    }

    return new Response("ok");
  },
};
