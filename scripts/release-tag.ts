// Publish step for the changesets release flow: create and push the version
// tag, which is what triggers the binary builds in release.yml. Not an npm
// publish — coordinate distributes as binaries, not a registry package.
//
// Client-side gate: releases tag main only. Before creating the tag we fetch
// origin/main and refuse to tag a commit that is not an ancestor of it, so a
// feature branch never ships a release. The workflow in .github/workflows/
// release.yml repeats the check server-side as defense in depth.
import { execSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const tag = "v" + version;
const existing = execSync("git tag -l " + tag, { encoding: "utf8" }).trim();
if (existing === tag) {
  console.log(tag + " already exists, nothing to do");
  process.exit(0);
}

// Gate: fetch main so the ancestry check runs against the real upstream, not a
// stale remote-tracking ref.
try {
  execSync("git fetch --quiet origin main", { stdio: ["ignore", "ignore", "pipe"] });
} catch (err) {
  const detail = (err.stderr || "").toString().trim() || String(err.message || err);
  console.error(
    "release gate: could not fetch origin/main (" + detail + "). " +
      "The gate needs network access to origin to check that main contains the release commit."
  );
  process.exit(1);
}

const head = execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
const ancestry = spawnSync("git", ["merge-base", "--is-ancestor", head, "origin/main"], {
  encoding: "utf8",
});
if (ancestry.status !== 0) {
  const detail = (ancestry.stderr || "").toString().trim();
  console.error(
    "release gate: " + head + " is not on main. " +
      "Releases tag main; merge the branch first, then tag." +
      (detail ? " (" + detail + ")" : "")
  );
  process.exit(1);
}

execSync("git tag -a " + tag + " -m " + JSON.stringify("release " + tag), { stdio: "inherit" });
execSync("git push origin " + tag, { stdio: "inherit" });
console.log("tagged and pushed " + tag + " — release.yml builds the binaries");
