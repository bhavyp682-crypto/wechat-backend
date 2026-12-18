// Durable Object: one room per conversation, holds the WebSocket connections.
// Uses the WebSocket Hibernation API so idle rooms cost nothing.

export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const userId = url.searchParams.get("userId");
      if (!userId) return new Response("missing userId", { status: 400 });
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket upgrade", { status: 426 });
      }

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      this.state.acceptWebSocket(server);
      server.serializeAttachment({ userId, joinedAt: Date.now() });

      this.broadcast({ type: "presence", userId, online: true }, server);
      server.send(JSON.stringify({ type: "ready", userId, online: this.onlineUsers() }));

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/broadcast" && request.method === "POST") {
      const payload = await request.json();
      this.broadcast(payload);
      return new Response("ok");
    }

    if (url.pathname === "/online") {
      return Response.json({ users: this.onlineUsers() });
    }

    return new Response("not found", { status: 404 });
  }

  onlineUsers() {
    const set = new Set();
    for (const ws of this.state.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.userId) set.add(meta.userId);
    }
    return Array.from(set);
  }

  broadcast(payload, except) {
    const data = JSON.stringify(payload);
    for (const ws of this.state.getWebSockets()) {
      if (ws === except) continue;
      try {
        ws.send(data);
      } catch {
        // socket already gone; hibernation API will clean it up
      }
    }
  }

  async webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(message);
    } catch {
      return;
    }
    const meta = ws.deserializeAttachment() || {};

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
      return;
    }
    if (msg.type === "typing") {
      this.broadcast({ type: "typing", userId: meta.userId, isTyping: !!msg.isTyping }, ws);
      return;
    }
  }

  async webSocketClose(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (meta.userId) this.broadcast({ type: "presence", userId: meta.userId, online: false }, ws);
    try {
      ws.close();
    } catch {
      // already closed
    }
  }

  async webSocketError(ws) {
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
}
