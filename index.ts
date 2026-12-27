import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { loadConfig, type UserSession } from "./types.js";
import {
  consumeOAuthState,
  deleteUserSession,
  getUserSession,
  saveOAuthState,
  saveUserSession,
} from "./store.js";
import { decryptText, encryptText, randomStateToken } from "./crypto.js";
import { sendTelegramMessage, setTelegramWebhook } from "./telegram.js";
import {
  createBranch,
  createPullRequest,
  exchangeCodeForToken,
  getDefaultBranch,
  getGitHubUser,
  upsertFile,
} from "./github.js";
import { generateCodeWithAI } from "./agent.js";

const config = loadConfig();
const app = new Hono();

interface TelegramUpdate {
  message?: {
    chat: { id: number };
    from?: { id: number; first_name?: string };
    text?: string;
  };
}

function getBaseUrl(requestUrl: string): string {
  if (config.publicUrl) return config.publicUrl;
  const u = new URL(requestUrl);
  // Render puts HTTPS behind a proxy; ensure https for non-localhost
  const proto = u.hostname === "localhost" || u.hostname === "127.0.0.1" ? u.protocol : "https:";
  return `${proto}//${u.host}`;
}

async function pushFileChange(params: {
  session: UserSession;
  path: string;
  content: string;
  commitMessage: string;
  summary?: string;
}): Promise<{ url: string; mode: "direct" | "pr"; branch: string }> {
  const token = await decryptText(params.session.encryptedToken, config.encryptionKey);
  const repo = params.session.defaultRepo!;
  const defaultBranch = await getDefaultBranch(token, repo);

  if (config.directPush) {
    const result = await upsertFile({
      token,
      repo,
      path: params.path,
      content: params.content,
      message: params.commitMessage,
      branch: defaultBranch,
    });
    return { url: result.htmlUrl, mode: "direct", branch: defaultBranch };
  }

  const branchName = `ai-agent/${Date.now()}`;
  await createBranch(token, repo, defaultBranch, branchName);
  await upsertFile({
    token,
    repo,
    path: params.path,
    content: params.content,
    message: params.commitMessage,
    branch: branchName,
  });
  const prUrl = await createPullRequest({
    token,
    repo,
    head: branchName,
    base: defaultBranch,
    title: params.commitMessage,
    body: params.summary || `Automated commit via Telegram Gemini Agent for \`${params.path}\`.`,
  });
  return { url: prUrl, mode: "pr", branch: branchName };
}

app.get("/", (c) => {
  return c.json({
    ok: true,
    service: "github-telegram-ai-agent-render",
    aiProvider: config.aiProvider,
    aiModel: config.aiModel,
    directPush: config.directPush,
  });
});

// One-click helper to register Telegram webhook after deploying to Render
app.get("/setup-webhook", async (c) => {
  if (!config.telegramBotToken) {
    return c.json({ ok: false, error: "TELEGRAM_BOT_TOKEN is missing" }, 400);
  }
  const baseUrl = getBaseUrl(c.req.url);
  const webhookUrl = `${baseUrl}/webhook/telegram`;
  const result = await setTelegramWebhook(
    config.telegramBotToken,
    webhookUrl,
    config.telegramWebhookSecret
  );
  return c.json({ webhookUrl, ...result });
});

// 1) Start GitHub OAuth flow
app.get("/auth/github", (c) => {
  const telegramIdStr = c.req.query("tg");
  if (!telegramIdStr || !/^\d+$/.test(telegramIdStr)) {
    return c.text("Invalid Telegram user id", 400);
  }
  const state = randomStateToken();
  saveOAuthState(state, Number(telegramIdStr));

  const redirectUri = `${getBaseUrl(c.req.url)}/auth/github/callback`;
  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", config.githubClientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "repo");
  authUrl.searchParams.set("state", state);

  return c.redirect(authUrl.toString());
});

// 2) GitHub OAuth callback
app.get("/auth/github/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  if (!code || !state) {
    return c.text("Missing code or state parameter", 400);
  }

  const telegramId = consumeOAuthState(state);
  if (!telegramId) {
    return c.text("Invalid or expired state. Please send /connect in Telegram again.", 400);
  }

  const redirectUri = `${getBaseUrl(c.req.url)}/auth/github/callback`;
  const token = await exchangeCodeForToken(code, redirectUri, config);
  const ghUser = await getGitHubUser(token);
  const encryptedToken = await encryptText(token, config.encryptionKey);

  const existing = getUserSession(telegramId);
  saveUserSession({
    telegramId,
    githubLogin: ghUser.login,
    encryptedToken,
    defaultRepo: existing?.defaultRepo,
    connectedAt: new Date().toISOString(),
  });

  sendTelegramMessage(
    config.telegramBotToken,
    telegramId,
    `✅ GitHub কানেক্ট হয়েছে (@${ghUser.login})!\n\nএখন রিপোজিটরি সেট করুন:\n/repo owner/repo-name`
  ).catch(console.error);

  return c.html(
    `<!doctype html><html lang="bn"><body style="font-family:sans-serif;text-align:center;padding:40px;">
      <h2>✅ GitHub সফলভাবে কানেক্ট হয়েছে (@${ghUser.login})</h2>
      <p>এই ট্যাবটি বন্ধ করে Telegram-এ ফিরে যান।</p>
    </body></html>`
  );
});

