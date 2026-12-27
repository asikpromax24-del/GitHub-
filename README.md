# GitHub Telegram Gemini Coding Agent (Render Edition)

Render.com-এ টেস্টিং ও দ্রুত হোস্টিংয়ের জন্য তৈরি Node.js + TypeScript + Hono প্রোজেক্ট। কোনো Cloudflare বা KV সেটআপ ছাড়াই সরাসরি Deploy করতে পারবেন।

## ২ মিনিটে Render-এ ডিপ্লয় করার নিয়ম

### ১. GitHub-এ কোড তুলুন
এই ফোল্ডারের সব ফাইল আপনার নতুন একটি GitHub রিপোজিটরিতে পুশ করুন।

### ২. Render-এ Web Service তৈরি করুন
1. [render.com](https://render.com)-এ লগইন করে **New → Web Service** সিলেক্ট করুন।
2. আপনার রিপোজিটরিটি কানেক্ট করুন।
3. **Runtime:** Node
4. **Build Command:** `npm install && npm run build`
5. **Start Command:** `npm start`
6. **Plan:** Free

### ৩. Environment Variables বসান
Render ড্যাশবোর্ডের **Environment** ট্যাবে নিচের ভেরিয়েবলগুলো যোগ করুন:
- `TELEGRAM_BOT_TOKEN` — @BotFather থেকে পাওয়া টোকেন
- `GITHUB_CLIENT_ID` — GitHub OAuth App-এর Client ID
- `GITHUB_CLIENT_SECRET` — GitHub OAuth App-এর Client Secret
- `AI_API_KEY` — Google AI Studio থেকে নেওয়া আপনার **Gemini API Key**
- `ENCRYPTION_KEY` — যেকোনো লম্বা র‍্যান্ডম স্ট্রিং (টোকেন এনক্রিপ্ট করার জন্য)
- `TELEGRAM_WEBHOOK_SECRET` — যেকোনো র‍্যান্ডম স্ট্রিং
- `AI_PROVIDER` — `gemini` (ডিফল্ট)
- `AI_MODEL` — `gemini-2.5-flash` (ডিফল্ট)
- `DIRECT_PUSH` — `false` (নতুন ব্রাঞ্চ + PR করবে) অথবা `true` (সরাসরি ডিফল্ট ব্রাঞ্চে পুশ করবে)

Deploy হয়ে গেলে আপনার একটি URL পাবেন, যেমন: `https://your-bot.onrender.com`

### ৪. GitHub OAuth App সেটআপ
GitHub Settings → Developer settings → OAuth Apps → **New OAuth App**:
- **Homepage URL:** `https://your-bot.onrender.com`
- **Authorization callback URL:** `https://your-bot.onrender.com/auth/github/callback`

### ৫. এক ক্লিকে Telegram Webhook সেট করুন
ব্রাউজারে শুধু এই লিংকটি ওপেন করুন:
```text
https://your-bot.onrender.com/setup-webhook
```
`{"ok": true}` দেখালেই Webhook সেট হয়ে যাবে!

### ৬. Telegram-এ টেস্ট করুন
1. `/connect` → GitHub অথরাইজ করুন
2. `/repo owner/repo-name` → টার্গেট রিপোজিটরি সেট করুন
3. `/agent একটি responsive index.html ফাইল তৈরি করো`
4. অথবা সরাসরি: `/write hello.js\nconsole.log("hi");`

> **নোট:** Render-এর Free Tier ১৫ মিনিট ইনঅ্যাক্টিভ থাকলে ঘুমিয়ে যায় এবং রিডিপ্লয় করলে `data/sessions.json` রিসেট হয়—সেক্ষেত্রে শুধু আবার `/connect` করে নিলেই হবে।
