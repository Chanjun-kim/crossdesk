import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COWORK_GUIDE, WORK_GUIDE } from "../src/guides.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WORKER_DIR, "..");

const WORK_ADDENDUM =
  "\n\nNote for exact request lookup: when handling `bridge.work_requested`, pass the event's `message_id` to `read_bridge_handoff` so the exact live request is always returned even when more than 100 newer messages exist.";

for (const [guide, relPath, suffix] of [
  [WORK_GUIDE, "plugins/chat-bridge-work/skills/chat-bridge-work/SKILL.md", WORK_ADDENDUM],
  [COWORK_GUIDE, "plugins/chat-bridge-cowork/skills/chat-bridge-cowork/SKILL.md", ""],
]) {
  const raw = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, `Missing skill frontmatter in ${relPath}`);
  const [, metadata, body] = match;
  assert.equal(metadata.match(/^name: (.+)$/m)?.[1], guide.name, relPath);
  assert.equal(metadata.match(/^description: (.+)$/m)?.[1], guide.description, relPath);
  assert.equal(body.trim() + suffix, guide.guide, relPath);
}
console.log("GUIDES_PARITY=OK");
