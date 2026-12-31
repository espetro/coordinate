// Minimal Board fixture for native smoke: an HTTP server that speaks the
// Board HTTP API the official SDK uses (discovery, me, tasks list, tasks
// claim, and the fenced task writes: renew, release, complete, fail).
//
// The fixture is small: it holds one channel with one task. The first claim
// returns it; subsequent claims return null. Settlement mutates state. Every
// fenced write carries the epoch and token, and a stale one is refused with
// the 409 claim_lost the SDK reports as a lost claim.
//
// This is enough to exercise the compiled binary's provider transport, the
// adapter's SDK calls, and the bridge's claim/settle logic end to end.

import * as http from "node:http";
import * as fs from "node:fs";

interface FixtureTask {
  id: string;
  channel: string;
  text: string;
  state: "ready" | "claimed" | "done" | "failed" | "released";
  epoch: number;
  token: string | null;
  claimUntil: string | null;
  labels: Record<string, string>;
  result: string | null;
  reason: string | null;
}

const state = {
  tasks: new Map<string, FixtureTask>(),
  hits: [] as string[],
};

function init() {
  const task: FixtureTask = {
    id: "smoke-task-1",
    channel: "work/",
    text: "echo hello from board",
    state: "ready",
    epoch: 0,
    token: null,
    claimUntil: null,
    labels: {},
    result: null,
    reason: null,
  };
  state.tasks.set(task.id, task);
}

function findReady(channel: string): FixtureTask | null {
  for (const t of state.tasks.values()) {
    if (t.channel === channel && t.state === "ready") return t;
  }
  return null;
}

function findClaimed(taskId: string): FixtureTask | null {
  const t = state.tasks.get(taskId);
  return t?.state === "claimed" ? t : null;
}

// The thread root as the SDK reads it: a message that is a task.
function messageView(task: FixtureTask): Record<string, unknown> {
  return {
    id: task.id,
    channel: task.channel,
    text: task.text,
    re: null,
    replyTo: null,
    thread: task.id,
    labels: task.labels,
    reactions: {},
    by: { kind: "user", id: "fixture" },
    noSync: true,
    origin: null,
    from: null,
    createdAt: new Date().toISOString(),
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    version: 1,
    revision: 0,
    links: [],
    author: null,
    blocks: [],
    task: {
      state: task.state,
      owner: "fixture:fixture",
      by: "fixture:fixture",
      for: null,
      assignedBy: null,
      needs: [],
      needsBy: null,
      epoch: task.epoch,
      claim: task.token === null ? null : { actor: "fixture:fixture", until: task.claimUntil, token: task.token },
      blocked: null,
      result: task.result,
      reason: task.reason,
    },
  };
}

function parseBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      if (body === "") return resolve(null);
      try {
        resolve(JSON.parse(body));
      } catch {
        resolve(body);
      }
    });
    req.on("error", reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string) {
  send(res, status, { error: { code, message } });
}

function genToken(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Buffer.from(bytes).toString("hex");
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || "/", "http://127.0.0.1");
  const pathname = parsed.pathname;
  const query = parsed.searchParams;
  const method = req.method || "GET";
  state.hits.push(`${method} ${pathname}`);

  try {
    // GET /api/board: the discovery the SDK reads first. It must name its own
    // URL, or the SDK refuses the board.
    if (method === "GET" && pathname === "/api/board") {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      return send(res, 200, { name: "smoke-board", version: "1.0", audience: `http://127.0.0.1:${port}/api/board` });
    }

    // GET /api/board/me
    if (method === "GET" && pathname === "/api/board/me") {
      return send(res, 200, { actor: "fixture:smoke", principal: "fixture:smoke", kind: "service", handle: "smoke", can: { "*": ["read", "post", "react", "label", "sync", "manage"] } });
    }

    // GET /tasks?channel=...&state=... : thread summaries, each with its root.
    if (method === "GET" && pathname === "/api/board/tasks") {
      const channel = query.get("channel") || "work/";
      const filter = query.get("state") || "";
      const limit = Number(query.get("limit") || "100");
      const tasks = Array.from(state.tasks.values())
        .filter((t) => t.channel === channel && (filter === "" || t.state === filter))
        .slice(0, limit)
        .map((t) => ({ message: messageView(t), replies: 0, last: null }));
      return send(res, 200, { tasks, cursor: "" });
    }

    // POST /tasks/claim
    if (method === "POST" && pathname === "/api/board/tasks/claim") {
      const body = (await parseBody(req)) as Record<string, unknown>;
      const channel = (body.channel as string) || "work/";
      const lease = Number(body.lease as number || 900);

      const ready = findReady(channel);
      if (!ready) return send(res, 200, { task: null });

      ready.state = "claimed";
      ready.epoch += 1;
      ready.token = genToken();
      ready.claimUntil = new Date(Date.now() + lease * 1000).toISOString();

      return send(res, 200, {
        task: messageView(ready),
        claim: { epoch: ready.epoch, token: ready.token, until: ready.claimUntil },
      });
    }

    // POST /tasks/:id/complete
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/complete")) {
      const taskId = pathname.split("/")[4];
      const body = (await parseBody(req)) as Record<string, unknown>;
      const claim = body as { epoch?: number; token?: string; result?: string };
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.state = "done";
      t.result = claim.result ?? "";
      t.token = null;
      t.claimUntil = null;
      return send(res, 200, { task: messageView(t) });
    }

    // POST /tasks/:id/fail
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/fail")) {
      const taskId = pathname.split("/")[4];
      const body = (await parseBody(req)) as Record<string, unknown>;
      const claim = body as { epoch?: number; token?: string; reason?: string };
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.state = "failed";
      t.reason = claim.reason ?? "";
      t.token = null;
      t.claimUntil = null;
      return send(res, 200, { task: messageView(t) });
    }

    // POST /tasks/:id/renew
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/renew")) {
      const taskId = pathname.split("/")[4];
      const body = (await parseBody(req)) as Record<string, unknown>;
      const claim = body as { epoch?: number; token?: string; lease?: number };
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.claimUntil = new Date(Date.now() + (claim.lease ?? 900) * 1000).toISOString();
      return send(res, 200, { task: messageView(t), until: t.claimUntil });
    }

    // POST /tasks/:id/release
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/release")) {
      const taskId = pathname.split("/")[4];
      const body = (await parseBody(req)) as Record<string, unknown>;
      const claim = body as { epoch?: number; token?: string };
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.state = "ready";
      t.epoch += 1;
      t.token = null;
      t.claimUntil = null;
      return send(res, 200, { task: messageView(t) });
    }

    sendError(res, 404, "not_found", "route not found");
  } catch (e) {
    sendError(res, 500, "internal", e instanceof Error ? e.message : String(e));
  }
});

async function main() {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  const fixtureUrl = `http://127.0.0.1:${port}/api/board`;

  init();

  // Write the URL to a file so the shell can read it.
  const urlFile = process.argv[2];
  if (urlFile) {
    fs.writeFileSync(urlFile, fixtureUrl);
  } else {
    console.log(fixtureUrl);
  }

  // Keep alive; the parent process kills us.
  process.on("SIGTERM", () => {
    server.close();
    process.exit(0);
  });
}

main();