// 3) Telegram webhook
app.post("/webhook/telegram", async (c) => {
  if (config.telegramWebhookSecret) {
    const headerSecret = c.req.header("X-Telegram-Bot-Api-Secret-Token");
    if (headerSecret !== config.telegramWebhookSecret) {
      return c.text("Unauthorized", 401);
    }
  }

  const update = (await c.req.json()) as TelegramUpdate;
  const msg = update.message;
  if (!msg?.text || !msg.from) {
    return c.json({ ok: true });
  }

  const chatId = msg.chat.id;
  const telegramId = msg.from.id;
  const text = msg.text.trim();
  const baseUrl = getBaseUrl(c.req.url);

  // Return 200 OK quickly to Telegram and process in background
  void (async () => {
    try {
      if (text.startsWith("/start") || text.startsWith("/help")) {
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          [
            "🤖 GitHub Gemini Coding Agent (Render)",
            "",
            "/connect — GitHub অ্যাকাউন্ট কানেক্ট করুন",
            "/repo owner/repo — কাজের রিপোজিটরি সেট করুন",
            "/status — কানেকশন স্ট্যাটাস দেখুন",
            "/agent <নির্দেশনা> — Gemini দিয়ে কোড লিখে পুশ/PR করুন",
            "/write <path>\\n<code> — সরাসরি একটি ফাইল পুশ করুন",
            "/disconnect — GitHub কানেকশন সরান",
          ].join("\n")
        );
        return;
      }

      if (text.startsWith("/connect")) {
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          `GitHub কানেক্ট করতে নিচের লিংকে ক্লিক করুন:\n${baseUrl}/auth/github?tg=${telegramId}`
        );
        return;
      }

      if (text.startsWith("/disconnect")) {
        deleteUserSession(telegramId);
        await sendTelegramMessage(config.telegramBotToken, chatId, "GitHub কানেকশন মুছে ফেলা হয়েছে।");
        return;
      }

      const session = getUserSession(telegramId);
      if (!session) {
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          "প্রথমে /connect দিয়ে GitHub অ্যাকাউন্ট কানেক্ট করুন।"
        );
        return;
      }

      if (text.startsWith("/status")) {
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          [
            `GitHub: @${session.githubLogin}`,
            `Active Repo: ${session.defaultRepo || "সেট করা হয়নি (/repo owner/repo)"}`,
            `Mode: ${config.directPush ? "Direct Push" : "Branch + Pull Request"}`,
            `AI Model: ${config.aiProvider} (${config.aiModel})`,
          ].join("\n")
        );
        return;
      }

      if (text.startsWith("/repo")) {
        const repoArg = text.replace(/^\/repo\s*/i, "").trim();
        if (!/^[\w.-]+\/[\w.-]+$/.test(repoArg)) {
          await sendTelegramMessage(
            config.telegramBotToken,
            chatId,
            "সঠিক ফরম্যাট দিন: /repo owner/repo-name"
          );
          return;
        }
        const token = await decryptText(session.encryptedToken, config.encryptionKey);
        await getDefaultBranch(token, repoArg);
        session.defaultRepo = repoArg;
        saveUserSession(session);
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          `✅ ডিফল্ট রিপোজিটরি সেট হয়েছে: ${repoArg}`
        );
        return;
      }

      if (!session.defaultRepo) {
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          "আগে একটি রিপোজিটরি সেট করুন: /repo owner/repo-name"
        );
        return;
      }

      if (text.startsWith("/write")) {
        const body = text.replace(/^\/write\s*/i, "");
        const idx = body.indexOf("\n");
        if (idx === -1) {
          await sendTelegramMessage(
            config.telegramBotToken,
            chatId,
            "ব্যবহারবিধি:\n/write hello.js\nconsole.log('hello');"
          );
          return;
        }
        const filePath = body.slice(0, idx).trim();
        const fileContent = body.slice(idx + 1);
        const res = await pushFileChange({
          session,
          path: filePath,
          content: fileContent,
          commitMessage: `feat: update ${filePath} via Telegram bot`,
        });
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          `✅ সফল (${res.mode === "direct" ? "Direct Push" : "PR তৈরি"} — ${res.branch})\n${res.url}`
        );
        return;
      }

      if (text.startsWith("/agent")) {
        const instruction = text.replace(/^\/agent\s*/i, "").trim();
        if (!instruction) {
          await sendTelegramMessage(
            config.telegramBotToken,
            chatId,
            "উদাহরণ: /agent একটি responsive index.html ফাইল বানাও"
          );
          return;
        }
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          "⏳ Gemini কোড লিখছে এবং GitHub-এ পুশ করছে..."
        );
        const change = await generateCodeWithAI(instruction, session.defaultRepo, config);
        const res = await pushFileChange({
          session,
          path: change.path,
          content: change.content,
          commitMessage: change.commitMessage,
          summary: change.summary,
        });
        await sendTelegramMessage(
          config.telegramBotToken,
          chatId,
          [
            "✅ সম্পন্ন!",
            `ফাইল: ${change.path}`,
            `কমিট: ${change.commitMessage}`,
            `ব্রাঞ্চ: ${res.branch}`,
            `লিংক: ${res.url}`,
          ].join("\n")
        );
        return;
      }

      await sendTelegramMessage(
        config.telegramBotToken,
        chatId,
        "কমান্ড বুঝতে পারিনি। সব কমান্ড দেখতে /help পাঠান।"
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Bot error:", message);
      await sendTelegramMessage(config.telegramBotToken, chatId, `❌ ত্রুটি: ${message}`);
    }
  })();

  return c.json({ ok: true });
});

serve({ fetch: app.fetch, port: config.port, hostname: "0.0.0.0" }, (info) => {
  console.log(`Server listening on http://0.0.0.0:${info.port}`);
});
