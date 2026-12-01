// Build the public site into site/: the landing at / and the docs at /docs/.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = path.join(ROOT, "site");
const ORIGIN = "https://coordinated.pages.dev";

rmSync(SITE, { recursive: true, force: true });
mkdirSync(SITE, { recursive: true });
execFileSync("pnpm", ["-C", "docs", "exec", "docmd", "build"], { cwd: ROOT, stdio: "inherit" });
copyFileSync(path.join(ROOT, "marketing", "landing.html"), path.join(SITE, "index.html"));

// The docs used to be at the site root. Keep their old URLs working.
const pages = ["getting-started", "concepts", "cli", "agents", "benchmarks", "machine-schema"];
const files = ["llms.txt", "llms-full.txt", "llms.json", "sitemap.xml", "assets/social.png"];
const redirects = [
  ...pages.flatMap((p) => [`/${p} /docs/${p}/ 301`, `/${p}/ /docs/${p}/ 301`]),
  ...files.map((f) => `/${f} /docs/${f} 301`),
];
writeFileSync(path.join(SITE, "_redirects"), redirects.join("\n") + "\n");

writeFileSync(path.join(SITE, "robots.txt"), `User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/docs/sitemap.xml\n`);

// Without a root 404.html, Cloudflare Pages serves the landing for unknown URLs.
writeFileSync(
  path.join(SITE, "404.html"),
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page not found | coordinate</title>
<link rel="icon" type="image/svg+xml" href="/docs/assets/favicon.svg">
<link rel="stylesheet" href="/docs/assets/theme.css">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; padding: 24px; box-sizing: border-box; background: var(--bg-color); color: var(--text-color); font: 16px/1.6 var(--font-family-sans); }
  h1 { margin: 24px 0 8px; color: var(--text-heading); font-size: 2.5rem; }
  p { margin: 0; }
  a { color: inherit; text-underline-offset: 3px; }
</style>
</head>
<body>
<main>
<img src="/docs/assets/mark.svg" alt="" width="40" height="40">
<h1>Page not found</h1>
<p><a href="/">Go to the home page</a> or <a href="/docs/">read the docs</a>.</p>
</main>
</body>
</html>
`,
);
console.log("site: landing at /, docs at /docs/");
