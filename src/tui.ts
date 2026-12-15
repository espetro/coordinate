// The triage TUI, drawn with vercel-labs/tui: a toolbar (state and sort
// selects, an always-visible filter field), a jobs table with mouse support,
// a details pane, and dialogs for confirms and the release prompt. It reads
// the shared read model (readmodel.ts queryJobs/whyJob/jobLogs) and mutates
// through the same queue operations (queue.ts cancel/retryDead/release) as
// the CLI, so the events stay accurate.
//
// Hooks are external commands only, read from [tui] hooks in config.toml.
// A hook command receives the selected job's v1 JSON on stdin and may use the
// {id} {cwd} {repo} {status} substitutions. There is no plugin API: foreign
// code stays outside this process.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  Button,
  center,
  createKeymap,
  Dialog,
  drawHelp,
  type Frame,
  type Key,
  Input,
  type KeyBinding,
  type KeyHelpEntry,
  runApp,
  Select,
  split,
  Table,
  type TableRow,
  text,
} from "tui";
import * as cfg from "./config.ts";
import * as q from "./queue.ts";
import { commandSummary, jobAge } from "./format-table.ts";
import { jobLogs, queryJobs, whyJob, type JobQuery, type JobRecord, type SortKey } from "./readmodel.ts";
import type { Database } from "@cutils/sqlite";

const SORTS: SortKey[] = ["id", "created", "priority", "status", "runtime"];
const STATES = ["all", "queued", "running", "waiting", "failed", "dead", "done", "timed_out"];

export interface TuiHooks {
  [name: string]: string;
}

// [tui] hooks from config.toml: hook name -> command template. Only string
// entries become hooks; anything else fails validation as config usually does.
export function tuiHooks(): TuiHooks {
  const out: TuiHooks = {};
  const cf = cfg.readConfig();
  if (cf === null) {
    return out;
  }
  const sec = cf.root["tui"];
  if (sec === undefined || sec === null) {
    return out;
  }
  if (typeof sec !== "object") {
    throw new cfg.ConfigError(cf.file, cf.lines["tui"] ?? 0, "[tui] must be a table");
  }
  const rec = sec as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const v = rec[key];
    if (typeof v !== "string" || v === "") {
      throw new cfg.ConfigError(cf.file, cf.lines["tui." + key] ?? 0, "tui." + key + " must be a non-empty command string");
    }
    out[key] = v;
  }
  return out;
}

// Safe substitutions: only whole-token placeholders are replaced, with the
// values shell-quoted, so a job field can never inject extra words. The
// selected job JSON always goes to the hook's stdin as well.
export function expandHook(cmd: string, job: JobRecord): string {
  const q1 = (v: string): string => "'" + v.split("'").join("'\\''") + "'";
  const cwd = typeof job.payload["cwd"] === "string" ? (job.payload["cwd"] as string) : "";
  const repo = typeof job.payload["repo"] === "string" ? (job.payload["repo"] as string) : "";
  let out = cmd;
  out = out.split("{id}").join(q1(String(job.id)));
  out = out.split("{cwd}").join(q1(cwd));
  out = out.split("{repo}").join(q1(repo));
  out = out.split("{status}").join(q1(job.status));
  return out;
}

export function runHook(cmd: string, job: JobRecord): { status: number | null; stderr: string } {
  const r = spawnSync("sh", ["-c", cmd], {
    input: JSON.stringify(job) + "\n",
    timeout: 30_000,
    encoding: "utf8",
  });
  return { status: r.status, stderr: String(r.stderr || "").slice(0, 400) };
}

export interface TuiState {
  filter: string;
  sortIdx: number;
  stateIdx: number;
  /** The highlighted job's id; stable across re-sorts and refreshes. */
  selectedId: number | null;
  /** Which dialog is open, if any. */
  dialog: "details" | "confirm" | "release" | "help" | null;
  /** The pending confirm's action while dialog === "confirm". */
  confirmAction: "cancel" | "retry" | null;
  /** The job a confirm/details dialog acts on. */
  dialogJobId: number | null;
  releaseName: string;
  status: string;
}

