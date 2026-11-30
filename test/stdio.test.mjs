import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const baseEnv = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };

test("stdio: node dist/index.js starts with dummy env and lists tools", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...baseEnv, TRANSPORT: "stdio", CANVAS_API_TOKEN: "dummy-token", CANVAS_DOMAIN: "example.invalid" },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-test", version: "0" });
  await client.connect(transport);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["canvas_planner_items", "profile_get", "profile_save", "canvas_whoami", "canvas_upcoming_work", "canvas_priority_dashboard", "canvas_list_files"]) {
      assert.ok(names.includes(n), `missing ${n}`);
    }
    assert.equal(names.length, 16);
    assert.ok(!names.some((n) => /^(textbook|book)_/.test(n)), "no book tools");
    const info = client.getServerVersion();
    assert.equal(info.name, "pensum");
    assert.equal(info.version, "3.0.0");
  } finally {
    await client.close();
  }
});

test("missing CANVAS_DOMAIN exits non-zero naming the variable", async () => {
  const child = spawn(process.execPath, [entry], { env: { ...baseEnv, TRANSPORT: "stdio", CANVAS_API_TOKEN: "x" } });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  const code = await new Promise((r) => child.on("close", r));
  assert.notEqual(code, 0);
  assert.match(err, /CANVAS_DOMAIN/);
});
