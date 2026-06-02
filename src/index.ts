/**
 * Worker entry point (Hono).
 *
 * - Static files in ./public (index.html, etc.) are served automatically
 *   by the [assets] binding before the Worker even runs.
 * - This Worker only handles the /api/* routes:
 *     POST /api/create        -> generate a short room code
 *     GET  /api/room/:code     -> upgrade to WebSocket, forward to the
 *                                 GameRoom Durable Object for that code.
 */

import { Hono, type Context } from "hono";
import { GameRoom } from "./room";

export { GameRoom };

interface Env {
  ASSETS: Fetcher;
  GAME_ROOM: DurableObjectNamespace;
}

type Ctx = Context<{ Bindings: Env }>;

const app = new Hono<{ Bindings: Env }>();

// Unambiguous, easy-to-read room codes (no 0/O/1/I).
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function makeCode(len = 4): string {
  let s = "";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  for (let i = 0; i < len; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}

// Create a room: hand back a fresh code. The Durable Object is created
// lazily the first time someone connects with this code.
app.post("/api/create", (c: Ctx) => {
  return c.json({ code: makeCode() });
});

// Join / connect to a room over WebSocket.
app.get("/api/room/:code", (c: Ctx) => {
  const upgrade = c.req.header("Upgrade");
  if (upgrade !== "websocket") {
    return c.text("Expected WebSocket", 426);
  }

  const code = c.req.param("code").toUpperCase();
  if (!/^[A-Z0-9]{3,8}$/.test(code)) {
    return c.text("Invalid room code", 400);
  }

  // Route to the DO instance named after the room code, so everyone
  // using the same code lands in the same room.
  const id = c.env.GAME_ROOM.idFromName(code);
  const stub = c.env.GAME_ROOM.get(id);
  return stub.fetch(c.req.raw);
});

// Anything else (not an /api route): fall back to the static assets,
// i.e. the game itself in ./public.
app.notFound((c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