export function initialState(): TuiState {
  return {
    filter: "",
    sortIdx: 0,
    stateIdx: 0,
    selectedId: null,
    dialog: null,
    confirmAction: null,
    dialogJobId: null,
    releaseName: "",
    status: "",
  };
}

export function buildQuery(s: TuiState): JobQuery {
  const stateName = STATES[s.stateIdx] ?? "all";
  return {
    status: stateName === "all" ? null : [stateName],
    search: s.filter === "" ? null : s.filter,
    sort: SORTS[s.sortIdx] ?? "id",
    asc: false,
  };
}

export function visibleJobs(s: TuiState, db: Database): JobRecord[] {
  return queryJobs(db, buildQuery(s));
}

function detailsLines(job: JobRecord, db: Database, width: number): string[] {
  return renderDetails(job, db, width).split("\n");
}

// The help dialog body: the fixed sections plus the configured [tui] hooks,
// which only exist at runtime so they come from the keymap's help entries.
function helpLines(entries: readonly KeyHelpEntry[], width: number): string[] {
  const out: string[] = [];
  const row = (keys: string, desc: string): void => {
    const label = keys.padEnd(14);
    out.push(label + desc.slice(0, Math.max(0, width - label.length)));
  };
  out.push("Navigation");
  row("j / k, arrows", "move the job selection");
  row("/", "focus the filter");
  row("enter", "job details");
  row("f", "cycle the state filter");
  row("s", "cycle the sort");
  row("r", "refresh the list");
  out.push("");
  out.push("Job actions");
  row("x", "cancel the selected job (asks first)");
  row("shift+r", "retry a dead job (asks first)");
  row("e", "release the selected job's wait");
  out.push("");
  out.push("General");
  row("?", "this help");
  row("esc", "close a dialog or leave a field");
  row("q / ctrl+c", "quit");
  const hooks = entries.filter((e) => e.action.startsWith("hook:"));
  if (hooks.length > 0) {
    out.push("");
    out.push("Hooks");
    for (const h of hooks) {
      row(h.keys.join(" / "), h.description);
    }
  }
  return out;
}

// The details body: decoded metadata, the computed why, recent events and the
// end of the newest attempt's stdout. Same sources as `why` and `logs`.
export function renderDetails(job: JobRecord, db: Database, cols: number): string {
  const width = Math.max(20, cols - 2);
  let out = "-- job " + String(job.id) + " (" + job.kind + ", " + job.status + ") --\n";
  const cwd = typeof job.payload["cwd"] === "string" ? (job.payload["cwd"] as string) : "-";
  const repo = typeof job.payload["repo"] === "string" ? (job.payload["repo"] as string) : "-";
  const cmd = commandSummary(job.payload);
  out = out + "cwd " + cwd + "  repo " + repo + "\n";
  out = out + "cmd " + (cmd === "" ? "-" : cmd.slice(0, width)) + "\n";
  out = out + "attempts " + String(job.attempts) + "/" + String(job.max_attempts) + "  priority " + String(job.priority);
  out = out + "  runtime " + String(Math.round(job.runtime_used_s)) + "s";
  if (job.deadline_in_s !== null) {
    out = out + "  deadline in " + String(Math.round(job.deadline_in_s)) + "s";
  }
  out = out + "\n";
  const why = whyJob(db, job.id);
  if (why !== null) {
    out = out + "why: " + why.detail + "\n";
    for (const b of why.blockers) {
      out = out + "blocker: " + b.reason + " (" + b.detail + ")\n";
    }
    if (why.next !== null) {
      out = out + "next: " + why.next + "\n";
    }
  }
  const evs = q.qAll(db, "SELECT id,ts,kind,data FROM events WHERE job_id=? ORDER BY id DESC LIMIT 8", [job.id]) as {
    id: number; ts: number; kind: string; data: string;
  }[];
  if (evs.length > 0) {
    out = out + "recent events:\n";
    for (const e of evs) {
      out = out + "  " + e.kind + " " + e.data.slice(0, Math.max(0, width - e.kind.length - 4)) + "\n";
    }
  }
  const logs = jobLogs(db, job.id);
  if (logs.length > 0) {
    const newest = logs[logs.length - 1] ?? null;
    if (newest !== null && newest.stdout !== null) {
      try {
        const text = fs.readFileSync(newest.stdout, "utf8");
        const tail = text.split("\n").slice(-8).join("\n");
        out = out + "stdout tail (" + String(newest.stdout_bytes) + " bytes):\n" + tail.slice(0, width * 8) + "\n";
      } catch {
        out = out + "stdout: unreadable\n";
      }
    }
  }
  return out;
}

