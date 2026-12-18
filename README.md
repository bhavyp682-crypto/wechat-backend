# WE CHAT

Realtime chat app — single-file frontend + Cloudflare Workers backend.

| Folder | Kya hai |
|---|---|
| `index.html` | Poora app (UI + bridge code) — ek hi file |
| `manifest.json`, `sw.js`, `icon-*.png` | PWA — phone pe "Install app" ke liye |
| `backend/` | Cloudflare Worker API (D1 + R2 + Durable Objects) |

## 1. Backend deploy karo

```bash
cd backend
npm install
npx wrangler login
npx wrangler d1 create chat-db          # database_id ko wrangler.toml me paste karo
npx wrangler r2 bucket create chat-media
npx wrangler d1 execute chat-db --remote --file=./schema.sql
npx wrangler secret put JWT_SECRET      # koi lamba random string
npx wrangler deploy
```

Deploy ke baad URL milega: `https://chat-backend.<subdomain>.workers.dev`

## 2. App me URL daalo

`index.html` me ye line dhoondo aur apna Worker URL daalo:

```js
let WC_API = localStorage.getItem('wc_api') || 'https://chat-backend.bhavy.workers.dev';
```

Ya browser console me:

```js
localStorage.setItem('wc_api', 'https://chat-backend.<subdomain>.workers.dev')
```

## 3. App host karo

Cloudflare Pages (free):

```bash
npx wrangler pages deploy . --project-name=wechat
```

Ya GitHub pe push karke Pages se connect kar do — har push pe auto deploy ho jayega.
Link milega: `https://wechat.pages.dev` — yehi link logon ko bhejna.

## 4. PWA install

Phone pe link kholo → browser menu → **Add to Home screen**. App icon lag jayega
aur fullscreen khulega.

## Features

- Phone number + password se login / signup
- Real accounts, real messages — doosre phone pe live pahunchte hain
- Chat list, unread count, message history
- Photo / video / document upload (25 MB tak)
- Online presence, typing indicator, read receipt
- PWA — phone pe install ho jata hai

## Backend API

Poora reference: [`backend/docs/API.md`](backend/docs/API.md)

## License

MIT
