// Cloudflare Worker — REST API + WebSocket gateway for the chat app.
// Bindings: DB (D1), MEDIA (R2), CHAT_ROOM (Durable Object)

import { hashPassword, verifyPassword, signJwt, verifyJwt, randomId } from "./auth.js";
import { sendPush } from "./push.js";
export { ChatRoom } from "./chat-room.js";

const TOKEN_TTL = 60 * 60 * 24 * 30; // 30 days
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let allow = "*";
  if (!allowed.includes("*")) {
    allow = allowed.includes(origin) ? origin : allowed[0] || "";
  }
  const headers = {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (allow !== "*") headers["Access-Control-Allow-Credentials"] = "true";
  return headers;
}

function jsonResponse(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", ...cors },
  });
}

function errorResponse(message, status, cors, extra) {
  return jsonResponse({ error: message, ...(extra || {}) }, status, cors);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function jwtSecret(env) {
  return env.JWT_SECRET || "dev-secret-change-me";
}

function bearerToken(request) {
  const h = request.headers.get("Authorization") || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    about: row.about || "",
    avatarUrl: row.avatar_url || null,
    phone: row.phone || null,
    createdAt: row.created_at,
    lastSeen: row.last_seen || null,
  };
}

function serializeMessage(row) {
  if (!row) return null;
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    type: row.type,
    body: row.body,
    mediaKey: row.media_key || null,
    mediaUrl: row.media_key ? `/api/media/${row.media_key}` : null,
    createdAt: row.created_at,
    editedAt: row.edited_at || null,
    deletedAt: row.deleted_at || null,
  };
}

async function isMember(env, conversationId, userId) {
  const row = await env.DB.prepare(
    "SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?"
  )
    .bind(conversationId, userId)
    .first();
  return !!row;
}

async function broadcastToRoom(env, conversationId, payload) {
  try {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(conversationId));
    await stub.fetch("https://chat-room/broadcast", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error("broadcast failed", err);
  }
}

