// Dev tool: preview the TUI in a browser without a TTY.
//
//   node scripts/tui-web.ts [port]
//
// Runs the same createTuiApp + createTestApp pair the tests use, against a
// throwaway seeded queue DB, and streams the styled cell grid to a page at
// http://127.0.0.1:<port>. Keys, clicks and the wheel are forwarded as the
// terminal would send them. Nothing here ships in the binary.

import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import "koffi";
import "@cutils/sqlite/node-binding";
import { createTestApp } from "tui";
import type { Database } from "@cutils/sqlite";
import { connect, enqueue, qRun, type Payload } from "../src/queue.ts";
import { createTuiApp, tuiHooks } from "../src/tui.ts";

const PORT = Number(process.argv[2] ?? 7337);
const COLS = 120;
const ROWS = 36;

// Private rig env, like test/parity/helpers.ts: never the user's queue.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coordinate-tui-web-"));
process.env["COORDINATE_DB"] = path.join(dir, "queue.db");
process.env["COORDINATE_CONFIG"] = path.join(dir, "config.toml");
process.env["COORDINATE_MACHINE"] = "web-preview";
process.env["XDG_STATE_HOME"] = path.join(dir, "state");
process.env["XDG_CONFIG_HOME"] = path.join(dir, "conf");

function seed(db: Database): void {
  const now = Date.now() / 1000;
  const mk = (cmd: string[], extra: Partial<Payload> = {}): Payload => ({
    cmd,
    cwd: "/Users/dev/coordinate",
    repo: null,
    slots: null,
    session: null,
    ...extra,
  });
  const jobs: [Payload, number][] = [
    [mk(["pnpm", "test", "--", "--test-name-pattern=queue"]), 5],
    [mk(["cargo", "build", "--release", "--target", "aarch64-apple-darwin"]), 3],
    [mk(["sleep", "600"]), 0],
    [mk(["git", "push", "origin", "main"]), 0],
    [mk(["mise", "run", "validate"]), 2],
    [mk(["pnpm", "lint"]), 0],
    [mk(["docker", "build", "-t", "api:latest", "."]), 1],
    [mk(["npm", "publish", "--dry-run"]), 0],
    [mk(["rsync", "-avz", "dist/", "deploy@prod:/srv/app"]), 0],
    [mk(["terraform", "apply", "-auto-approve"]), 4],
    [mk(["curl", "-fsS", "https://status.example.com/api/v1/summary"]), 0],
    [mk(["bash", "scripts/native-smoke.sh"]), 0],
  ];
  const ids = jobs.map(([p, pri]) => enqueue(db, p, pri, 3, null, null, "cmd", null));
  const set = (id: number, sql: string, binds: (string | number | null)[]): void => {
    qRun(db, "UPDATE jobs SET " + sql + " WHERE id=?", [...binds, id]);
  };
  // A realistic spread of states so every table row style shows.
  set(ids[1]!, "status='running', lease_owner='tang-mbp', lease_expires_at=?, attempts=1, runtime_used_s=137", [now + 3600]);
  set(ids[2]!, "status='running', lease_owner='tang-mbp', lease_expires_at=?, attempts=2, runtime_used_s=88", [now + 900]);
  set(ids[3]!, "status='done', outcome='exit 0', attempts=1", []);
  set(ids[4]!, "status='done', outcome='exit 0', attempts=1", []);
  set(ids[5]!, "status='failed', outcome='exit 1', attempts=1", []);
  set(ids[6]!, "status='dead', outcome='exit 1', attempts=3", []);
  set(ids[7]!, "status='timed_out', outcome='runtime budget spent', attempts=1", []);
  set(ids[8]!, "status='waiting', waiting_on='deploy-prod', attempts=1", []);
  set(ids[9]!, "status='queued', run_at=?", [now + 7200]);
  // One scheduled far out and one high-priority queued on top.
  qRun(db, "UPDATE jobs SET priority=9 WHERE id=?", [ids[0]!]);
}

const db = connect();
seed(db);

let hooks: Record<string, string> = {};
try {
  hooks = tuiHooks();
} catch {
  // no config file in the throwaway dir: hooks are optional
}
const tui = createTuiApp(db, hooks, { quit: () => {} });
const app = createTestApp({ view: tui.view, keys: tui.keys, columns: COLS, rows: ROWS, mouse: true });
app.settle();

