const { spawn } = require("node:child_process");
const { mkdirSync, rmSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

const project = resolve(__dirname, "..");
const keep = process.argv.includes("--keep");
const sandboxDir = join(homedir(), "Library", "Application Support", "MiniMail Sandbox");

function wipe() {
  rmSync(sandboxDir, { recursive: true, force: true });
}

if (!keep) {
  wipe();
}

// Pre-create isolated fake agent folders inside the sandbox home so skill detection behaves
// realistically without ever touching real ~/.local/bin/minimail, ~/.claude/skills or ~/.agents/skills.
mkdirSync(join(sandboxDir, "home", ".claude"), { recursive: true });
mkdirSync(join(sandboxDir, "home", ".agents"), { recursive: true });

console.log(`${keep ? "Reopening" : "Starting fresh"} isolated MiniMail Sandbox at:`);
console.log(`  ${sandboxDir}`);
console.log("Your main MiniMail data, Keychain item, ~/.local/bin/minimail and agent skills are untouched.");
if (!keep) {
  console.log("Sandbox data will be erased automatically when you quit (pass --keep to preserve it).");
}

const bin = join(project, "node_modules", ".bin", "electron-vite");
const child = spawn(bin, ["dev"], {
  cwd: project,
  stdio: "inherit",
  env: {
    ...process.env,
    MINIMAIL_USER_DATA: sandboxDir,
    MINIMAIL_APP_NAME: "MiniMail Sandbox",
  },
});

let cleaned = false;
function cleanup() {
  if (cleaned || keep) return;
  cleaned = true;
  wipe();
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child.kill(signal);
  });
}

child.on("exit", (code, signal) => {
  cleanup();
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
