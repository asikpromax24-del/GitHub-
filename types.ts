export interface AppConfig {
  port: number;
  publicUrl?: string;
  telegramBotToken: string;
  telegramWebhookSecret?: string;
  githubClientId: string;
  githubClientSecret: string;
  encryptionKey: string;
  aiProvider: string;
  aiModel: string;
  aiApiKey?: string;
  aiBaseUrl?: string;
  directPush: boolean;
}

export interface UserSession {
  telegramId: number;
  githubLogin: string;
  encryptedToken: string;
  defaultRepo?: string;
  connectedAt: string;
}

export interface GeneratedCodeChange {
  path: string;
  content: string;
  commitMessage: string;
  summary?: string;
}

export function loadConfig(): AppConfig {
  return {
    port: Number(process.env.PORT || 3000),
    publicUrl: process.env.PUBLIC_URL?.replace(/\/+$/, ""),
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || "",
    telegramWebhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || undefined,
    githubClientId: process.env.GITHUB_CLIENT_ID || "",
    githubClientSecret: process.env.GITHUB_CLIENT_SECRET || "",
    encryptionKey: process.env.ENCRYPTION_KEY || "dev-fallback-change-me-in-render",
    aiProvider: (process.env.AI_PROVIDER || "gemini").toLowerCase(),
    aiModel: process.env.AI_MODEL || "gemini-2.5-flash",
    aiApiKey: process.env.AI_API_KEY || process.env.GEMINI_API_KEY || undefined,
    aiBaseUrl: process.env.AI_BASE_URL || undefined,
    directPush: process.env.DIRECT_PUSH === "true",
  };
}
