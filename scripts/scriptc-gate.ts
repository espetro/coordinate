#!/usr/bin/env node
// Ratchet the scriptc static tier: fail when the compiled program loses static
// coverage or gains new lowering diagnostics in our own code.
//
// The native ELF is what ships, and a function that falls off the static tier
// loses scriptc's type claims: the 0.7.0 daemon died on a null that only the
// native type claim rejected. This gate is not the fix for that incident (the
// native ELF smoke is), it is the drift alarm that catches the class.
//
// The baseline is a checked-in file, so a legitimate change refreshes it with
// an explicit diff rather than silently. Compare: static statement count,
// dynamic statement count, and the set of diagnostics pointing at files in
// this repo (node_modules diagnostics are the dependencies' problem).
//
// Usage: scripts/scriptc-gate.ts [--update]
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const ENTRY = "src/main-elf.ts";
const FFI = "node_modules/@cutils/sqlite/ffi.json";
const BASELINE = path.join(ROOT, "scripts", "scriptc-coverage-baseline.json");
const UPDATE = process.argv.includes("--update");

function runCoverage() {
  const out = execFileSync(
    "scriptc",
    ["coverage", ENTRY, "--ffi", FFI, "--print=diagnostics"],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(out);
}

function oursDiagnostics(report) {
  const out = [];
  for (const d of report.diagnostics ?? []) {
    const file = d.file ?? "";
    if (file.includes("node_modules")) continue;
    const rel = path.relative(ROOT, file);
    out.push({ code: d.code, file: rel, line: d.line, message: (d.message ?? "").split("\n")[0] });
  }
  out.sort((a, b) => a.code.localeCompare(b.code) || a.file.localeCompare(b.file) || a.line - b.line);
  return out;
}

function diagKey(d) {
  // SC6101 is a file-level summary whose message includes a function count
  // and list that changes whenever untyped functions are added/removed in
  // that file. It is not a point diagnostic; its presence in a file is the
  // meaningful signal. Use code+file only.
  if (d.code === "SC6101") {
    return d.code + "|" + d.file;
  }
  return d.code + "|" + d.file + "|" + d.message;
}

function snapshot(report) {
  return {
    entry: ENTRY,
    compilerVersion: report.compilerVersion ?? "",
    statementsTotal: report.stats?.statementsTotal ?? 0,
    statementsStatic: report.stats?.statementsStatic ?? 0,
    statementsDynamic: report.stats?.statementsDynamic ?? 0,
    percentStatic: report.stats?.percentStatic ?? 0,
    ourDiagnostics: oursDiagnostics(report),
  };
}

const report = runCoverage();
const now = snapshot(report);

if (UPDATE) {
  writeFileSync(BASELINE, JSON.stringify(now, null, 2) + "\n");
  console.log("scriptc-gate: baseline updated");
  console.log(`  static ${now.statementsStatic}/${now.statementsTotal} (${now.percentStatic}%)`);
  console.log(`  our diagnostics: ${now.ourDiagnostics.length}`);
  process.exit(0);
}

if (!existsSync(BASELINE)) {
  console.error("scriptc-gate: no baseline at " + path.relative(ROOT, BASELINE));
  console.error("scriptc-gate: create it with scripts/scriptc-gate.ts --update");
  process.exit(1);
}

const before = JSON.parse(readFileSync(BASELINE, "utf8"));
let failed = false;

// Statement counts move between compiler versions. A baseline written by a
// different compiler says nothing about the current one, so fail loudly with
// the version that is running instead of reporting a phantom regression.
if (now.compilerVersion !== before.compilerVersion) {
  console.error(
    `scriptc-gate: compiler version mismatch: baseline is ${before.compilerVersion}, running ${now.compilerVersion}.`,
  );
  console.error("  Regenerate the baseline with the CI compiler: scripts/scriptc-gate.ts --update");
  process.exit(1);
}

if (now.statementsStatic < before.statementsStatic) {
  console.error(
    `scriptc-gate: static statements dropped ${before.statementsStatic} -> ${now.statementsStatic} ` +
      `(-${before.statementsStatic - now.statementsStatic})`,
  );
  failed = true;
}
if (now.statementsDynamic > before.statementsDynamic) {
  console.error(
    `scriptc-gate: dynamic statements grew ${before.statementsDynamic} -> ${now.statementsDynamic} ` +
      `(+${now.statementsDynamic - before.statementsDynamic})`,
  );
  failed = true;
}

// Diagnostics are keyed by code, file, and message, not by line. A line
// number moves whenever unrelated code is added above it, and a diagnostic
// that merely moved is not a regression. Keying on the line made every
// insertion above an existing diagnostic look like a new one, which is how
// this gate used to punish ordinary work.
const beforeKeys = new Set(before.ourDiagnostics.map((d) => diagKey(d)));
const added = now.ourDiagnostics.filter((d) => !beforeKeys.has(diagKey(d)));
if (added.length > 0) {
  console.error("scriptc-gate: new lowering diagnostics in our code:");
  for (const d of added) {
    console.error(`  ${d.code} ${d.file}:${d.line} ${d.message}`);
  }
  failed = true;
}

if (failed) {
  console.error("scriptc-gate: the static tier regressed. Fix the code, or refresh the baseline");
  console.error("  with scripts/scriptc-gate.ts --update when the change is deliberate.");
  process.exit(1);
}

console.log(
  `scriptc-gate: ok (static ${now.statementsStatic}/${now.statementsTotal} (${now.percentStatic}%), ` +
    `our diagnostics ${now.ourDiagnostics.length})`,
);