export interface TuiAppOptions {
  /** Called for the quit action; runTui wires it to the app handle. */
  quit?: () => void;
}

// The app half of the TUI: view + keys over one TuiState, with the queue
// mutations behind it. createTestApp and runApp both drive this pair, so the
// tests exercise the same code the terminal runs.
export function createTuiApp(db: Database, hooks: TuiHooks, opts: TuiAppOptions = {}) {
  const st = initialState();
  // The rows and table api of the last drawn frame: key handlers run between
  // frames and need them for j/k motion and hook lookups.
  let lastRows: JobRecord[] = [];
  let tableNavigate: ((key: Key) => boolean) | null = null;
  let tableHighlight: ((value: string) => boolean) | null = null;

  const selected = (): JobRecord | null => {
    if (st.selectedId === null) {
      return null;
    }
    return lastRows.find((r) => r.id === st.selectedId) ?? null;
  };

  const dialogJob = (): JobRecord | null => {
    if (st.dialogJobId === null) {
      return null;
    }
    return lastRows.find((r) => r.id === st.dialogJobId) ?? null;
  };

  const openConfirm = (action: "cancel" | "retry"): void => {
    const job = selected();
    if (job === null) {
      return;
    }
    st.dialog = "confirm";
    st.confirmAction = action;
    st.dialogJobId = job.id;
  };

  const runConfirm = (): void => {
    const job = dialogJob();
    const action = st.confirmAction;
    st.dialog = null;
    st.confirmAction = null;
    st.dialogJobId = null;
    if (job === null || action === null) {
      return;
    }
    if (action === "cancel") {
      st.status = q.cancel(db, job.id) ? "cancelled " + String(job.id) : "cancel: not cancellable";
    } else {
      const ids = q.retryDead(db, job.id);
      st.status = ids.length > 0 ? "requeued " + String(job.id) : "retry: not failed or dead";
    }
  };

  const runRelease = (): void => {
    const name = st.releaseName;
    st.dialog = null;
    st.releaseName = "";
    if (name === "") {
      return;
    }
    const ids = q.release(db, name);
    st.status = ids.length > 0 ? "released " + String(ids.length) + " job(s) on " + name : "release: nothing waiting on " + name;
  };

  const runHookKey = (name: string): void => {
    const job = selected();
    const cmd = hooks[name];
    if (job === null || cmd === undefined) {
      return;
    }
    const res = runHook(expandHook(cmd, job), job);
    st.status = "hook " + name + " -> rc " + String(res.status) + (res.stderr === "" ? "" : ": " + res.stderr);
  };

  const hasJob = (): boolean => selected() !== null;

  const keymap = createKeymap([
    { keys: "/", action: "filter", description: "filter" },
    { keys: "f", action: "cycle-state", description: "state" },
    { keys: "s", action: "cycle-sort", description: "sort" },
    { keys: "x", action: "cancel", description: "cancel", when: hasJob },
    { keys: "shift+r", action: "retry", description: "retry", when: hasJob },
    { keys: "e", action: "release", description: "release" },
    { keys: "enter", action: "details", description: "details", when: hasJob },
    { keys: "r", action: "refresh" },
    { keys: "q", action: "quit", description: "quit" },
    // Declared last: the footer truncates at the right edge, and quit must
    // stay visible; the help dialog advertises itself once opened.
    { keys: "?", action: "help", description: "help" },
    { keys: "escape", action: "blur" },
    ...Object.keys(hooks)
      .toSorted()
      .map((name): KeyBinding => ({
        keys: name,
        action: "hook:" + name,
        description: hooks[name] ?? name,
        when: hasJob,
      })),
  ]);

  const moveSelection = (delta: number): void => {
    if (lastRows.length === 0 || st.selectedId === null) {
      return;
    }
    const i = lastRows.findIndex((r) => r.id === st.selectedId);
    const next = lastRows[i + delta];
    if (next !== undefined) {
      tableHighlight?.(String(next.id));
    }
  };

  function dispatch(action: string, key: Key, frame: Frame): boolean {
    if (action.startsWith("hook:")) {
      runHookKey(action.slice(5));
      return true;
    }
    switch (action) {
      case "filter":
        frame.focus("filter");
        return true;
      case "blur":
        frame.focus("jobs");
        return true;
      case "cycle-state":
        st.stateIdx = (st.stateIdx + 1) % STATES.length;
        st.selectedId = null;
        st.status = "state " + (STATES[st.stateIdx] ?? "all");
        return true;
      case "cycle-sort":
        st.sortIdx = (st.sortIdx + 1) % SORTS.length;
        st.status = "sort " + (SORTS[st.sortIdx] ?? "id");
        return true;
      case "cancel":
        openConfirm("cancel");
        return true;
      case "retry":
        openConfirm("retry");
        return true;
      case "release":
        st.dialog = "release";
        st.releaseName = "";
        return true;
      case "refresh":
        st.status = "refreshed";
        return true;
      case "help":
        if (st.dialog === null) {
          st.dialog = "help";
        }
        return true;
      case "details": {
        const job = selected();
        if (job !== null) {
          st.dialog = "details";
          st.dialogJobId = job.id;
        }
        return true;
      }
      case "quit":
        if (opts.quit !== undefined) {
          opts.quit();
        }
        return true;
      default:
        return false;
    }
  }

  function keys(key: Key, frame: Frame): boolean {
    // j/k move the highlight while the jobs table (or nothing) has the focus;
    // inside the filter or a select the letters are the part's own input.
    if (
      key.name === "char" &&
      !key.ctrl &&
      !key.alt &&
      (key.text === "j" || key.text === "k")
    ) {
      const focused = frame.focused;
      if (focused === "" || focused.startsWith("jobs")) {
        moveSelection(key.text === "j" ? 1 : -1);
        return true;
      }
      return false;
    }
    // Arrows fall through to the app while the filter or a select has the
    // focus: keep them on the job highlight, as the table would do itself.
    if ((key.name === "up" || key.name === "down") && frame.focused !== "" && !frame.focused.startsWith("jobs")) {
      return tableNavigate?.(key) ?? false;
    }
    const action = keymap.handle(key);
    if (action === null) {
      return false;
    }
    return dispatch(action, key, frame);
  }

  function view(frame: Frame): void {
    const rows = visibleJobs(st, db);
    lastRows = rows;
    if (rows.length === 0) {
      st.selectedId = null;
    } else if (st.selectedId === null || !rows.some((r) => r.id === st.selectedId)) {
      st.selectedId = rows[0]?.id ?? null;
    }
    const now = Date.now() / 1000;
    const muted = frame.theme.muted;
    const cols = frame.rect.columns;
    const selStr = st.selectedId === null ? "" : String(st.selectedId);

    const [header, toolbar, body, footer] = split(frame.rect, "rows", [1, 1, -1, 1]);

    // Header: the tool, and how many jobs the query sees.
    let hx = text(frame, header.x + 1, header.y, "coordinate", frame.theme.primary);
    hx = text(frame, hx + 1, header.y, String(rows.length) + " job" + (rows.length === 1 ? "" : "s"), muted);
    const sel = selected();
    if (sel !== null) {
      const label = "job " + String(sel.id) + " · " + sel.status;
      text(frame, header.x + header.columns - label.length - 1, header.y, label, muted);
    }

    // Toolbar: state and sort selects, then the filter field taking the rest.
    const t = { x: toolbar.x + 1, y: toolbar.y, columns: toolbar.columns - 2, rows: 1 };
    let cx = t.x;
    cx = text(frame, cx, t.y, "state", muted) + 1;
    Select.Root(
      frame,
      {
        id: "state",
        label: "State",
        items: STATES.map((s) => ({ value: s, label: s })),
        value: STATES[st.stateIdx] ?? "all",
        typeahead: false,
        onValueChange: (value) => {
          const i = STATES.indexOf(value);
          if (i >= 0) {
            st.stateIdx = i;
            st.selectedId = null;
          }
        },
      },
      (root) => Select.Content(root, { x: cx, y: t.y, columns: 13, rows: 1 }),
    );
    cx += 14;
    cx = text(frame, cx, t.y, "sort", muted) + 1;
    Select.Root(
      frame,
      {
        id: "sort",
        label: "Sort",
        items: SORTS.map((s) => ({ value: s, label: s })),
        value: SORTS[st.sortIdx] ?? "id",
        typeahead: false,
        onValueChange: (value) => {
          const i = SORTS.indexOf(value as SortKey);
          if (i >= 0) {
            st.sortIdx = i;
          }
        },
      },
      (root) => Select.Content(root, { x: cx, y: t.y, columns: 12, rows: 1 }),
    );
    cx += 13;
    cx = text(frame, cx, t.y, "/", muted) + 1;
    Input.Root(
      frame,
      {
        id: "filter",
        label: "Filter",
        value: st.filter,
        placeholder: "filter jobs",
        onValueChange: (value) => {
          st.filter = value;
          st.selectedId = null;
        },
        onSubmit: () => {
          frame.focus("jobs");
        },
        onKey: (key) => {
          if (key.name === "escape") {
            frame.focus("jobs");
            return true;
          }
          return false;
        },
      },
      (root) => Input.Field(root, { x: cx, y: t.y, columns: t.x + t.columns - cx, rows: 1 }),
    );

    // Body: the jobs table, with a details pane on its right when there's room.
    const wide = body.columns >= 96;
    const [tableRect, detailRect] = wide ? split(body, "columns", [-1, 38], 1) : [body, null];
    const tableRows: TableRow[] = rows.map((r) => ({
      value: String(r.id),
      cells: [
        String(r.id),
        r.status,
        jobAge(now, r.created_at),
        r.attempts + "/" + r.max_attempts,
        String(r.priority),
        r.waiting_on === null ? "-" : r.waiting_on,
        commandSummary(r.payload),
      ],
    }));
    Table.Root(
      frame,
      {
        id: "jobs",
        label: "Jobs",
        columns: [
          { label: "ID", width: 5, align: "right" },
          { label: "STATUS", width: 10 },
          { label: "AGE", width: 5, align: "right" },
          { label: "ATT", width: 7, align: "right" },
          { label: "PRI", width: 4, align: "right" },
          { label: "WAITING_ON", width: 12 },
          { label: "COMMAND" },
        ],
        rows: tableRows,
        value: selStr,
        highlighted: selStr,
        typeahead: false,
        autoFocus: true,
        onHighlight: (value) => {
          st.selectedId = Number(value);
        },
        onValueChange: (value) => {
          st.dialog = "details";
          st.dialogJobId = Number(value);
        },
      },
      (root) => {
        tableNavigate = root.api.navigate;
        tableHighlight = root.api.highlight;
        Table.Content(root, {
          x: tableRect.x + 1,
          y: tableRect.y,
          columns: Math.max(0, tableRect.columns - 1),
          rows: tableRect.rows,
        });
      },
    );
    if (rows.length === 0) {
      text(frame, tableRect.x + 2, tableRect.y + 1, "No jobs match.", muted, tableRect);
    }

    // The details pane on wide screens: the same body the details dialog shows.
    if (detailRect !== null && sel !== null) {
      const inner = { x: detailRect.x + 1, y: detailRect.y, columns: detailRect.columns - 2, rows: detailRect.rows };
      text(frame, inner.x, inner.y, "Details", frame.theme.heading, inner);
      const lines = detailsLines(sel, db, inner.columns);
      for (let i = 0; i < lines.length && inner.y + 1 + i < inner.y + inner.rows; i++) {
        const line = lines[i] ?? "";
        if (line !== "") {
          text(frame, inner.x, inner.y + 1 + i, line, muted, inner);
        }
      }
    }

    // Footer: the drawn keybinding help on the left, the status on the right.
    const f = { x: footer.x + 1, y: footer.y, columns: footer.columns - 2, rows: 1 };
    const status = st.status;
    const helpWidth = status === "" ? f.columns : Math.max(0, f.columns - status.length - 2);
    drawHelp(frame, { x: f.x, y: f.y, columns: helpWidth, rows: 1 }, keymap.help());
    if (status !== "") {
      text(frame, f.x + f.columns - status.length, f.y, status, frame.theme.primary, f);
    }

    drawDialogs(frame);
  }

  function drawDialogs(frame: Frame): void {
    const muted = frame.theme.muted;

    const confirmJob = st.dialog === "confirm" ? dialogJob() : null;
    Dialog.Root(
      frame,
      {
        id: "confirm",
        open: st.dialog === "confirm" && confirmJob !== null,
        title: st.confirmAction === "retry" ? " Retry job " : " Cancel job ",
        onOpenChange: (open) => {
          if (!open) {
            st.dialog = null;
            st.confirmAction = null;
            st.dialogJobId = null;
          }
        },
        keys: (key) => {
          if (key.name === "char" && !key.ctrl && !key.alt) {
            if (key.text === "y") {
              runConfirm();
              return true;
            }
            if (key.text === "n") {
              st.dialog = null;
              st.confirmAction = null;
              st.dialogJobId = null;
              return true;
            }
          }
          return false;
        },
      },
      (root) =>
        Dialog.Content(root, center(frame.rect, Math.min(44, frame.rect.columns - 2), 8), (content) => {
          const { x, y, columns } = content.rect;
          const inside = { x: x + 1, y: y + 1, columns: columns - 2, rows: content.rect.rows - 2 };
          if (confirmJob === null) {
            return;
          }
          const verb = st.confirmAction === "retry" ? "Retry" : "Cancel";
          text(
            frame,
            inside.x,
            inside.y,
            `${verb} job ${confirmJob.id} (${confirmJob.status})?`,
            0,
            inside,
          );
          const by = inside.y + 2;
          Button.Root(
            frame,
            {
              id: "confirm-yes",
              label: verb,
              onPress: () => runConfirm(),
            },
            (b) => Button.Content(b, { x: inside.x, y: by, columns: verb.length + 4, rows: 1 }),
          );
          const keepLabel = "Keep";
          Button.Root(
            frame,
            {
              id: "confirm-no",
              label: keepLabel,
              autoFocus: true,
              onPress: () => {
                st.dialog = null;
                st.confirmAction = null;
                st.dialogJobId = null;
              },
            },
            (b) => Button.Content(b, { x: inside.x + verb.length + 4 + 2, y: by, columns: keepLabel.length + 4, rows: 1 }),
          );
          text(frame, inside.x, inside.y + 4, "y confirms · n or esc keeps", muted, inside);
        }),
    );

    const releaseOpen = st.dialog === "release";
    Dialog.Root(
      frame,
      {
        id: "release",
        open: releaseOpen,
        title: " Release event ",
        onOpenChange: (open) => {
          if (!open) {
            st.dialog = null;
            st.releaseName = "";
          }
        },
      },
      (root) =>
        Dialog.Content(root, center(frame.rect, Math.min(46, frame.rect.columns - 2), 8), (content) => {
          const { x, y, columns } = content.rect;
          const inside = { x: x + 1, y: y + 1, columns: columns - 2, rows: content.rect.rows - 2 };
          text(frame, inside.x, inside.y, "Event name:", muted, inside);
          Input.Root(
            frame,
            {
              id: "release-event",
              label: "Event name",
              value: st.releaseName,
              placeholder: "event to release",
              autoFocus: true,
              onValueChange: (value) => {
                st.releaseName = value;
              },
              onSubmit: () => runRelease(),
            },
            (part) => Input.Field(part, { x: inside.x, y: inside.y + 1, columns: inside.columns, rows: 1 }),
          );
          text(frame, inside.x, inside.y + 3, "enter releases · esc cancels", muted, inside);
        }),
    );

    const detailsJob = st.dialog === "details" ? dialogJob() : null;
    Dialog.Root(
      frame,
      {
        id: "details",
        open: st.dialog === "details" && detailsJob !== null,
        title: detailsJob === null ? "" : " Job " + String(detailsJob.id) + " ",
        onOpenChange: (open) => {
          if (!open) {
            st.dialog = null;
            st.dialogJobId = null;
          }
        },
      },
      (root) =>
        Dialog.Content(
          root,
          center(frame.rect, Math.min(88, frame.rect.columns - 2), Math.min(26, frame.rect.rows - 2)),
          (content) => {
            if (detailsJob === null) {
              return;
            }
            const { x, y, columns, rows } = content.rect;
            const inside = { x: x + 1, y: y + 1, columns: columns - 2, rows: rows - 2 };
            const lines = detailsLines(detailsJob, db, inside.columns);
            for (let i = 0; i < lines.length && i < inside.rows; i++) {
              const line = lines[i] ?? "";
              if (line !== "") {
                text(frame, inside.x, inside.y + i, line, 0, inside);
              }
            }
          },
        ),
    );

    Dialog.Root(
      frame,
      {
        id: "help",
        open: st.dialog === "help",
        title: " Help ",
        onOpenChange: (open) => {
          if (!open) {
            st.dialog = null;
          }
        },
        keys: (key) => {
          if (key.name === "char" && !key.ctrl && !key.alt && (key.text === "?" || key.text === "enter")) {
            st.dialog = null;
            return true;
          }
          return false;
        },
      },
      (root) =>
        Dialog.Content(
          root,
          center(frame.rect, Math.min(52, frame.rect.columns - 2), Math.min(24, frame.rect.rows - 2)),
          (content) => {
            const { x, y, columns, rows } = content.rect;
            const inside = { x: x + 1, y: y + 1, columns: columns - 2, rows: rows - 2 };
            const lines = helpLines(keymap.help(), inside.columns);
            for (let i = 0; i < lines.length && i < inside.rows - 1; i++) {
              const line = lines[i] ?? "";
              if (line !== "") {
                text(frame, inside.x, inside.y + i, line, 0, inside);
              }
            }
            text(frame, inside.x, inside.y + inside.rows - 1, "? or esc closes", muted, inside);
          },
        ),
    );
  }

  return { state: st, view, keys };
}

// The live loop: runApp owns the terminal (raw mode, key decoding, repaints,
// signal restoration). A one-second timer keeps ages and running states
// honest; every frame re-queries the shared read model. The caller must await
// the returned promise: main() exits the process as soon as the handler
// resolves, so returning before done() settles would kill the app after its
// first frame.
export async function runTui(db: Database, hooks: TuiHooks): Promise<number> {
  let handle: ReturnType<typeof runApp> | null = null;
  const app = createTuiApp(db, hooks, {
    quit: () => {
      handle?.exit(0);
    },
  });
  handle = runApp({
    view: app.view,
    keys: app.keys,
    mouse: true,
  });
  const timer = setInterval(() => {
    handle?.redraw();
  }, 1000);
  try {
    return await handle.done();
  } finally {
    clearInterval(timer);
  }
}