// --- cell grid -> styled HTML rows -----------------------------------------

const XTERM = (() => {
  const base = [0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xc0c0c0, 0x808080, 0xff0000, 0x00ff00, 0xffff00, 0x0000ff, 0xff00ff, 0x00ffff, 0xffffff];
  const t = base.map((n) => "#" + n.toString(16).padStart(6, "0"));
  const levels = [0, 95, 135, 175, 215, 255];
  for (const r of levels) {
    for (const g of levels) {
      for (const b of levels) {
        t.push("#" + r.toString(16).padStart(2, "0") + g.toString(16).padStart(2, "0") + b.toString(16).padStart(2, "0"));
      }
    }
  }
  for (let i = 0; i < 24; i++) {
    const g = (8 + i * 10).toString(16).padStart(2, "0");
    t.push("#" + g + g + g);
  }
  return t;
})();

function cssColor(c: unknown): string | null {
  if (typeof c === "number" && c >= 0 && c < 256) {
    return XTERM[c]!;
  }
  if (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)) {
    return c;
  }
  return null;
}

function serialize() {
  const rows: { text: string; style: string }[][] = [];
  for (let y = 0; y < ROWS; y++) {
    const runs: { text: string; style: string }[] = [];
    let cur = "";
    let curStyle = "";
    const flush = () => {
      if (cur !== "") {
        runs.push({ text: cur, style: curStyle });
        cur = "";
      }
    };
    for (let x = 0; x < COLS; x++) {
      const c = app.cell(x, y);
      if (c.text === "") {
        continue; // right half of a wide glyph
      }
      let fg = cssColor(c.fg);
      let bg = cssColor(c.bg);
      if (c.inverse) {
        [fg, bg] = [bg, fg];
      }
      const style =
        (fg ? "color:" + fg + ";" : "") +
        (bg ? "background:" + bg + ";" : "") +
        (c.bold ? "font-weight:700;" : "") +
        (c.dim ? "opacity:.55;" : "") +
        (c.italic ? "font-style:italic;" : "") +
        (c.underline ? "text-decoration:underline;" : "") +
        (c.strikethrough ? "text-decoration:line-through;" : "");
      if (style !== curStyle) {
        flush();
        curStyle = style;
      }
      cur += c.text;
    }
    flush();
    rows.push(runs);
  }
  return { cols: COLS, rows: ROWS, grid: rows };
}

// --- http + sse --------------------------------------------------------------

