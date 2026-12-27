import fs from "node:fs";
import path from "node:path";
import type { UserSession } from "./types.js";

const DATA_FILE = path.resolve(process.cwd(), "data", "sessions.json");

const oauthStates = new Map<string, { telegramId: number; expiresAt: number }>();
const sessions = new Map<number, UserSession>();

function loadSessionsFromDisk(): void {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const parsed = JSON.parse(raw) as Record<string, UserSession>;
    for (const [k, v] of Object.entries(parsed)) {
      sessions.set(Number(k), v);
    }
  } catch (err) {
    console.warn("Could not load sessions from disk, starting fresh:", err);
  }
}

function saveSessionsToDisk(): void {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const obj: Record<string, UserSession> = {};
    for (const [k, v] of sessions.entries()) {
      obj[String(k)] = v;
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(obj, null, 2), "utf8");
  } catch (err) {
    console.warn("Could not persist sessions to disk:", err);
  }
}

loadSessionsFromDisk();

export function saveOAuthState(state: string, telegramId: number, ttlMs = 10 * 60 * 1000): void {
  oauthStates.set(state, { telegramId, expiresAt: Date.now() + ttlMs });
}

export function consumeOAuthState(state: string): number | null {
  const entry = oauthStates.get(state);
  if (!entry) return null;
  oauthStates.delete(state);
  if (Date.now() > entry.expiresAt) return null;
  return entry.telegramId;
}

export function getUserSession(telegramId: number): UserSession | null {
  return sessions.get(telegramId) ?? null;
}

export function saveUserSession(session: UserSession): void {
  sessions.set(session.telegramId, session);
  saveSessionsToDisk();
}

export function deleteUserSession(telegramId: number): void {
  sessions.delete(telegramId);
  saveSessionsToDisk();
}
