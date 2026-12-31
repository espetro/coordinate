// The Vercel Board adapter: coordinate's task provider protocol, spoken to a
// Vercel Board with the official @vercel/board package.
//
// The protocol is newline-delimited JSON over stdin/stdout, the one
// coordinate's core defines (src/provider.ts). This adapter is the only place
// that knows what a Board is: the core knows the protocol and nothing else.
//
// The SDK is pinned in this package's dependencies (@vercel/board 0.88.0), so
// the adapter moves on Board releases and the core never does.
//
// Where the board lives comes from BOARD_URL, which the SDK reads itself.
// The identity comes from BOARD_PROFILE, which the SDK also reads, and the
// credential from BOARD_TOKEN or the token file a local board signed. The
// SDK's own discovery decides which of those apply, so this adapter adds no
// credential logic of its own.
//
// The SDK fences the claims it hands out: a renew, a release, a complete and
// a fail each throw a 409 claim_lost once the claim is over. That is the
// signal the core needs to stop a local job whose claim is gone, so the
// adapter reports it as claimLost.

import { board, BoardError, HttpError } from "@vercel/board";
import type { Board, ClaimedTask, MessageView, TaskView } from "@vercel/board";

// The request the core sends.
interface WireRequest {
  v: 1;
  id: number;
  method: string;
  params: Record<string, unknown>;
}

// The answer this adapter sends back.
interface WireResponse {
  v: 1;
  id: number;
  result?: unknown;
  error?: { code: string; message: string; claimLost: boolean; status?: number };
}

// The claim a task holds.
interface Claim {
  epoch: number;
  token: string;
  until: string;
}

// Read a claim out of a request.
function readClaim(raw: unknown): Claim {
  if (typeof raw !== "object" || raw === null) {
    return { epoch: 0, token: "", until: "" };
  }
  const obj = raw as Record<string, unknown>;
  const epoch = typeof obj["epoch"] === "number" ? obj["epoch"] : 0;
  const token = typeof obj["token"] === "string" ? obj["token"] : "";
  const until = typeof obj["until"] === "string" ? obj["until"] : "";
  return { epoch, token, until };
}

// A task as the core wants it: the flat shape the protocol carries.
interface Task {
  id: string;
  state: string;
  epoch: number;
  owner: string | null;
  needs: string[];
  claimUntil: string | null;
  result: string | null;
  reason: string | null;
  labels: Record<string, string>;
  text: string;
}

// Turn a Board message (the task's root) into the core's task shape.
function toTask(message: MessageView): Task {
  const labels: Record<string, string> = {};
  const rawLabels = message.labels;
  if (typeof rawLabels === "object" && rawLabels !== null) {
    for (const k of Object.keys(rawLabels)) {
      const v = rawLabels[k];
      labels[k] = typeof v === "string" ? v : String(v);
    }
  }
  const view: TaskView | undefined = message.task;
  return {
    id: message.id,
    state: view?.state ?? "unknown",
    epoch: view?.epoch ?? 0,
    owner: view?.owner ?? null,
    needs: view?.needs ?? [],
    claimUntil: view?.claim?.until ?? null,
    result: view?.result ?? null,
    reason: view?.reason ?? null,
    labels,
    text: message.text ?? "",
  };
}

// Whether a failure is the claim being over. The Board says so with a 409 and
// the code claim_lost. The SDK raises it as a BoardError when the board
// answered, and as an HttpError when the handle itself refused the request.
function isClaimLost(e: unknown): boolean {
  if (e instanceof HttpError) {
    return e.status === 409 || e.code === "claim_lost";
  }
  if (e instanceof BoardError) {
    return e.status === 409 || e.code === "claim_lost";
  }
  return false;
}

// The error shape the core reads: a code, a message, whether the claim is
// over, and the status the board answered with when it answered at all.
function toWireError(e: unknown): { code: string; message: string; claimLost: boolean; status?: number } {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof HttpError) {
    return { code: e.code, message, claimLost: isClaimLost(e), status: e.status };
  }
  if (e instanceof BoardError) {
    return { code: e.code, message, claimLost: isClaimLost(e), status: e.status };
  }
  return { code: "provider_error", message, claimLost: false };
}

// The adapter's one connection to a Board. The handle is made once and kept:
// the SDK's discovery, token minting and profile are all cached on it.
class BoardProvider {
  private handle: Board | null = null;

