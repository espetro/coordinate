// A Board fixture for the adapter's tests: an HTTP server that speaks the
// parts of the Board API the adapter uses (discovery, me, tasks list, claim,
// renew, release, complete, fail).
//
// It is deliberately not a full Board. It holds one channel with one task,
// answers the first claim with it and later claims with nothing, and fences
// every write with the epoch and token the claim carried. That is enough to
// exercise the adapter's whole surface, including the 409 claim_lost path.

import * as http from "node:http";

export interface FixtureOptions {
  /** The port to listen on. 0 picks a free one. */
  port?: number;
  /** Whether the task is ready to be claimed. */
  ready?: boolean;
}

export interface FixtureTask {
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

export interface FixtureHit {
  method: string;
  path: string;
  body: unknown;
}

export interface Fixture {
  url: string;
  hits: FixtureHit[];
  task: FixtureTask;
  stop(): void;
}

function genToken(): string {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Buffer.from(bytes).toString("hex");
}

// The message view the SDK expects: a thread root that is a task.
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

export async function startFixture(opts: FixtureOptions = {}): Promise<Fixture> {
  const task: FixtureTask = {
    id: "adapter-task-1",
    channel: "work/",
    text: "echo adapter-work",
    state: opts.ready === false ? "claimed" : "ready",
    epoch: 0,
    token: null,
    claimUntil: null,
    labels: {},
    result: null,
    reason: null,
  };
  const hits: FixtureHit[] = [];

  const server = http.createServer(async (req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let body: unknown = null;
      if (raw !== "") {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      hits.push({ method: method, path: url.pathname, body: body });

      const send = (status: number, payload: unknown): void => {
        const text = JSON.stringify(payload);
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
        res.end(text);
      };
      const refuse = (status: number, code: string, message: string): void => {
        send(status, { error: { code: code, message: message } });
      };

      const self = server.address();
      const port = typeof self === "object" && self !== null ? self.port : 0;
      const base = `http://127.0.0.1:${port}/api/board`;

      try {
        // Discovery: the SDK checks that the board names its own URL.
        if (method === "GET" && url.pathname === "/api/board") {
          return send(200, { name: "fixture", version: "0.88.0", audience: base });
        }
        // The SDK's own identity check.
        if (method === "GET" && url.pathname === "/api/board/me") {
          return send(200, {
            actor: "fixture:fixture",
            principal: "fixture:fixture",
            kind: "service",
            handle: "fixture",
            can: { "*": ["read", "post", "react", "label", "sync", "manage"] },
          });
        }
        // The task list: thread summaries, each with its root message.
        if (method === "GET" && url.pathname === "/api/board/tasks") {
          return send(200, {
            tasks: [{ message: messageView(task), replies: 0, last: null }],
            cursor: "",
          });
        }
        // Claim the oldest ready task in a channel.
        if (method === "POST" && url.pathname === "/api/board/tasks/claim") {
          const input = (body ?? {}) as { channel?: string; lease?: number };
          if (task.state !== "ready" || task.channel !== (input.channel ?? "work/")) {
            return send(200, { task: null });
          }
          task.state = "claimed";
          task.epoch += 1;
          task.token = genToken();
          task.claimUntil = new Date(Date.now() + (input.lease ?? 900) * 1000).toISOString();
          return send(200, {
            task: messageView(task),
            claim: { epoch: task.epoch, token: task.token, until: task.claimUntil },
          });
        }
        // The fenced writes: renew, release, complete, fail.
        const write = url.pathname.match(/^\/api\/board\/tasks\/([^/]+)\/(renew|release|complete|fail)$/);
        if (method === "POST" && write !== null) {
          const verb = write[2];
          const input = (body ?? {}) as { epoch?: number; token?: string; lease?: number; result?: string; reason?: string };
          if (task.state !== "claimed" || task.epoch !== input.epoch || task.token !== input.token) {
            return refuse(409, "claim_lost", "the claim is over");
          }
          if (verb === "renew") {
            task.claimUntil = new Date(Date.now() + (input.lease ?? 900) * 1000).toISOString();
            return send(200, { task: messageView(task), until: task.claimUntil });
          }
          if (verb === "release") {
            task.state = "ready";
            task.epoch += 1;
            task.token = null;
            task.claimUntil = null;
            return send(200, { task: messageView(task) });
          }
          if (verb === "complete") {
            task.state = "done";
            task.result = input.result ?? "";
            task.token = null;
            task.claimUntil = null;
            return send(200, { task: messageView(task) });
          }
          task.state = "failed";
          task.reason = input.reason ?? "";
          task.token = null;
          task.claimUntil = null;
          return send(200, { task: messageView(task) });
        }
        return refuse(404, "not_found", "no such route: " + method + " " + url.pathname);
      } catch (e) {
        return refuse(500, "internal", e instanceof Error ? e.message : String(e));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}/api/board`,
    hits: hits,
    task: task,
    stop: () => {
      server.close();
    },
  };
}
