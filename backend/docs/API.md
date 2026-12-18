# API Reference

Base URL: `https://<your-worker>.workers.dev`

All request and response bodies are JSON unless stated otherwise.
Authenticated routes need the header:

```
Authorization: Bearer <token>
```

Errors always look like:

```json
{ "error": "Human readable message" }
```

Status codes: `400` bad request, `401` missing/invalid token, `403` not a member,
`404` not found, `409` duplicate, `413` too large, `500` server error.

---

## Auth

### POST /api/auth/register

```json
{ "username": "bhavy", "password": "secret123", "displayName": "Bhavy Patel", "phone": "9876543210" }
```

Rules: `username` 3–32 chars, lowercase `a-z`, `0-9`, `_`; password min 8 chars.

Response `201`:

```json
{
  "token": "eyJhbGciOi...",
  "user": { "id": "usr_...", "username": "bhavy", "displayName": "Bhavy Patel", "about": "", "avatarUrl": null, "phone": "9876543210", "createdAt": 1734500000000, "lastSeen": null }
}
```

### POST /api/auth/login

```json
{ "identifier": "bhavy", "password": "secret123" }
```

`identifier` can be username, phone or email. Response `200` is the same shape as register.

### GET /api/me

```json
{ "user": { "...": "..." } }
```

### PATCH /api/me

```json
{ "displayName": "Bhavy", "about": "Hey there!", "avatarUrl": "/api/media/usr_x/abc.jpg" }
```

---

## Users

### GET /api/users/search?q=pat

Minimum 2 characters. Returns up to 20 users.

```json
{ "users": [ { "id": "usr_...", "username": "patel", "displayName": "Patel", "avatarUrl": null, "lastSeen": 1734500000000 } ] }
```

---

## Conversations

### GET /api/conversations

```json
{
  "conversations": [
    {
      "id": "cnv_...",
      "type": "direct",
      "title": null,
      "avatarUrl": null,
      "createdAt": 1734500000000,
      "updatedAt": 1734500500000,
      "members": [ { "id": "usr_...", "username": "patel", "displayName": "Patel", "avatarUrl": null, "lastSeen": 1734500000000 } ],
      "lastMessage": { "id": "msg_...", "senderId": "usr_...", "type": "text", "body": "hi", "mediaUrl": null, "createdAt": 1734500500000 },
      "unreadCount": 2,
      "lastReadAt": 1734500000000
    }
  ]
}
```

### POST /api/conversations

```json
{ "type": "direct", "memberIds": ["usr_other"] }
```

Group chat:

```json
{ "type": "group", "title": "College Friends", "memberIds": ["usr_a", "usr_b"] }
```

Response `201`:

```json
{ "conversation": { "id": "cnv_...", "type": "direct", "members": [ "..." ] }, "created": true }
```

For a `direct` chat that already exists, the same conversation is returned with
`"created": false` (no duplicate chat).

### GET /api/conversations/:id

Returns `{ "conversation": { "...": "...", "members": [...] } }`.

### GET /api/conversations/:id/messages?limit=50&before=1734500000000

`before` is a millisecond timestamp — use the oldest message's `createdAt` to page back.

```json
{ "messages": [ { "id": "msg_...", "conversationId": "cnv_...", "senderId": "usr_...", "type": "text", "body": "hello", "mediaKey": null, "mediaUrl": null, "createdAt": 1734500000000, "editedAt": null, "deletedAt": null } ] }
```

Messages are oldest → newest.

### POST /api/conversations/:id/read

```json
{ "ok": true, "lastReadAt": 1734500600000 }
```

---

## Messages

### POST /api/messages

```json
{ "conversationId": "cnv_...", "type": "text", "body": "hello" }
```

Media message:

```json
{ "conversationId": "cnv_...", "type": "image", "body": "photo.jpg", "mediaKey": "usr_x/abc123.jpg" }
```

`type` is one of `text`, `image`, `file`, `audio`, `video`.

Response `201`:

```json
{ "message": { "id": "msg_...", "...": "..." } }
```

The same message is pushed to every connected member over WebSocket.

---

## Upload

### POST /api/upload

`multipart/form-data` with a single field named `file`. Max 25 MB.

```json
{ "key": "usr_x/9f3a.jpg", "url": "/api/media/usr_x/9f3a.jpg", "size": 182736, "contentType": "image/jpeg" }
```

Then send a message with `"mediaKey": "usr_x/9f3a.jpg"`.

### GET /api/media/:key

Returns the raw file. Public URL (keys are random). Use it directly in `<img src>`.

---

## WebSocket

```
wss://<your-worker>.workers.dev/api/ws?conversationId=cnv_...&token=<jwt>
```

One socket per open conversation. Server → client events:

| Event | Payload | Meaning |
|---|---|---|
| `ready` | `{ userId, online: [] }` | Socket connected |
| `message` | `{ message }` | New message in this conversation |
| `typing` | `{ userId, isTyping }` | Someone is typing |
| `presence` | `{ userId, online }` | Member came online / went offline |
| `read` | `{ conversationId, userId, lastReadAt }` | Read receipt |
| `pong` | `{ at }` | Reply to ping |

Client → server:

```json
{ "type": "typing", "isTyping": true }
{ "type": "ping" }
```

---

## Quick test with curl

```bash
BASE=https://chat-backend.your-subdomain.workers.dev

curl -s $BASE/api/health

TOKEN=$(curl -s -X POST $BASE/api/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"username":"tester1","password":"secret123","displayName":"Tester"}' \
  | jq -r .token)

curl -s $BASE/api/me -H "Authorization: Bearer $TOKEN"

curl -s -X POST $BASE/api/conversations \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"direct","memberIds":["usr_other_id"]}'
```