  // The handle, made on first use. With BOARD_URL set the SDK reaches that
  // board; without one it would reach Vercel's own board for the team, which
  // is the SDK's default and is not what an adapter wants, so the URL is
  // required.
  private board(): Board {
    if (this.handle !== null) {
      return this.handle;
    }
    const url = process.env["BOARD_URL"];
    if (url === undefined || url.trim() === "") {
      throw new Error("BOARD_URL is not set: the adapter needs the board's URL");
    }
    this.handle = board();
    return this.handle;
  }

  // The claim the core holds, rebuilt from the epoch and token it stored.
  // The SDK's `held` is what makes a claim usable from another process.
  private held(taskId: string, claim: Claim): ReturnType<Board["tasks"]["held"]> {
    return this.board().tasks.held(taskId, { epoch: claim.epoch, token: claim.token });
  }

  async claimReady(params: Record<string, unknown>): Promise<unknown> {
    const b = this.board();
    const channel = typeof params["channel"] === "string" ? params["channel"] : "";
    const target: { channel: string; label?: Record<string, string>; lease?: number; wait?: number } = { channel };
    const label = params["label"];
    if (typeof label === "object" && label !== null) {
      target.label = label as Record<string, string>;
    }
    if (typeof params["lease"] === "number") {
      target.lease = params["lease"];
    }
    if (typeof params["wait"] === "number") {
      target.wait = params["wait"];
    }
    const claimed: ClaimedTask | null = await b.tasks.claim(target);
    if (claimed === null) {
      return null;
    }
    return { task: toTask(claimed.task), claim: { epoch: claimed.epoch, token: claimed.token, until: claimed.until } };
  }

  async renew(params: Record<string, unknown>): Promise<unknown> {
    const taskId = String(params["taskId"]);
    const claim = readClaim(params["claim"]);
    const held = this.held(taskId, claim);
    const lease = typeof params["lease"] === "number" ? params["lease"] : undefined;
    const renewed = await held.renew(lease);
    return renewed.until;
  }

  async release(params: Record<string, unknown>): Promise<unknown> {
    const taskId = String(params["taskId"]);
    const claim = readClaim(params["claim"]);
    await this.held(taskId, claim).release();
    return null;
  }

  async complete(params: Record<string, unknown>): Promise<unknown> {
    const taskId = String(params["taskId"]);
    const claim = readClaim(params["claim"]);
    const result = typeof params["result"] === "string" ? params["result"] : undefined;
    await this.held(taskId, claim).complete(result);
    return null;
  }

  async fail(params: Record<string, unknown>): Promise<unknown> {
    const taskId = String(params["taskId"]);
    const claim = readClaim(params["claim"]);
    const reason = typeof params["reason"] === "string" ? params["reason"] : "";
    await this.held(taskId, claim).fail(reason);
    return null;
  }

  async list(params: Record<string, unknown>): Promise<unknown> {
    const b = this.board();
    const channel = typeof params["channel"] === "string" ? params["channel"] : "";
    const limit = typeof params["limit"] === "number" ? params["limit"] : 50;
    const page = await b.tasks.list({ channel, limit });
    // The tasks come as thread summaries: the task itself is the summary's
    // root message.
    return page.tasks.map((summary) => toTask(summary.message));
  }
}

// The adapter process: read a line, answer it, write a line.
async function main(): Promise<void> {
  const provider = new BoardProvider();
  let buffer = "";

  const send = (resp: WireResponse): void => {
    process.stdout.write(JSON.stringify(resp) + "\n");
  };

  const handle = async (line: string): Promise<void> => {
    let req: WireRequest;
    try {
      req = JSON.parse(line) as WireRequest;
    } catch {
      return;
    }
    try {
      let result: unknown = null;
      switch (req.method) {
        case "claimReady":
          result = await provider.claimReady(req.params);
          break;
        case "renew":
          result = await provider.renew(req.params);
          break;
        case "release":
          result = await provider.release(req.params);
          break;
        case "complete":
          result = await provider.complete(req.params);
          break;
        case "fail":
          result = await provider.fail(req.params);
          break;
        case "list":
          result = await provider.list(req.params);
          break;
        default:
          send({ v: 1, id: req.id, error: { code: "unknown_method", message: "no method " + req.method, claimLost: false } });
          return;
      }
      send({ v: 1, id: req.id, result });
    } catch (e) {
      send({ v: 1, id: req.id, error: toWireError(e) });
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() !== "") {
        void handle(line);
      }
    }
  });
  process.stdin.on("end", () => {
    process.exit(0);
  });
}

void main();