const PAGE = `<!doctype html><meta charset="utf-8"><title>coordinate tui preview</title>
<style>
  html,body{margin:0;height:100%;background:#0b0e14;color:#c9d1d9;overflow:hidden}
  #wrap{position:fixed;inset:0;display:flex;align-items:center;justify-content:center}
  #screen{font:14px/1.25 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;
    user-select:none;cursor:text}
  .row{height:1.25em;overflow:hidden}
  .row span{white-space:pre}
  #hint{position:fixed;left:8px;bottom:6px;font:11px ui-monospace,monospace;opacity:.5}
</style>
<div id="wrap"><div id="screen"></div></div>
<div id="hint">coordinate tui preview — click to focus, keys go to the app</div>
<script>
const screen = document.getElementById("screen");
const esc = (s) => s.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
let cols = 0, rows = 0;
function render(g) {
  cols = g.cols; rows = g.rows;
  let html = "";
  for (const line of g.grid) {
    html += '<div class="row">';
    for (const r of line) html += '<span style="' + r.style + '">' + esc(r.text) + "</span>";
    html += "</div>";
  }
  screen.innerHTML = html;
}
function post(url, body) { fetch(url, { method: "POST", body: JSON.stringify(body) }); }
const es = new EventSource("/events");
es.onmessage = (e) => render(JSON.parse(e.data));

// Terminal bytes for the keys the app cares about.
const SPECIAL = {
  Enter: "\\r", Backspace: "\\x7f", Tab: "\\t", Escape: "\\x1b",
  ArrowUp: "\\x1b[A", ArrowDown: "\\x1b[B", ArrowRight: "\\x1b[C", ArrowLeft: "\\x1b[D",
  Home: "\\x1b[H", End: "\\x1b[F", PageUp: "\\x1b[5~", PageDown: "\\x1b[6~",
  Delete: "\\x1b[3~", Insert: "\\x1b[2~",
};
function bytesFor(ev) {
  const k = ev.key;
  if (SPECIAL[k]) return SPECIAL[k];
  if (k === " ") return " ";
  if (k.length === 1) {
    if (ev.ctrlKey && /[a-z]/i.test(k)) return String.fromCharCode(k.toLowerCase().charCodeAt(0) - 96);
    if (ev.ctrlKey && k === "[") return "\\x1b";
    if (ev.ctrlKey && k === "\\\\") return "\\x1c";
    if (ev.ctrlKey && k === "]") return "\\x1d";
    if (ev.ctrlKey && k === "^") return "\\x1e";
    if (ev.ctrlKey && k === "_") return "\\x1f";
    if (ev.ctrlKey && k === "?") return "\\x7f";
    return (ev.altKey ? "\\x1b" : "") + k;
  }
  if (/^F([1-9]|1[0-2])$/.test(k)) return "\\x1b[" + ({F1:11,F2:12,F3:13,F4:14,F5:15,F6:17,F7:18,F8:19,F9:20,F10:21,F11:23,F12:24}[k]) + "~";
  return null;
}
document.addEventListener("keydown", (ev) => {
  if (ev.metaKey) return;
  const b = bytesFor(ev);
  if (b !== null) { ev.preventDefault(); post("/input", { data: b }); }
});
document.addEventListener("paste", (ev) => {
  ev.preventDefault();
  post("/input", { data: ev.clipboardData.getData("text") });
});
// Approximate cell metrics for 14px monospace: width ~0.6em, height 1.25em.
screen.addEventListener("click", (ev) => {
  const row = ev.target.closest(".row");
  if (!row) return;
  const y = [...screen.children].indexOf(row);
  const r = row.getBoundingClientRect();
  const charW = r.height / 1.25 * 0.6;
  const x = Math.floor((ev.clientX - r.left) / charW);
  post("/click", { x, y });
});
screen.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  const row = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".row");
  const y = row ? [...screen.children].indexOf(row) : 0;
  const r = (row ?? screen).getBoundingClientRect();
  const charW = r.height / 1.25 * 0.6;
  const x = Math.floor((ev.clientX - r.left) / charW);
  post("/wheel", { x, y, dir: ev.deltaY > 0 ? "down" : "up" });
}, { passive: false });
screen.tabIndex = 0;
screen.focus();
</script>`;

const clients = new Set<http.ServerResponse>();
function push(): void {
  const body = "data: " + JSON.stringify(serialize()) + "\n\n";
  for (const res of clients) {
    res.write(body);
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
    return;
  }
  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(": ok\n\n");
    clients.add(res);
    push();
    req.on("close", () => clients.delete(res));
    return;
  }
  if (req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let msg: Record<string, unknown> = {};
      try {
        msg = JSON.parse(body || "{}");
      } catch {
        /* empty */
      }
      try {
        if (url.pathname === "/input") {
          app.input(String(msg["data"] ?? ""));
        } else if (url.pathname === "/press") {
          app.press(String(msg["shortcut"] ?? ""));
        } else if (url.pathname === "/click") {
          app.click(Number(msg["x"]), Number(msg["y"]));
        } else if (url.pathname === "/wheel") {
          app.wheel(Number(msg["x"]), Number(msg["y"]), msg["dir"] === "up" ? "up" : "down");
        } else if (url.pathname === "/resize") {
          app.resize(Number(msg["cols"]) || COLS, Number(msg["rows"]) || ROWS);
        }
      } catch (e) {
        process.stderr.write("input error: " + String(e) + "\n");
      }
      app.settle();
      push();
      res.writeHead(204).end();
    });
    return;
  }
  res.writeHead(404).end();
});

// The 1s repaint runTui does for the terminal, so ages and state stay fresh.
setInterval(() => {
  app.frame.redraw();
  app.settle();
  push();
}, 1000);

server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write("coordinate tui preview: http://127.0.0.1:" + PORT + "\n");
  process.stdout.write("db: " + process.env["COORDINATE_DB"] + "\n");
});
