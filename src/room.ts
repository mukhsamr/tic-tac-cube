/**
 * GameRoom — one Durable Object instance per room code.
 *
 * It is the single source of truth for a game: it holds the board,
 * whose turn it is, and the score. The two players connect over a
 * WebSocket; every move is validated here (server-authoritative), so a
 * client cannot move out of turn, play an occupied cell, or desync.
 *
 * Uses the WebSocket Hibernation API (ctx.acceptWebSocket) so the DO can
 * sleep between moves while keeping connections alive — cheap for a
 * turn-based game that spends most of its time waiting.
 */

type Mark = "P" | "M";
type Cell = Mark | null;
type Role = Mark | "spectator";

interface GameState {
  board: Cell[]; // 27 cells, index = x*9 + y*3 + z
  currentPlayer: Mark;
  scores: { P: number; M: number; D: number };
  gameActive: boolean;
  winLine: number[] | null;
  winner: Mark | "D" | null;
}

interface Attachment {
  role: Role;
}

const idx = (x: number, y: number, z: number) => x * 9 + y * 3 + z;

// The 49 winning lines of a 3x3x3 cube — identical to the client.
const WIN_LINES: number[][] = (() => {
  const L: number[][] = [];
  for (let a = 0; a < 3; a++) {
    for (let b = 0; b < 3; b++) {
      L.push([idx(0, a, b), idx(1, a, b), idx(2, a, b)]);
      L.push([idx(a, 0, b), idx(a, 1, b), idx(a, 2, b)]);
      L.push([idx(a, b, 0), idx(a, b, 1), idx(a, b, 2)]);
    }
  }
  for (let c = 0; c < 3; c++) {
    L.push([idx(0, 0, c), idx(1, 1, c), idx(2, 2, c)]);
    L.push([idx(0, 2, c), idx(1, 1, c), idx(2, 0, c)]);
    L.push([idx(0, c, 0), idx(1, c, 1), idx(2, c, 2)]);
    L.push([idx(0, c, 2), idx(1, c, 1), idx(2, c, 0)]);
    L.push([idx(c, 0, 0), idx(c, 1, 1), idx(c, 2, 2)]);
    L.push([idx(c, 0, 2), idx(c, 1, 1), idx(c, 2, 0)]);
  }
  L.push([idx(0, 0, 0), idx(1, 1, 1), idx(2, 2, 2)]);
  L.push([idx(2, 0, 0), idx(1, 1, 1), idx(0, 2, 2)]);
  L.push([idx(0, 2, 0), idx(1, 1, 1), idx(2, 0, 2)]);
  L.push([idx(0, 0, 2), idx(1, 1, 1), idx(2, 2, 0)]);
  return L;
})();

function freshState(): GameState {
  return {
    board: new Array<Cell>(27).fill(null),
    currentPlayer: "P",
    scores: { P: 0, M: 0, D: 0 },
    gameActive: true,
    winLine: null,
    winner: null,
  };
}

function checkWin(board: Cell[]): number[] | null {
  for (const line of WIN_LINES) {
    const [a, b, c] = line;
    if (board[a] && board[a] === board[b] && board[a] === board[c]) return line;
  }
  return null;
}

export class GameRoom {
  private ctx: DurableObjectState;
  private state!: GameState;

  constructor(ctx: DurableObjectState, _env: unknown) {
    this.ctx = ctx;
    // Load (or initialise) persisted game state before handling anything.
    this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<GameState>("state");
      this.state = stored ?? freshState();
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const role = this.assignRole();

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    // Hibernation: accept the socket and attach its role so we still
    // know who it is after the DO wakes from sleep.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role } satisfies Attachment);

    // Tell the new client its role and the current board.
    this.send(server, { type: "welcome", role, state: this.state });
    // Let everyone know who is present.
    this.broadcastPresence();

    return new Response(null, { status: 101, webSocket: client });
  }

  // ----- WebSocket Hibernation handlers -----

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const att = ws.deserializeAttachment() as Attachment | null;
    const role = att?.role ?? "spectator";

    let msg: { type: string; index?: number };
    try {
      msg = JSON.parse(typeof message === "string" ? message : "");
    } catch {
      return;
    }

    switch (msg.type) {
      case "move":
        this.handleMove(ws, role, msg.index);
        break;
      case "reset": // new round, keep scores
        this.handleReset(false);
        break;
      case "newgame": // reset scores too
        this.handleReset(true);
        break;
      case "ping":
        this.send(ws, { type: "pong" });
        break;
    }
  }

  async webSocketClose(ws: WebSocket) {
    try {
      ws.close();
    } catch {
      /* already closing */
    }
    this.broadcastPresence();
  }

  async webSocketError(ws: WebSocket) {
    this.broadcastPresence();
  }

  // ----- Game logic (authoritative) -----

  private handleMove(ws: WebSocket, role: Role, index: number | undefined) {
    if (role !== "P" && role !== "M") {
      return this.send(ws, { type: "error", message: "Kamu hanya penonton." });
    }
    if (!this.state.gameActive) return;
    if (role !== this.state.currentPlayer) {
      return this.send(ws, { type: "error", message: "Bukan giliranmu." });
    }
    if (typeof index !== "number" || index < 0 || index > 26) return;
    if (this.state.board[index] !== null) return;

    this.state.board[index] = role;

    const winLine = checkWin(this.state.board);
    if (winLine) {
      this.state.gameActive = false;
      this.state.winLine = winLine;
      this.state.winner = role;
      this.state.scores[role]++;
    } else if (this.state.board.every((c) => c !== null)) {
      this.state.gameActive = false;
      this.state.winner = "D";
      this.state.scores.D++;
    } else {
      this.state.currentPlayer = role === "P" ? "M" : "P";
    }

    this.persistAndBroadcast();
  }

  private handleReset(resetScores: boolean) {
    const scores = resetScores
      ? { P: 0, M: 0, D: 0 }
      : { ...this.state.scores };
    this.state = { ...freshState(), scores };
    this.persistAndBroadcast();
  }

  // ----- Helpers -----

  /** Pick the first free mark (P, then M); extra joiners are spectators. */
  private assignRole(): Role {
    const taken = new Set<Role>();
    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment() as Attachment | null;
      if (att?.role) taken.add(att.role);
    }
    if (!taken.has("P")) return "P";
    if (!taken.has("M")) return "M";
    return "spectator";
  }

  private occupancy() {
    const taken = new Set<Role>();
    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment() as Attachment | null;
      if (att?.role) taken.add(att.role);
    }
    return { P: taken.has("P"), M: taken.has("M") };
  }

  private persistAndBroadcast() {
    this.ctx.storage.put("state", this.state);
    this.broadcast({ type: "state", state: this.state });
  }

  private broadcastPresence() {
    this.broadcast({ type: "presence", players: this.occupancy() });
  }

  private broadcast(obj: unknown) {
    const data = JSON.stringify(obj);
    for (const sock of this.ctx.getWebSockets()) {
      try {
        sock.send(data);
      } catch {
        /* ignore broken socket */
      }
    }
  }

  private send(ws: WebSocket, obj: unknown) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {
      /* ignore */
    }
  }
}
