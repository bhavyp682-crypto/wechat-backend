# Chat Backend (Cloudflare Workers)

Realtime chat backend — auth, direct/group conversations, messages, media upload and
WebSocket delivery. Runs entirely on Cloudflare's free-friendly stack.

| Layer | Service | Kaam |
|---|---|---|
| Compute | Cloudflare Workers | REST API + WebSocket gateway |
| Database | Cloudflare D1 (SQLite) | users, conversations, messages |
| Files | Cloudflare R2 | photos, videos, documents |
| Realtime | Durable Objects | live message + typing + presence |

No npm runtime dependencies. Only `wrangler` (dev dependency) is needed.

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/health` | – | Health check |
| POST | `/api/auth/register` | – | `{username, password, displayName?, phone?, email?}` |
| POST | `/api/auth/login` | – | `{identifier, password}` → `{token, user}` |
| GET | `/api/me` | ✓ | Current user |
| PATCH | `/api/me` | ✓ | `{displayName?, about?, avatarUrl?}` |
| GET | `/api/users/search?q=` | ✓ | Find users by username / name / phone |
| GET | `/api/conversations` | ✓ | Chat list with last message + unread count |
| POST | `/api/conversations` | ✓ | `{type: "direct"\|"group", memberIds: [], title?}` |
| GET | `/api/conversations/:id` | ✓ | Conversation + members |
| GET | `/api/conversations/:id/messages?before=&limit=` | ✓ | Paginated history |
| POST | `/api/conversations/:id/messages` | ✓ | Send message |
| POST | `/api/messages` | ✓ | Send message (`{conversationId, type, body?, mediaKey?}`) |
| POST | `/api/conversations/:id/read` | ✓ | Mark read (unread count reset) |
| POST | `/api/upload` | ✓ | multipart `file` → `{key, url}` (max 25 MB) |
| GET | `/api/media/:key` | – | Download / display a file |
| GET | `/api/ws?conversationId=&token=` | ✓ | WebSocket (upgrade) |

Full request/response shapes: [`docs/API.md`](docs/API.md)

## Deploy — step by step

### 1. Install

```bash
npm install
npx wrangler login
```

### 2. D1 database banao

```bash
npx wrangler d1 create chat-db
```

Output me `database_id` milega. Use `wrangler.toml` me `REPLACE_WITH_YOUR_D1_DATABASE_ID`
ki jagah paste karo.

### 3. R2 bucket banao

```bash
npx wrangler r2 bucket create chat-media
```

### 4. Tables banao

```bash
npx wrangler d1 execute chat-db --remote --file=./schema.sql
```

### 5. JWT secret set karo

```bash
openssl rand -base64 48   # ek random string copy karo
npx wrangler secret put JWT_SECRET
```

### 6. Deploy

```bash
npx wrangler deploy
```

Terminal me URL milega, jaise `https://chat-backend.<subdomain>.workers.dev`.
Yehi URL aapke frontend me `API_BASE` banega.

### 7. CORS lock karo (production)

`wrangler.toml` me:

```toml
[vars]
ALLOWED_ORIGINS = "https://yourdomain.com,https://www.yourdomain.com"
```

Phir dobara `npx wrangler deploy`.

## Local development

```bash
npm run db:init:local     # local D1 tables
echo 'JWT_SECRET="local-dev-secret"' > .dev.vars
npm run dev               # http://localhost:8787
```

Demo client kholne ke liye `web/index.html` browser me kholo aur Worker URL daalo
(local ke liye `http://localhost:8787`).

## Frontend integration

1. Login/register se `token` lo, use localStorage me rakho.
2. Har request me header: `Authorization: Bearer <token>`.
3. Chat screen pe WebSocket kholo:
   `wss://<worker>/api/ws?conversationId=<id>&token=<token>`
4. Incoming events:
   - `{type:"message", message}` — naya message
   - `{type:"typing", userId, isTyping}` — typing indicator
   - `{type:"presence", userId, online}` — online/offline
   - `{type:"read", userId, lastReadAt}` — read receipt
   - `{type:"ready", userId, online:[]}` — connection ready

Working example: [`web/index.html`](web/index.html).

## Security notes

- Passwords: PBKDF2-SHA256, 100,000 iterations, per-user random salt.
- Tokens: HS256 JWT, 30 day expiry, signed with `JWT_SECRET`.
- Media: R2 keys are random UUIDs; `/api/media/:key` is public (unguessable URL model).
  Agar private media chahiye to `getMedia` me token check add kar do.
- Rate limiting is **not** included — production me Cloudflare WAF rate-limiting rule
  lagao `/api/auth/*` aur `/api/messages` pe.

## Scale / cost

- D1 free tier: 5 GB storage, 5M rows read/day — chhote app ke liye kaafi.
- R2 free tier: 10 GB storage, no egress fees.
- Durable Objects: free plan pe SQLite-backed DO available hai; zyada traffic pe
  Workers Paid ($5/month) lena better hai.
- `PBKDF2` ki 100k iterations free plan ke 10 ms CPU limit ko touch kar sakti hain.
  Free plan pe problem aaye to `src/index.js` me `hashPassword(password, 25000)` kar do.

## License

MIT
