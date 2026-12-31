// Minimal Board fixture for native smoke: an HTTP server that speaks the
// Board HTTP API (claim, complete, fail, renew, release, list, me).
//
// The fixture is small: it holds one channel with one task. The first claim
// returns it; subsequent claims return null. Settlement mutates state.
// This is enough to exercise the compiled binary's board client end-to-end.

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
  lastClaim: { taskId: null as string | null, claim: null as { epoch: number; token: string; until: string } | null },
  claims: new Map<string, { epoch: number; token: string; until: string }>(),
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

function parseBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (body === "") return resolve(null);
      try { resolve(JSON.parse(body)); } catch { resolve(body); }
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
    // GET /me
    if (method === "GET" && pathname === "/api/board/me") {
      return send(res, 200, { actor: "fixture:smoke", principal: "fixture:smoke", kind: "service", handle: "smoke", can: { "*": ["read", "post", "react", "label", "sync", "manage"] } });
    }

    // GET /
    if (method === "GET" && pathname === "/api/board/") {
      return send(res, 200, { name: "smoke-board", version: "1.0" });
    }

    // GET /tasks?channel=...&state=...
    if (method === "GET" && pathname === "/api/board/tasks") {
      const channel = query.get("channel") || "work/";
      const filter = query.get("state") || "";
      const limit = Number(query.get("limit") || "100");
      const tasks = Array.from(state.tasks.values())
        .filter(t => t.channel === channel && (filter === "" || t.state === filter))
        .slice(0, limit)
        .map(t => ({
          id: t.id,
          channel: t.channel,
          state: t.state,
          epoch: t.epoch,
          owner: null,
          needs: [],
          claimUntil: t.claimUntil,
          result: t.result,
          reason: t.reason,
          labels: t.labels,
          text: t.text,
        }));
      return send(res, 200, { tasks });
    }

    // POST /tasks/claim
    if (method === "POST" && pathname === "/api/board/tasks/claim") {
      const body = await parseBody(req) as Record<string, unknown>;
      const channel = (body.channel as string) || "work/";
      const lease = Number(body.lease as string || "900");
      const wait = Number(body.wait as string || "0");

      const ready = findReady(channel);
      if (!ready) return send(res, 200, { task: null });

      ready.state = "claimed";
      ready.epoch += 1;
      ready.token = genToken();
      ready.claimUntil = new Date(Date.now() + lease * 1000).toISOString();
      state.claims.set(ready.id, { epoch: ready.epoch, token: ready.token, until: ready.claimUntil });
      state.lastClaim = { taskId: ready.id, claim: { epoch: ready.epoch, token: ready.token, until: ready.claimUntil } };

      return send(res, 200, {
        task: {
          id: ready.id, channel: ready.channel, state: ready.state,
          epoch: ready.epoch, owner: null, needs: [], claimUntil: ready.claimUntil,
          result: null, reason: null, labels: ready.labels, text: ready.text,
        },
        claim: { epoch: ready.epoch, token: ready.token, until: ready.claimUntil },
      });
    }

    // POST /tasks/:id/complete
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/complete")) {
      const taskId = pathname.split("/")[4];
      const body = await parseBody(req) as Record<string, unknown>;
      const claim = body.claim as { epoch: number; token: string } | undefined;
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.state = "done";
      t.result = (body.result as string) || "";
      t.token = null;
      t.claimUntil = null;
      return send(res, 200, null);
    }

    // POST /tasks/:id/fail
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/fail")) {
      const taskId = pathname.split("/")[4];
      const body = await parseBody(req) as Record<string, unknown>;
      const claim = body.claim as { epoch: number; token: string } | undefined;
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.state = "failed";
      t.reason = (body.reason as string) || "";
      t.token = null;
      t.claimUntil = null;
      return send(res, 200, null);
    }

    // POST /tasks/:id/renew
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/renew")) {
      const taskId = pathname.split("/")[4];
      const body = await parseBody(req) as Record<string, unknown>;
      const claim = body.claim as { epoch: number; token: string } | undefined;
      const lease = Number(body.lease as string || "900");
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.claimUntil = new Date(Date.now() + lease * 1000).toISOString();
      state.claims.set(taskId, { epoch: t.epoch, token: t.token, until: t.claimUntil });
      return send(res, 200, { until: t.claimUntil });
    }

    // POST /tasks/:id/release
    if (method === "POST" && pathname.startsWith("/api/board/tasks/") && pathname.endsWith("/release")) {
      const taskId = pathname.split("/")[4];
      const body = await parseBody(req) as Record<string, unknown>;
      const claim = body.claim as { epoch: number; token: string } | undefined;
      const t = findClaimed(taskId);
      if (!t) return sendError(res, 404, "not_found", "task not found");
      if (!claim || t.epoch !== claim.epoch || t.token !== claim.token) {
        return sendError(res, 409, "claim_lost", "claim over");
      }
      t.state = "ready";
      t.epoch += 1;
      t.token = null;
      t.claimUntil = null;
      return send(res, 200, null);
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
  process.on("SIGTERM", () => { server.close(); process.exit(0); });
}

main();