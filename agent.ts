import type { AppConfig, GeneratedCodeChange } from "./types.js";

const SYSTEM_PROMPT = `You are a coding agent that creates or updates one file in a GitHub repository.
Respond ONLY with valid JSON matching this schema (no markdown fences, no extra prose):
{
  "path": "relative/path/to/file.ext",
  "content": "full file content",
  "commitMessage": "short conventional commit message",
  "summary": "1-sentence summary of the change"
}`;

function parseJsonChange(raw: string): GeneratedCodeChange {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const parsed = JSON.parse(cleaned) as Partial<GeneratedCodeChange>;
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

export async function generateCodeWithAI(
  instruction: string,
  repo: string,
  config: AppConfig
): Promise<GeneratedCodeChange> {
  if (!config.aiApiKey) {
    throw new Error(
      "AI_API_KEY (বা GEMINI_API_KEY) সেট করা নেই। Render ড্যাশবোর্ডের Environment ট্যাবে বসিয়ে দিন।"
    );
  }

  const userPrompt = `Target repository: ${repo}\nTask:\n${instruction}`;

  if (config.aiProvider === "gemini") {
    const model = config.aiModel || "gemini-2.5-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${config.aiApiKey}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });
    if (!res.ok) {
      throw new Error(`Gemini API error: ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error("Gemini returned empty response");
    return parseJsonChange(text);
  }

  const baseUrl = (config.aiBaseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = config.aiModel || "gpt-4o-mini";
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.aiApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt },
      ],
      response_format: { type: "json_object" },
    }),
  });
  if (!res.ok) {
    throw new Error(`AI API error: ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error("AI provider returned empty response");
  return parseJsonChange(text);
}
