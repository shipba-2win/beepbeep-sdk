// Kiro PreToolUse hook: blocks `git commit -m "<msg>"` shell commands whose message
// is not a valid Conventional Commit. Exit 2 blocks the tool call and returns stderr
// to the agent. Anything we can't parse is allowed; the lefthook commit-msg hook
// is the real gate.

type HookEvent = { tool_input?: { command?: unknown } };

const raw = await Bun.stdin.text();
let command = "";
try {
  const event = JSON.parse(raw) as HookEvent;
  command = typeof event.tool_input?.command === "string" ? event.tool_input.command : "";
} catch {
  process.exit(0);
}

if (!/\bgit\s+commit\b/.test(command)) process.exit(0);

// Collect every -m / --message argument, in order; git joins them as paragraphs.
const messageArg = /(?:^|\s)(?:-m|--message)(?:\s+|=)(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
const paragraphs = [...command.matchAll(messageArg)].map((m) =>
  (m[1] ?? m[2] ?? "").replace(/\\(["\\$`])/g, "$1"),
);
if (paragraphs.length === 0) process.exit(0);

const proc = Bun.spawn(["bunx", "commitlint"], {
  cwd: import.meta.dir.replace(/\/scripts$/, ""),
  stdin: new Blob([paragraphs.join("\n\n")]),
  stdout: "pipe",
  stderr: "pipe",
});
const [out, err, code] = await Promise.all([
  new Response(proc.stdout).text(),
  new Response(proc.stderr).text(),
  proc.exited,
]);

if (code !== 0) {
  console.error(
    `Commit message failed commitlint (Conventional Commits: "type(scope): subject", ` +
      `scopes dsp|protocol|sdk|server|ci|repo|deps, lines <= 100 chars).\n${out}${err}`,
  );
  process.exit(2);
}
process.exit(0);
