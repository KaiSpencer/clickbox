// Build the docs site here and upload it as a Vercel preview, so Vercel only
// publishes the files. Needs a login with access to the project.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);

const vercel = (...args: string[]) =>
  execFileSync(
    "npx",
    [
      "--yes",
      "vercel@69.7.0",
      ...args,
      "--yes",
      "--project=clickbox-dev",
      "--scope=kaispencers-projects",
    ],
    { cwd: root, stdio: "inherit" },
  );

// Keep the hosted routes and headers. The hosted install command would replace
// this checkout's node_modules, so skip it.
const config = JSON.parse(readFileSync(new URL("vercel.json", root), "utf8"));
mkdirSync(new URL(".vercel/", root), { recursive: true });
writeFileSync(
  new URL(".vercel/preview.json", root),
  JSON.stringify({
    ...config,
    installCommand: "true",
    buildCommand: "nub run build:site",
  }),
);

try {
  vercel("build", "--local-config=.vercel/preview.json");
  vercel("deploy", "--prebuilt");
} catch {
  // Vercel has already printed the reason.
  process.exitCode = 1;
}
