```javascript
// Minimal Cloudflare Worker (NO KV, NO OAuth, NO extras)
// Worker Variables needed:
// 1. TELEGRAM_BOT_TOKEN
// 2. GITHUB_TOKEN (GitHub Personal Access Token with repo permission)
// 3. GITHUB_REPO (e.g. asikpromax24-del/my-repo)
// 4. AI_API_KEY (Gemini API Key)

async function sendTelegram(env, chatId, text) {
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: text }),
  });
}

function toBase64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function pushToGitHub(env, filePath, content, message) {
  const cleanPath = filePath.replace(/^\/+/, "");
  const url = "https://api.github.com/repos/" + env.GITHUB_REPO + "/contents/" + cleanPath;
  const headers = {
    Authorization: "Bearer " + env.GITHUB_TOKEN,
    Accept: "application/vnd.github+json",
    "User-Agent": "telegram-github-bot",
    "Content-Type": "application/json",
  };

  let sha = undefined;
  const check = await fetch(url, { headers: headers });
  if (check.ok) {
    const existing = await check.json();
    sha = existing.sha;
  }

  const body = { message: message, content: toBase64(content) };
  if (sha) body.sha = sha;

  const res = await fetch(url, {
    method: "PUT",
    headers: headers,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error("GitHub error " + res.status + ": " + (await res.text()));
  const data = await res.json();
  return data.content.html_url;
}

async function askGemini(env, task) {
  const model = env.AI_MODEL || "gemini-2.5-flash";
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    model +
    ":generateContent?key=" +
    env.AI_API_KEY;

  const prompt =
    "Return ONLY valid JSON with keys path, content, commitMessage. Task for repo " +
    env.GITHUB_REPO +
    ":\n" +
    task;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json" },
    }),
  });
  if (!res.ok) throw new Error("Gemini error " + res.status + ": " + (await res.text()));
  const data = await res.json();
  const text = data.candidates[0].content.parts[0].text.trim();
  return JSON.parse(text);
}

async function handle(msg, env) {
  const chatId = msg.chat.id;
  const text = msg.text.trim();

  try {
    if (text.startsWith("/start")) {
      await sendTelegram(
        env,
        chatId,
        "/agent <কাজের নির্দেশনা> — Gemini দিয়ে কোড লিখে GitHub-এ পুশ\n/write <path>\n<code> — সরাসরি ফাইল পুশ"
      );
      return;
    }

    if (text.startsWith("/write")) {
      const body = text.replace(/^\/write\s*/i, "");
      const idx = body.indexOf("\n");
      if (idx === -1) {
        await sendTelegram(env, chatId, "ফরম্যাট:\n/write file.js\nconsole.log('hi');");
        return;
      }
      const filePath = body.slice(0, idx).trim();
      const content = body.slice(idx + 1);
      const link = await pushToGitHub(env, filePath, content, "update " + filePath);
      await sendTelegram(env, chatId, "পুশ সম্পন্ন:\n" + link);
      return;
    }

    if (text.startsWith("/agent")) {
      const task = text.replace(/^\/agent\s*/i, "").trim();
      if (!task) {
        await sendTelegram(env, chatId, "উদাহরণ: /agent একটি index.html তৈরি করো");
        return;
      }
      await sendTelegram(env, chatId, "কোড লেখা হচ্ছে...");
      const result = await askGemini(env, task);
      const link = await pushToGitHub(env, result.path, result.content, result.commitMessage);
      await sendTelegram(env, chatId, "সম্পন্ন: " + result.path + "\n" + link);
      return;
    }
  } catch (err) {
    await sendTelegram(env, chatId, "Error: " + err.message);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/setup-webhook") {
      const webhookUrl = url.origin + "/webhook";
      const res = await fetch(
        "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setWebhook",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: webhookUrl }),
        }
      );
      return new Response(await res.text(), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const update = await request.json();
      if (update.message && update.message.text) {
        ctx.waitUntil(handle(update.message, env));
      }
      return new Response("ok");
    }

    return new Response("ok");
  },
};
```