async function loadConversation(env, id) {
  const c = await env.DB.prepare("SELECT * FROM conversations WHERE id = ?").bind(id).first();
  if (!c) return null;
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.username, u.display_name, u.avatar_url, u.last_seen, cm.role, cm.last_read_at
       FROM conversation_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.conversation_id = ?`
  )
    .bind(id)
    .all();

  return {
    id: c.id,
    type: c.type,
    title: c.title,
    avatarUrl: c.avatar_url || null,
    createdBy: c.created_by,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    members: (results || []).map((m) => ({
      id: m.id,
      username: m.username,
      displayName: m.display_name,
      avatarUrl: m.avatar_url || null,
      lastSeen: m.last_seen || null,
      role: m.role,
      lastReadAt: m.last_read_at,
    })),
  };
}

/* ------------------------------------------------------------------ */
/* handlers                                                            */
/* ------------------------------------------------------------------ */

async function health(ctx) {
  return jsonResponse({ ok: true, service: "chat-backend", time: Date.now() }, 200, ctx.cors);
}

async function register(ctx) {
  const { env, cors } = ctx;
  const body = await readJson(ctx.request);
  const username = String(body.username || "").trim().toLowerCase();
  const password = String(body.password || "");
  const displayName = String(body.displayName || username).trim().slice(0, 60) || username;

  if (!/^[a-z0-9_]{3,32}$/.test(username)) {
    return errorResponse("Username: 3-32 chars, lowercase a-z, 0-9 or _ only", 400, cors);
  }
  if (password.length < 8) {
    return errorResponse("Password must be at least 8 characters", 400, cors);
  }

  const id = randomId("usr");
  const now = Date.now();
  const passwordHash = await hashPassword(password);

  try {
    await env.DB.prepare(
      `INSERT INTO users (id, username, phone, email, display_name, about, password_hash, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?, ?)`
    )
      .bind(
        id,
        username,
        body.phone ? String(body.phone) : null,
        body.email ? String(body.email) : null,
        displayName,
        passwordHash,
        now
      )
      .run();
  } catch (err) {
    console.error("register failed", err);
    return errorResponse("Username, phone or email already taken", 409, cors);
  }

  const token = await signJwt({ sub: id, username }, jwtSecret(env), TOKEN_TTL);
  const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
  return jsonResponse({ token, user: publicUser(row) }, 201, cors);
}

async function login(ctx) {
  const { env, cors } = ctx;
  const body = await readJson(ctx.request);
  const identifier = String(body.identifier || body.username || "").trim().toLowerCase();
  const password = String(body.password || "");

  if (!identifier || !password) return errorResponse("identifier and password required", 400, cors);

  const row = await env.DB.prepare(
    "SELECT * FROM users WHERE username = ? OR phone = ? OR email = ?"
  )
    .bind(identifier, identifier, identifier)
    .first();

  if (!row) return errorResponse("Invalid credentials", 401, cors);
  const ok = await verifyPassword(password, row.password_hash);
  if (!ok) return errorResponse("Invalid credentials", 401, cors);

  await env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(Date.now(), row.id).run();
  const token = await signJwt({ sub: row.id, username: row.username }, jwtSecret(env), TOKEN_TTL);
  return jsonResponse({ token, user: publicUser(row) }, 200, cors);
}

async function getMe(ctx) {
  const row = await ctx.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ctx.user.sub).first();
  if (!row) return errorResponse("User not found", 404, ctx.cors);
  return jsonResponse({ user: publicUser(row) }, 200, ctx.cors);
}

async function updateMe(ctx) {
  const body = await readJson(ctx.request);
  const fields = [];
  const values = [];

  if (body.displayName !== undefined) {
    fields.push("display_name = ?");
    values.push(String(body.displayName).trim().slice(0, 60));
  }
  if (body.about !== undefined) {
    fields.push("about = ?");
    values.push(String(body.about).slice(0, 200));
  }
  if (body.avatarUrl !== undefined) {
    fields.push("avatar_url = ?");
    values.push(body.avatarUrl ? String(body.avatarUrl) : null);
  }
  if (!fields.length) return errorResponse("Nothing to update", 400, ctx.cors);

  values.push(ctx.user.sub);
  await ctx.env.DB.prepare(`UPDATE users SET ${fields.join(", ")} WHERE id = ?`)
    .bind(...values)
    .run();

  const row = await ctx.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(ctx.user.sub).first();
  return jsonResponse({ user: publicUser(row) }, 200, ctx.cors);
}

async function searchUsers(ctx) {
  const q = String(ctx.url.searchParams.get("q") || "").trim().toLowerCase();
  if (q.length < 2) return jsonResponse({ users: [] }, 200, ctx.cors);
  const like = `%${q}%`;
  const { results } = await ctx.env.DB.prepare(
    `SELECT * FROM users
      WHERE id != ? AND (username LIKE ? OR LOWER(display_name) LIKE ? OR phone = ?)
      ORDER BY username LIMIT 20`
  )
    .bind(ctx.user.sub, like, like, q)
    .all();
  return jsonResponse({ users: (results || []).map(publicUser) }, 200, ctx.cors);
}

async function listConversations(ctx) {
  const me = ctx.user.sub;
  const { results: convs } = await ctx.env.DB.prepare(
    `SELECT c.id, c.type, c.title, c.avatar_url, c.created_by, c.created_at, c.updated_at, cm.last_read_at
       FROM conversations c
       JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = ?
      ORDER BY c.updated_at DESC LIMIT 100`
  )
    .bind(me)
    .all();

  if (!convs || !convs.length) return jsonResponse({ conversations: [] }, 200, ctx.cors);

  const ids = convs.map((c) => c.id);
  const ph = ids.map(() => "?").join(",");

  const { results: members } = await ctx.env.DB.prepare(
    `SELECT cm.conversation_id, u.id, u.username, u.display_name, u.avatar_url, u.last_seen
       FROM conversation_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.conversation_id IN (${ph})`
  )
    .bind(...ids)
    .all();

  const { results: lastMsgs } = await ctx.env.DB.prepare(
    `SELECT * FROM (
       SELECT m.*, ROW_NUMBER() OVER (PARTITION BY m.conversation_id ORDER BY m.created_at DESC) AS rn
         FROM messages m WHERE m.conversation_id IN (${ph})
     ) WHERE rn = 1`
  )
    .bind(...ids)
    .all();

  const { results: unread } = await ctx.env.DB.prepare(
    `SELECT m.conversation_id AS cid, COUNT(*) AS cnt
       FROM messages m
       JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
      WHERE m.sender_id != ? AND m.created_at > cm.last_read_at
      GROUP BY m.conversation_id`
  )
    .bind(me, me)
    .all();

  const memberMap = {};
  for (const m of members || []) {
    (memberMap[m.conversation_id] = memberMap[m.conversation_id] || []).push({
      id: m.id,
      username: m.username,
      displayName: m.display_name,
      avatarUrl: m.avatar_url || null,
      lastSeen: m.last_seen || null,
    });
  }
  const lastMap = {};
  for (const m of lastMsgs || []) lastMap[m.conversation_id] = serializeMessage(m);
  const unreadMap = {};
  for (const r of unread || []) unreadMap[r.cid] = r.cnt;

  const conversations = convs.map((c) => ({
    id: c.id,
    type: c.type,
    title: c.title,
    avatarUrl: c.avatar_url || null,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
    members: memberMap[c.id] || [],
    lastMessage: lastMap[c.id] || null,
    unreadCount: unreadMap[c.id] || 0,
    lastReadAt: c.last_read_at,
  }));

  return jsonResponse({ conversations }, 200, ctx.cors);
}

async function createConversation(ctx) {
  const { env, cors } = ctx;
  const body = await readJson(ctx.request);
  const me = ctx.user.sub;
  const type = body.type === "group" ? "group" : "direct";
  const rawMembers = Array.isArray(body.memberIds) ? body.memberIds.map(String) : [];
  const others = Array.from(new Set(rawMembers.filter((id) => id !== me)));

  if (!others.length) return errorResponse("memberIds required", 400, cors);
  if (type === "direct" && others.length !== 1) {
    return errorResponse("Direct chat needs exactly one other member", 400, cors);
  }

  const ph = others.map(() => "?").join(",");
  const { results: found } = await env.DB.prepare(`SELECT id FROM users WHERE id IN (${ph})`)
    .bind(...others)
    .all();
  if ((found || []).length !== others.length) {
    return errorResponse("One or more users not found", 404, cors);
  }

  if (type === "direct") {
    const existing = await env.DB.prepare(
      `SELECT c.id FROM conversations c
         JOIN conversation_members a ON a.conversation_id = c.id AND a.user_id = ?
         JOIN conversation_members b ON b.conversation_id = c.id AND b.user_id = ?
        WHERE c.type = 'direct' LIMIT 1`
    )
      .bind(me, others[0])
      .first();
    if (existing) {
      return jsonResponse({ conversation: await loadConversation(env, existing.id), created: false }, 200, cors);
    }
  }

  const id = randomId("cnv");
  const now = Date.now();
  const title = type === "group" ? String(body.title || "New group").slice(0, 80) : null;

  const statements = [
    env.DB.prepare(
      "INSERT INTO conversations (id, type, title, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(id, type, title, me, now, now),
  ];
  for (const uid of [me, ...others]) {
    statements.push(
      env.DB.prepare(
        "INSERT INTO conversation_members (conversation_id, user_id, role, joined_at, last_read_at) VALUES (?, ?, ?, ?, 0)"
      ).bind(id, uid, uid === me ? "owner" : "member", now)
    );
  }
  await env.DB.batch(statements);

  const conversation = await loadConversation(env, id);
  return jsonResponse({ conversation, created: true }, 201, cors);
}

async function getConversation(ctx) {
  const conversation = await loadConversation(ctx.env, ctx.params.id);
  if (!conversation) return errorResponse("Conversation not found", 404, ctx.cors);
  if (!conversation.members.some((m) => m.id === ctx.user.sub)) {
    return errorResponse("Not a member of this conversation", 403, ctx.cors);
  }
  return jsonResponse({ conversation }, 200, ctx.cors);
}

async function getMessages(ctx) {
  const id = ctx.params.id;
  if (!(await isMember(ctx.env, id, ctx.user.sub))) {
    return errorResponse("Not a member of this conversation", 403, ctx.cors);
  }
  const limit = Math.min(Math.max(Number(ctx.url.searchParams.get("limit")) || 50, 1), 100);
  const before = Number(ctx.url.searchParams.get("before")) || Date.now() + 1;

  const { results } = await ctx.env.DB.prepare(
    "SELECT * FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?"
  )
    .bind(id, before, limit)
    .all();

  const messages = (results || []).map(serializeMessage).reverse();
  return jsonResponse({ messages }, 200, ctx.cors);
}

async function sendMessage(ctx) {
  const { env, cors } = ctx;
  const body = await readJson(ctx.request);
  const conversationId = String(body.conversationId || ctx.params.id || "");
  if (!conversationId) return errorResponse("conversationId required", 400, cors);

  if (!(await isMember(env, conversationId, ctx.user.sub))) {
    return errorResponse("Not a member of this conversation", 403, cors);
  }

  const type = ["text", "sticker", "image", "file", "audio", "video"].includes(body.type) ? body.type : "text";
  const text = body.body == null ? null : String(body.body).slice(0, 8000);
  const mediaKey = body.mediaKey ? String(body.mediaKey) : null;

  if ((type === "text" || type === "sticker") && !text) return errorResponse("body required for text message", 400, cors);
  if (type !== "text" && type !== "sticker" && !mediaKey) return errorResponse("mediaKey required for media message", 400, cors);

  const id = randomId("msg");
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO messages (id, conversation_id, sender_id, type, body, media_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(id, conversationId, ctx.user.sub, type, text, mediaKey, now),
    env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now, conversationId),
    env.DB.prepare(
      "UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?"
    ).bind(now, conversationId, ctx.user.sub),
  ]);

  const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first();
  const message = serializeMessage(row);
  await broadcastToRoom(env, conversationId, { type: "message", message });

  const sender = await env.DB.prepare("SELECT display_name FROM users WHERE id = ?").bind(ctx.user.sub).first();
  await pushToMembers(env, conversationId, ctx.user.sub, {
    title: (sender && sender.display_name) || "New message",
    body: type === "text" || type === "sticker" ? String(text || "").slice(0, 120) : "Sent a " + type,
    conversationId,
    messageId: id,
  });

  return jsonResponse({ message }, 201, cors);
}

async function markRead(ctx) {
  const id = ctx.params.id;
  if (!(await isMember(ctx.env, id, ctx.user.sub))) {
    return errorResponse("Not a member of this conversation", 403, ctx.cors);
  }
  const now = Date.now();
  await ctx.env.DB.prepare(
    "UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?"
  )
    .bind(now, id, ctx.user.sub)
    .run();
  await broadcastToRoom(ctx.env, id, {
    type: "read",
    conversationId: id,
    userId: ctx.user.sub,
    lastReadAt: now,
  });
  return jsonResponse({ ok: true, lastReadAt: now }, 200, ctx.cors);
}

async function pushToMembers(env, conversationId, senderId, payload) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?"
    ).bind(conversationId, senderId).all();
    const ids = (results || []).map((r) => r.user_id);
    if (!ids.length) return;

    const ph = ids.map(() => "?").join(",");
    const { results: subs } = await env.DB.prepare(
      `SELECT user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id IN (${ph})`
    ).bind(...ids).all();

    for (const sub of subs || []) {
      const status = await sendPush(env, sub, payload);
      if (status === 404 || status === 410) {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").bind(sub.endpoint).run();
      }
    }
  } catch (err) {
    console.error("pushToMembers failed", err);
  }
}

async function pushKey(ctx) {
  return jsonResponse({ key: ctx.env.VAPID_PUBLIC_KEY || "" }, 200, ctx.cors);
}

async function pushSubscribe(ctx) {
  const body = await readJson(ctx.request);
  const sub = body.subscription || body;
  if (!sub || !sub.endpoint) return errorResponse("endpoint required", 400, ctx.cors);

  await ctx.env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS push_subscriptions (user_id TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT, auth TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, endpoint))"
  ).run();

  await ctx.env.DB.prepare(
    "INSERT OR REPLACE INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)"
  )
    .bind(ctx.user.sub, String(sub.endpoint), (sub.keys && sub.keys.p256dh) || null, (sub.keys && sub.keys.auth) || null, Date.now())
    .run();

  return jsonResponse({ ok: true }, 200, ctx.cors);
}

async function pushUnsubscribe(ctx) {
  const body = await readJson(ctx.request);
  const endpoint = String((body.subscription && body.subscription.endpoint) || body.endpoint || "");
  if (!endpoint) return errorResponse("endpoint required", 400, ctx.cors);
  await ctx.env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
    .bind(ctx.user.sub, endpoint)
    .run();
  return jsonResponse({ ok: true }, 200, ctx.cors);
}

async function uploadFile(ctx) {
  const { env, cors } = ctx;
  let form;
  try {
    form = await ctx.request.formData();
  } catch {
    return errorResponse("Expected multipart/form-data", 400, cors);
  }

  const file = form.get("file");
  if (!file || typeof file === "string") return errorResponse("file field required", 400, cors);
  if (file.size > MAX_UPLOAD_BYTES) {
    return errorResponse("File too large (max 25MB)", 413, cors);
  }

  const name = file.name || "";
  const rawExt = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const ext = rawExt.replace(/[^a-z0-9]/g, "").slice(0, 8);
  const key = `${ctx.user.sub}/${randomId()}${ext ? "." + ext : ""}`;

  await env.MEDIA.put(key, await file.arrayBuffer(), {
    metadata: { contentType: file.type || "application/octet-stream", uploadedBy: ctx.user.sub },
  });

  return jsonResponse(
    { key, url: `/api/media/${key}`, size: file.size, contentType: file.type || "application/octet-stream" },
    201,
    cors
  );
}

async function getMedia(ctx) {
  const key = ctx.params.key;
  const { value, metadata } = await ctx.env.MEDIA.getWithMetadata(key, "arrayBuffer");
  if (!value) return new Response("Not found", { status: 404, headers: ctx.cors });

  const headers = new Headers(ctx.cors);
  headers.set("content-type", (metadata && metadata.contentType) || "application/octet-stream");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  return new Response(value, { headers });
}

async function handleWebSocket(request, env, url, cors) {
  const token = url.searchParams.get("token") || bearerToken(request);
  const conversationId = url.searchParams.get("conversationId");
  if (!token || !conversationId) {
    return errorResponse("token and conversationId query params required", 400, cors);
  }

  const payload = await verifyJwt(token, jwtSecret(env));
  if (!payload) return errorResponse("Invalid or expired token", 401, cors);
  if (!(await isMember(env, conversationId, payload.sub))) {
    return errorResponse("Not a member of this conversation", 403, cors);
  }

  const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(conversationId));
  const doUrl = new URL("https://chat-room/ws");
  doUrl.searchParams.set("userId", payload.sub);
  return stub.fetch(new Request(doUrl.toString(), request));
}

/* ------------------------------------------------------------------ */
/* router                                                              */
/* ------------------------------------------------------------------ */

const routes = [
  { method: "GET", pattern: "/api/health", handler: health, auth: false },
  { method: "POST", pattern: "/api/auth/register", handler: register, auth: false },
  { method: "POST", pattern: "/api/auth/login", handler: login, auth: false },
  { method: "GET", pattern: "/api/me", handler: getMe },
  { method: "PATCH", pattern: "/api/me", handler: updateMe },
  { method: "GET", pattern: "/api/users/search", handler: searchUsers },
  { method: "GET", pattern: "/api/conversations", handler: listConversations },
  { method: "POST", pattern: "/api/conversations", handler: createConversation },
  { method: "GET", pattern: "/api/conversations/:id", handler: getConversation },
  { method: "GET", pattern: "/api/conversations/:id/messages", handler: getMessages },
  { method: "POST", pattern: "/api/conversations/:id/messages", handler: sendMessage },
  { method: "POST", pattern: "/api/conversations/:id/read", handler: markRead },
  { method: "POST", pattern: "/api/messages", handler: sendMessage },
  { method: "GET", pattern: "/api/push/key", handler: pushKey, auth: false },
  { method: "POST", pattern: "/api/push/subscribe", handler: pushSubscribe },
  { method: "POST", pattern: "/api/push/unsubscribe", handler: pushUnsubscribe },
  { method: "POST", pattern: "/api/upload", handler: uploadFile },
  { method: "GET", pattern: "/api/media/*", handler: getMedia, auth: false },
].map((r) => ({ ...r, auth: r.auth !== false, parts: r.pattern.split("/").filter(Boolean) }));

function matchRoute(method, pathname) {
  const segs = pathname.split("/").filter(Boolean);
  for (const route of routes) {
    if (route.method !== method) continue;
    const p = route.parts;
    const wildcard = p[p.length - 1] === "*";
    if (wildcard ? segs.length < p.length : segs.length !== p.length) continue;

    const params = {};
    let ok = true;
    for (let i = 0; i < p.length; i++) {
      const part = p[i];
      if (part === "*") {
        params.key = segs.slice(i).join("/");
        break;
      }
      if (part.startsWith(":")) {
        params[part.slice(1)] = decodeURIComponent(segs[i]);
      } else if (part !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    try {
      if (url.pathname === "/api/ws") return await handleWebSocket(request, env, url, cors);

      const match = matchRoute(request.method, url.pathname);
      if (!match) return errorResponse("Not found", 404, cors);

      const ctx = { request, env, url, params: match.params, cors, user: null };

      if (match.route.auth) {
        const token = bearerToken(request);
        if (!token) return errorResponse("Missing Authorization bearer token", 401, cors);
        const payload = await verifyJwt(token, jwtSecret(env));
        if (!payload) return errorResponse("Invalid or expired token", 401, cors);
        ctx.user = payload;
      }

      return await match.route.handler(ctx);
    } catch (err) {
      console.error("unhandled error", err);
      return errorResponse("Internal server error", 500, cors);
    }
  },
};
