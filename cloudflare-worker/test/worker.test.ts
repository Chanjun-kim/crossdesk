import { env, exports } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { COWORK_GUIDE, WORK_GUIDE } from "../src/guides";
import type { CrossdeskVault, Env } from "../src/vault";
import { bytesToBase64, sha256Hex } from "../src/webhook";

const typedEnv = env as unknown as Env;
const TOKEN = typedEnv.BRIDGE_TOKEN!;
const MCP_PATH = `/mcp/${TOKEN}`;
const VALID_CB = "https://connectors.api.openai.com/webhooks/work";
const VALID_CB_ALT = "https://connectors.api.openai.com/webhooks/work-2";
const VALID_SECRET_RAW = "0123456789abcdef0123456789abcdef";
const VALID_SECRET = `whsec_${bytesToBase64(new TextEncoder().encode(VALID_SECRET_RAW))}`;
const VALID_SECRET_RAW_2 = "fedcba9876543210fedcba9876543210";
const VALID_SECRET_2 = `whsec_${bytesToBase64(new TextEncoder().encode(VALID_SECRET_RAW_2))}`;

async function verifyWebhookSignature(
  headers: Record<string, string>,
  bodyText: string,
  secretRaw = VALID_SECRET_RAW,
): Promise<boolean> {
  const id = headers["webhook-id"];
  const ts = headers["webhook-timestamp"];
  const sig = headers["webhook-signature"];
  if (!id || !ts || !sig || !sig.startsWith("v1,")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secretRaw),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${ts}.${bodyText}`));
  return sig === `v1,${bytesToBase64(new Uint8Array(mac))}`;
}

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  id: number | string | null = 1,
  opts: { path?: string; headers?: Record<string, string>; insideVault?: boolean } = {},
) {
  const req = new Request(`https://crossdesk.test${opts.path ?? MCP_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify(id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }),
  });
  const res = opts.insideVault ? await fetchInsideVault(req) : await exports.default.fetch(req);
  const text = await res.text();
  let json: Record<string, any> | null = null;
  if (text && (res.headers.get("content-type") || "").includes("application/json")) {
    json = JSON.parse(text) as Record<string, any>;
  }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
  };
}

// Exercise rejected operations in the owning object. The test pool's RPC wrapper
// can report an early rejection a second time after the HTTP handler catches it.
// Successful operations still use the normal Worker and Durable Object RPC boundary.
async function fetchInsideVault(req: Request) {
  const body = await req.text();
  const stub = getVaultStub();
  return runInDurableObject(stub, async (instance) => {
    const vault = { idFromName: () => stub.id, get: () => instance } as unknown as Env["VAULT"];
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(req.url, {
      method: req.method, headers: req.headers, body,
    }), { ...typedEnv, VAULT: vault }, ctx);
    await waitOnExecutionContext(ctx);
    return new Response(await response.text(), response);
  });
}

async function callTool(name: string, args: Record<string, unknown> = {}, insideVault = false) {
  const { status, json } = await rpc("tools/call", { name, arguments: args }, 1, { insideVault });
  expect(status).toBe(200);
  return json!.result as { isError: boolean; structuredContent?: Record<string, any>; content: any[] };
}

function callRejectedTool(name: string, args: Record<string, unknown>) {
  return callTool(name, args, true);
}

function getVaultStub(name = "primary") {
  return typedEnv.VAULT.get(typedEnv.VAULT.idFromName(name));
}

async function createJoinedPair(tag: string) {
  const start = (
    await callTool("start_bridge_handoff", {
      role: "cowork",
      title: `Case ${tag}`,
      message: `Staged ${tag}`,
      operation_key: `start-${tag}`,
    })
  ).structuredContent!;
  const join = (
    await callTool("join_bridge_handoff", {
      role: "work",
      code: start.code,
      operation_key: `join-${tag}`,
    })
  ).structuredContent!;
  return {
    code: start.code as string,
    startMsgId: start.message_id as string,
    cwTok: start.session_token as string,
    wkTok: join.session_token as string,
  };
}

async function subscribeWork(code: string, wkTok: string, url = VALID_CB, secret = VALID_SECRET, ttlMs?: number, includeToken = false) {
  mockWebhook(url, (opts) => ({
    statusCode: 200,
    data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
  }));
  const params: Record<string, unknown> = {
    name: "bridge.work_requested",
    arguments: { code, session_token: wkTok, ...(includeToken ? { include_request_token: true } : {}) },
    delivery: { mode: "webhook", url, secret },
  };
  if (ttlMs !== undefined) params.ttlMs = ttlMs;
  const res = await rpc("events/subscribe", params);
  expect(res.json!.error).toBeUndefined();
  return res.json!.result as { id: string; refreshBefore: string };
}

type WebhookReply = (request: { body: string; headers: Record<string, string> }) =>
  { statusCode: number; data: string };
const pendingWebhooks: { url: string; reply: (request: Request) => Promise<Response> }[] = [];
const unexpectedWebhooks: string[] = [];

function mockWebhook(url: string, response: number | WebhookReply, data = "", init: ResponseInit = {}) {
  pendingWebhooks.push({
    url,
    async reply(request) {
      if (typeof response === "number") return new Response(data, { ...init, status: response });
      const result = response({ body: await request.text(), headers: Object.fromEntries(request.headers) });
      return new Response(result.data, { status: result.statusCode });
    },
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
    const request = new Request(input, init);
    const index = pendingWebhooks.findIndex(mock => request.method === "POST" && mock.url === request.url);
    if (index < 0) {
      unexpectedWebhooks.push(request.method + " " + request.url);
      throw new Error("Unexpected outbound request");
    }
    return pendingWebhooks.splice(index, 1)[0].reply(request);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(unexpectedWebhooks.splice(0)).toEqual([]);
  expect(pendingWebhooks.splice(0).map(mock => mock.url)).toEqual([]);
});

describe("Crossdesk Cloudflare Worker + SQLite Durable Object", () => {
  it("enforces HTTP contract, strict media type, MCP protocol header, JSON-RPC envelopes, Origin, size caps, and negotiation", async () => {
    // 404 on unknown/wrong path
    for (const p of ["/", "/mcp", "/mcp/wrong_token_0123456789abcdef_0000"]) {
      const r = await exports.default.fetch(`https://crossdesk.test${p}`, { method: "POST" });
      expect(r.status).toBe(404);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }

    // 405 on GET
    const getRes = await exports.default.fetch(`https://crossdesk.test${MCP_PATH}`, { method: "GET" });
    expect(getRes.status).toBe(405);

    // 403 on cross-origin browser Origin header (missing Origin from MCP servers is allowed)
    const originRes = await exports.default.fetch(`https://crossdesk.test${MCP_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }),
    });
    expect(originRes.status).toBe(403);

    // 415 on non-JSON content-type AND JSON media-type lookalikes
    for (const badCt of [
      "text/plain",
      "application/json-patch+json",
      "text/plain; x=application/json",
      "application/jsonx",
    ]) {
      const ctRes = await exports.default.fetch(`https://crossdesk.test${MCP_PATH}`, {
        method: "POST",
        headers: { "content-type": badCt },
        body: "{}",
      });
      expect(ctRes.status, badCt).toBe(415);
    }

    // MCP-Protocol-Version header: unsupported -> 400, supported -> 200
    const badProto = await rpc("ping", {}, 1, { headers: { "mcp-protocol-version": "1999-01-01" } });
    expect(badProto.status).toBe(400);
    const okProto = await rpc("ping", {}, 1, { headers: { "mcp-protocol-version": "2025-06-18" } });
    expect(okProto.status).toBe(200);

    // 413 on oversized body
    const bigRes = await exports.default.fetch(`https://crossdesk.test${MCP_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "a".repeat(1024 * 1024 + 1),
    });
    expect(bigRes.status).toBe(413);

    // 202 on notifications and valid client JSON-RPC responses
    const notif = await rpc("notifications/initialized", {}, null);
    expect(notif.status).toBe(202);
    for (const validResp of [
      { jsonrpc: "2.0", id: 9, result: {} },
      { jsonrpc: "2.0", id: "resp-1", error: { code: -32000, message: "client err" } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "bad" } },
    ]) {
      const r = await exports.default.fetch(`https://crossdesk.test${MCP_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validResp),
      });
      expect(r.status).toBe(202);
    }

    // 400 on invalid request IDs (never echoed!) and malformed client response envelopes
    for (const badEnv of [
      { jsonrpc: "2.0", id: { bad: 1 }, method: "ping" },
      { jsonrpc: "2.0", id: [1], method: "ping" },
      { jsonrpc: "2.0", id: true, method: "ping" },
      { jsonrpc: "2.0", id: null, method: "ping" },
      { jsonrpc: "2.0", id: 1, method: "ping", result: {} },
      { jsonrpc: "2.0", result: {} }, // missing id
      { jsonrpc: "2.0", id: null, result: {} }, // null id not allowed on success response
      { jsonrpc: "2.0", id: 1, result: "scalar" }, // scalar result not allowed on MCP success response
      { jsonrpc: "2.0", id: 1, result: null }, // null result not allowed
      { jsonrpc: "2.0", id: 1, result: [] }, // array result not allowed
      { jsonrpc: "2.0", id: 1, result: {}, error: { code: -1, message: "both" } },
      { jsonrpc: "2.0", id: 1, error: "not-an-object" },
      { jsonrpc: "2.0", id: { bad: 1 }, result: {} },
    ]) {
      const r = await exports.default.fetch(`https://crossdesk.test${MCP_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(badEnv),
      });
      expect(r.status, JSON.stringify(badEnv)).toBe(400);
      const body = (await r.json()) as Record<string, any>;
      expect(body.id).toBeNull();
      expect(body.error.code).toBe(-32600);
    }

    // initialize negotiates supported version and falls back cleanly on unknown version
    const initKnown = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(initKnown.headers.get("cache-control")).toBe("no-store");
    expect(initKnown.json!.result.protocolVersion).toBe("2025-06-18");
    expect(initKnown.json!.result.capabilities.events).toEqual({});

    const claudeVersion = "2025-11-25";
    const claudeHeaders = { headers: { "mcp-protocol-version": claudeVersion } };
    const claudeInit = await rpc("initialize", { protocolVersion: claudeVersion }, 1, claudeHeaders);
    expect(claudeInit.json!.result.protocolVersion).toBe(claudeVersion);
    const claudeGuide = await rpc("tools/call", {
      name: "get_bridge_guide", arguments: { role: "cowork" },
    }, 2, claudeHeaders);
    expect(claudeGuide.json!.result.structuredContent.name).toBe("chat-bridge-cowork");

    const initUnknown = await rpc("initialize", { protocolVersion: "1999-01-01" });
    expect(initUnknown.json!.result.protocolVersion).toBe("2025-03-26");

    // tools/list, events/list, get_bridge_guide
    const tools = (await rpc("tools/list")).json!.result.tools;
    expect(tools.length).toBe(14);
    const events = (await rpc("events/list")).json!.result.events;
    expect(events.map((e: any) => e.name)).toEqual(["bridge.work_requested", "bridge.cowork_joined"]);

    const wg = (await callTool("get_bridge_guide", { role: "work" })).structuredContent!;
    const cg = (await callTool("get_bridge_guide", { role: "cowork" })).structuredContent!;
    expect(wg.guide).toBe(WORK_GUIDE.guide);
    expect(cg.guide).toBe(COWORK_GUIDE.guide);
    const toolDescription = (name: string) => tools.find((tool: { name: string }) => tool.name === name)!.description;
    for (const entry of [
      initKnown.json!.result.instructions, cg.description, cg.guide,
      toolDescription("request_bridge_work"), toolDescription("get_bridge_work_result"),
    ]) {
      expect(entry).toContain("gpt");
      expect(entry).toContain("지피티");
    }
    expect(cg.guide).toContain("지피티 답 왔어?");
    expect(cg.guide).toContain("GPT가 뭐야?");
    expect(initKnown.json!.result.instructions).toContain("Crossdesk [<CODE>] Work 요청");
    expect(wg.guide).toContain("Crossdesk [<CODE>] Work 요청");
    expect(wg.guide).toContain("Do **not** create a `bridge.cowork_joined` automation unless");
    // Both packaged skills can agree with a stale server guide. Check the actual
    // client-facing instructions, tool descriptions and event descriptions too.
    const guidance = [
      initKnown.json!.result.instructions,
      wg.description,
      wg.guide,
      cg.description,
      cg.guide,
      ...tools.map((tool: { description: string }) => tool.description),
      ...events.map((event: { description: string }) => event.description),
    ];
    for (const entry of guidance) {
      expect(entry).not.toMatch(/\bsynthetic\b|\btest[- ]only\b|\btest connector\b/i);
    }

    // Invalid wait_profile rejected
    const badProfile = await callRejectedTool("wait_bridge_work_reply", {
      session_token: "any",
      message_id: "bridge_msg_1",
      wait_profile: "invalid",
    });
    expect(badProfile.isError).toBe(true);
  });

  it("keeps the original exercise across join, status and independent HTML drafts without an event subscription", async () => {
    const source = "가상 문제: 각 70°, 70°, 40°인 삼각형에서 같은 크기의 두 각에 ○표 하세요.";
    const args = { role: "work", title: "삼각형 연습", message: source, operation_key: crypto.randomUUID() };
    const start = (await callTool("start_bridge_handoff", args)).structuredContent!;
    const join = (await callTool("join_bridge_handoff", {
      role: "cowork", code: start.code, operation_key: crypto.randomUUID(),
    })).structuredContent!;
    expect(join.messages).toContainEqual(expect.objectContaining({ message_id: start.message_id, body: source }));
    const recovery = (await callTool("start_bridge_handoff", { ...args, existing_code: start.code })).structuredContent!;
    expect(recovery.code === start.code && recovery.session_token === start.session_token).toBe(true);
    const unusedKey = crypto.randomUUID();
    const unavailable = (await callTool("start_bridge_handoff", {
      ...args, existing_code: start.code, operation_key: unusedKey,
    })).structuredContent!;
    expect(unavailable).toEqual({ status: "invitation_unavailable" });
    const unstaged = await runInDurableObject(getVaultStub(), async (_inst, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM bridge_invitation WHERE start_key = ?", unusedKey).one().n);
    expect(unstaged).toBe(0);
    const status = (await callTool("get_bridge_work_status", { session_token: recovery.session_token })).structuredContent!;
    expect(status).toMatchObject({ joined: true, work_subscription_active: false });

    const posted = (await callTool("send_bridge_message", {
      session_token: recovery.session_token, message: source + " 각각 반응형 HTML을 만들어 비교합시다.",
      reply_to: start.message_id, operation_key: crypto.randomUUID(),
    })).structuredContent!;
    const received = (await callTool("read_bridge_handoff", {
      session_token: join.session_token, message_id: posted.message_id,
    })).structuredContent!;
    expect(received.requested_message.body).toContain(source);
    const answer = {
      session_token: join.session_token, message: "<html><title>삼각형 연습</title></html>",
      reply_to: posted.message_id, operation_key: `cowork-reply:${posted.message_id}`,
    };
    const reply = (await callTool("send_bridge_message", answer)).structuredContent!;
    expect((await callTool("send_bridge_message", answer)).structuredContent?.message_id).toBe(reply.message_id);
    const checked = (await callTool("read_bridge_handoff", { session_token: recovery.session_token })).structuredContent!;
    expect(checked.messages).toContainEqual(expect.objectContaining({
      body: answer.message, sender: "cowork", reply_to: posted.message_id,
    }));
  });

  it("keeps file transfer optional on text-only deployments", async () => {
    const ctx = createExecutionContext();
    async function withoutBucket(method: string, params = {}) {
      const request = new Request("https://crossdesk.test" + MCP_PATH, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const res = await worker.fetch(request, { ...typedEnv, FILES: undefined }, ctx);
      return (await res.json() as any).result;
    }
    expect((await withoutBucket("tools/list")).tools).toHaveLength(13);
    expect((await withoutBucket("tools/call", { name: "get_bridge_guide", arguments: { role: "cowork" } }))
      .structuredContent.file_transfer_enabled).toBe(false);
    expect((await withoutBucket("tools/call", { name: "prepare_bridge_file" })).isError).toBe(true);
    await waitOnExecutionContext(ctx);
  });

  it("transfers exact file bytes and replies under the event's one-request grant", async () => {
    const { code, cwTok, wkTok } = await createJoinedPair("binary");
    await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET, undefined, true);
    const source = { session_token: cwTok, filename: "표.txt", operation_key: "file-a", byte_length: 5, sha256: await sha256Hex("Draft") };
    const reserve = async (args: Record<string,unknown>) => {
      const res = await callTool("prepare_bridge_file", args);
      expect(res.isError).toBe(false);
      return res.structuredContent!;
    };
    const file = await reserve(source);
    expect((await reserve(source)).upload_url === file.upload_url).toBe(true);
    for (const patch of [{ byte_length: 10_000_000 }, { filename: "../a" }, { sha256: "0".repeat(64) }]) {
      expect((await callRejectedTool("prepare_bridge_file", { ...source, ...patch })).isError).toBe(true);
    }
    const get = (url: string, method = "GET") => exports.default.fetch(url, { method });
    const put = (url: string, body: string) => exports.default.fetch(url, { method: "PUT", body });
    expect((await get(file.download_url)).status).toBe(404);
    const ctx = createExecutionContext();
    const noVault = { idFromName() { throw new Error("An invalid file URL reached the vault"); } } as unknown as Env["VAULT"];
    const rotated = { ...typedEnv, VAULT: noVault, BRIDGE_TOKEN: "test-rotation".repeat(4) };
    expect((await worker.fetch(new Request(file.download_url), rotated, ctx)).status).toBe(404);
    const changed = file.upload_url.slice(0, -1) + (file.upload_url.endsWith("0") ? "1" : "0");
    expect((await worker.fetch(new Request(changed), { ...typedEnv, VAULT: noVault }, ctx)).status).toBe(404);
    expect((await get(file.upload_url)).status).toBe(405);
    expect((await put(file.download_url, "Draft")).status).toBe(405);
    expect((await put(file.upload_url, "draft")).status).toBe(422);
    expect((await put(file.upload_url, "drafts")).status).toBe(413);
    expect((await put(file.upload_url, "Draft")).status).toBe(204);
    expect((await put(file.upload_url, "Draft")).status).toBe(204);
    expect((await put(file.upload_url, "other")).status).toBe(422);
    let eventToken = "";
    mockWebhook(VALID_CB, opts => {
      eventToken = JSON.parse(opts.body).data.request_token;
      return { statusCode: 200, data: "{}" };
    });
    const sent = (await callTool("request_bridge_work", {
      session_token: cwTok, operation_key: "edit-file", message: file.download_url,
    })).structuredContent!;
    const event = { session_token: eventToken, message_id: sent.message_id };
    const read = (await callTool("read_bridge_handoff", event)).structuredContent!;
    const download = await get(read.requested_message.body);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await download.text()).toBe("Draft");
    const edit = { ...event, filename: "revision.txt", operation_key: "rev-1", byte_length: 8, sha256: await sha256Hex("Reviewed") };
    expect((await callRejectedTool("prepare_bridge_file", { ...edit, message_id: "other" })).isError).toBe(true);
    const revision = await reserve(edit);
    expect((await put(revision.upload_url, "Reviewed")).status).toBe(204);
    const unused = await reserve({ ...edit, operation_key: "unused" });
    await callTool("complete_bridge_work", { ...event, reply: revision.download_url });
    expect((await put(unused.upload_url, "Reviewed")).status).toBe(404);
    expect((await callRejectedTool("prepare_bridge_file", edit)).isError).toBe(true);
    const result = (await callTool("get_bridge_work_result", { session_token: cwTok, message_id: sent.message_id })).structuredContent!;
    expect(await (await get(result.reply.body)).text()).toBe("Reviewed");
    expect(await (await get(file.download_url)).text()).toBe("Draft");
    const bucket = typedEnv.FILES!;
    const objectKey = "crossdesk-files/" + new URL(file.download_url).pathname.split("/")[3];
    expect(await bucket.head(objectKey) !== null).toBe(true);
    const stub = getVaultStub();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE bridge_file SET expires=0 WHERE code=?", code);
    });
    expect((await get(file.download_url)).status).toBe(404);
    expect((await put(file.upload_url, "Draft")).status).toBe(404);
    await runDurableObjectAlarm(stub);
    expect(await bucket.head(objectKey)).toBeNull();
  });

  it("relays complete 100k documents both ways, pages the exact event and preserves private file links", async () => {
    const sourceLink = "https://drive.google.com/open?id=synthetic-original&resourcekey=synthetic";
    const revisionLink = "https://drive.google.com/open?id=synthetic-revision";
    const source = ("가".repeat(4095) + "🌱" + sourceLink + "\n").padEnd(99_997, "문") + "끝  ";
    expect(source.length).toBe(100_000);
    const started = (await callTool("start_bridge_handoff", {
      role: "work", title: "Synthetic OA", message: source, operation_key: "source-oa",
    })).structuredContent!;
    const joined = (await callTool("join_bridge_handoff", {
      role: "cowork", code: started.code, operation_key: "join-oa",
    })).structuredContent!;
    expect(joined.messages[0]).toMatchObject({ body: null, body_length: 100_000, next_offset: 0 });
    expect((await callTool("get_bridge_work_status", { session_token: joined.session_token })).structuredContent?.unread_peer_message_ids)
      .toContain(started.message_id);
    async function reconstruct(token: string, id: string, parent = false) {
      let offset: number | null = 0;
      let text = "";
      while (offset !== null) {
        const get = await callTool("read_bridge_handoff", { session_token: token, message_id: id, body_offset: offset,
          ...(parent ? { page_source: "reply_to" } : {}) });
        expect(get.isError).toBe(false);
        const page = get.structuredContent!;
        expect(page.body_offset).toBe(text.length);
        expect(page.text.length).toBeLessThanOrEqual(4096);
        text += page.text;
        offset = page.next_offset;
      }
      return text;
    }
    expect(await reconstruct(joined.session_token, started.message_id)).toBe(source);
    const post = { session_token: joined.session_token, message: source, reply_to: started.message_id, operation_key: "oa-post" };
    const peerPost = (await callTool("send_bridge_message", post)).structuredContent!;
    expect((await callTool("send_bridge_message", post)).structuredContent?.message_id).toBe(peerPost.message_id);
    expect(await reconstruct(started.session_token, peerPost.message_id)).toBe(source);
    expect((await callRejectedTool("send_bridge_message", { ...post, message: source+"X" })).isError).toBe(true);
    await subscribeWork(started.code, started.session_token, VALID_CB, VALID_SECRET, undefined, true);
    let payload: Record<string,string> = {};
    mockWebhook(VALID_CB, opts => { payload = JSON.parse(String(opts.body)).data; return { statusCode: 200, data: "" }; });
    const request = (await callTool("request_bridge_work", { ...post, operation_key: "oa-request" })).structuredContent!;
    expect(request.status).toBe("delivered");
    const event = { session_token: payload.request_token, message_id: request.message_id };
    const view = (await callTool("read_bridge_handoff", event)).structuredContent!;
    expect(view.requested_message).toMatchObject({ body: null, next_offset: 0 });
    expect(view.reply_to_message).toMatchObject({ body: null, next_offset: 0 });
    const firstParent = (await callTool("read_bridge_handoff", { session_token: event.session_token,
      message_id: view.reply_to_message.next_page_id })).structuredContent!;
    expect(firstParent.message_id).toBe(started.message_id);
    expect(firstParent.text).toBe(source.slice(0, 4095));
    expect((await callTool("read_bridge_handoff", { session_token: event.session_token, message_id: firstParent.next_page_id }))
      .structuredContent?.text.startsWith("🌱")).toBe(true);
    expect((await callRejectedTool("read_bridge_handoff", { ...event, message_id: peerPost.message_id, body_offset: 0 })).isError).toBe(true);
    expect((await callRejectedTool("read_bridge_handoff", { ...event, body_offset: 4096 })).isError).toBe(true);
    expect(await reconstruct(event.session_token, request.message_id)).toBe(source);
    expect(await reconstruct(event.session_token, request.message_id, true)).toBe(source);
    const html = ("<!doctype html><html><body>" + revisionLink).padEnd(99_985, "검") + "</body></html>\n";
    expect(html.length).toBe(100_000);
    const done = (await callTool("complete_bridge_work", { ...event, reply: html })).structuredContent!;
    const resultArgs = { session_token: joined.session_token, message_id: request.message_id };
    const result = (await callTool("get_bridge_work_result", resultArgs)).structuredContent!;
    expect(result.reply).toMatchObject({ message_id: done.reply_id, body: null, next_offset: 0 });
    expect(result.html_file.sha256).toBe(await sha256Hex(html));
    expect(result.timing.cowork_first_read_at).toBeNull();
    expect(await reconstruct(joined.session_token, done.reply_id)).toBe(html);
    expect((await callTool("get_bridge_work_result", resultArgs)).structuredContent?.timing.cowork_first_read_at).toBeTruthy();
    expect((await callRejectedTool("read_bridge_handoff", { ...event, body_offset: 0 })).isError).toBe(true);
    const outsider = await createJoinedPair("oa-outsider");
    expect((await callRejectedTool("read_bridge_handoff", { session_token: outsider.cwTok, message_id: done.reply_id, body_offset: 0 })).isError).toBe(true);
    await runInDurableObject(getVaultStub(), async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at = 0 WHERE message_id = ?", done.reply_id);
    });
    expect((await callRejectedTool("read_bridge_handoff", { session_token: joined.session_token, message_id: done.reply_id, body_offset: 0 })).isError).toBe(true);
  });

  it("matches conversational checks to the right request, preserves unread deadlines, and never sends a second event", async () => {
    const { code, cwTok, wkTok } = await createJoinedPair("conversational-check");
    await subscribeWork(code, wkTok);
    const lookup = async (args: Record<string, unknown> = {}) =>
      (await callTool("get_bridge_work_result", { session_token: cwTok, ...args })).structuredContent!;
    const submit = async (message: string, key: string) => {
      mockWebhook(VALID_CB, 200, "");
      return (await callTool("request_bridge_work", { session_token: cwTok, message, operation_key: key })).structuredContent!.message_id;
    };
    const edit = await submit("OA 문서 수정, 내부 문서 예시", "edit");
    const summary = await submit("요약 부탁", "summary");
    const choices = await lookup();
    expect(choices.status).toBe("select_request");
    expect(choices.request_choices.map((r: any) => r.task_kind)).toEqual(["요약", "문서 수정"]);
    expect(JSON.stringify(choices)).not.toContain("내부 문서");
    const pending = await lookup({ message_id: edit, status_only: true });
    expect(pending.work_first_read_at).toBeNull();
    expect(pending.request_expires_at).toBeTruthy();
    expect(pending.reply_expires_at).toBeUndefined();
    await callTool("read_bridge_handoff", { session_token: wkTok, message_id: edit });
    expect((await lookup({ message_id: edit, status_only: true })).work_first_read_at).toBeTruthy();
    await callTool("complete_bridge_work", { session_token: wkTok, message_id: summary, reply: "요약 완료" });
    const available = await lookup({ message_id: summary, status_only: true });
    expect(available.status).toBe("reply_available");
    expect(available.reply).toBeUndefined();
    expect((await lookup()).status).toBe("select_request"); // Older open and newer unread.
    expect((await lookup({ list_recent: true })).request_choices).toHaveLength(2);
    const again = await lookup({ message_id: summary, status_only: true });
    expect(again.reply_expires_at).toBe(available.reply_expires_at);
    const read = await lookup({ message_id: summary });
    expect(read.reply.body).toBe("요약 완료");
    expect(read.timing.work_first_read_at).toBeNull(); // Only the completion marked it read.
    expect(Date.parse(read.reply_expires_at)).toBeLessThan(Date.parse(available.reply_expires_at));
    expect((await lookup()).message_id).toBe(edit);
    const later = await submit("계산 요청", "late");
    await runInDurableObject(getVaultStub(), async (_instance, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at=1 WHERE message_id IN (?,?)", edit, later);
    });
    expect((await lookup({ message_id: later })).expired_item).toBe("request");
    expect((await lookup()).message_id).toBe(summary); // An expired request does not hide an available answer.
    await runInDurableObject(getVaultStub(), async (_instance, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at=1 WHERE message_id=?", read.reply.message_id);
    });
    expect((await lookup({ message_id: summary, status_only: true })).expired_item).toBe("reply");
    expect((await callRejectedTool("get_bridge_work_result", { session_token: wkTok, list_recent: true })).isError).toBe(true);
    expect((await callRejectedTool("get_bridge_work_result", { session_token: cwTok, message_id: edit, list_recent: true })).isError).toBe(true);
  });

  it("waits for a file reply past ten minutes and stops waiting at fifteen minutes from creation", async () => {
    const { code, cwTok, wkTok } = await createJoinedPair("fifteen-minute-file-wait");
    await subscribeWork(code, wkTok);
    const cwStatus = (await callTool("get_bridge_work_status", { session_token: cwTok })).structuredContent!;
    const wkStatus = (await callTool("get_bridge_work_status", { session_token: wkTok })).structuredContent!;
    expect(cwStatus.attachment_handoff).toContain("save the exact original bytes once");
    expect(wkStatus).not.toHaveProperty("attachment_handoff");
    const workflow = cwStatus.document_workflow;
    expect(workflow).toContain("Work 수정본 1개를 Cowork가 열어 검토");
    expect(workflow).toContain("양쪽 수정본 2개");
    expect(workflow).toContain("Work 회신 전에는 Cowork 사본을 만들거나 올리지");
    expect(wkStatus).not.toHaveProperty("document_workflow");
    mockWebhook(VALID_CB, 200, "");
    const request = { session_token: cwTok, message: "Synthetic file review", operation_key: "file-wait" };
    const sent = (await callTool("request_bridge_work", request)).structuredContent!;
    expect(sent.status).toBe("delivered");
    expect(sent.document_workflow).toBe(workflow);
    const replay = (await callTool("request_bridge_work", request)).structuredContent!;
    expect(replay).toMatchObject({ status: "already_delivered", message_id: sent.message_id, document_workflow: workflow });
    const resumed = await callTool("resume_bridge_work", { session_token: cwTok, message_id: sent.message_id });
    expect(resumed.structuredContent).toMatchObject({ status: "already_delivered", document_workflow: workflow });
    const waitArgs = { session_token: cwTok, message_id: sent.message_id, wait_profile: "file" };
    async function setRequestAge(seconds: number) {
      const createdAt = new Date(Date.now() - seconds * 1000).toISOString();
      await runInDurableObject(getVaultStub(), async (_inst, state) => {
        state.storage.sql.exec("UPDATE bridge_work_request SET created_at = ? WHERE message_id = ?", createdAt, sent.message_id);
      });
    }

    await setRequestAge(605);
    const pending = (await callTool("wait_bridge_work_reply", waitArgs)).structuredContent!;
    expect(pending.status).toBe("awaiting_reply");
    expect(pending.document_workflow).toBe(workflow);
    expect(pending.wait_budget_exhausted).toBeUndefined();

    await setRequestAge(900);
    const atDeadline = (await callTool("wait_bridge_work_reply", waitArgs)).structuredContent!;
    expect(atDeadline).toMatchObject({ status: "awaiting_reply", wait_budget_exhausted: true, document_workflow: workflow });
    await callTool("complete_bridge_work", { session_token: wkTok, message_id: sent.message_id, reply: "Done" });
    expect((await callTool("wait_bridge_work_reply", waitArgs)).structuredContent?.status).toBe("completed");
  }, 30_000);

  it.each(["complete", "lateRenewal", "legacy", "upgrade", "rotate", "unsubscribe", "expire"] as const)("handles Work event delivery and its authorization (%s)", async (end) => {
    const { code, wkTok, cwTok } = await createJoinedPair(end);
    const original = await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET, undefined, end !== "legacy" && end !== "upgrade");
    const subArgs = {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok, include_request_token: true },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
    };
    if (end === "upgrade") {
      const oldStatus = await callTool("get_bridge_work_status", { session_token: wkTok });
      expect(oldStatus.structuredContent?.work_event_request_token_enabled).toBe(false);
      const upgraded = await rpc("events/subscribe", subArgs);
      expect(upgraded.json!.result.id).toBe(original.id);
    }
    const message = "가상 문제: 70°, 70°, 40°인 삼각형을 반응형 HTML로 표현하세요.";
    let payload: Record<string, string> = {};
    mockWebhook(VALID_CB, opts => {
      payload = JSON.parse(String(opts.body)).data;
      return { statusCode: 200, data: "" };
    });
    const sent = (await callTool("request_bridge_work", { session_token: cwTok, message, operation_key: end })).structuredContent!;
    expect(sent.status).toBe("delivered");
    if (end === "legacy") {
      expect(payload).toEqual({ code, message_id: sent.message_id });
      const legacyRead = await callTool("read_bridge_handoff", { session_token: wkTok, message_id: sent.message_id });
      expect(legacyRead.structuredContent?.requested_message.body).toBe(message);
      return;
    }
    const event = { session_token: payload.request_token, message_id: sent.message_id };
    const renewal = await rpc("events/subscribe", subArgs);
    expect(renewal.json!.error).toBeUndefined();
    const eventRead = (await callTool("read_bridge_handoff", event)).structuredContent!;
    expect(eventRead.requested_message.body).toBe(message);
    expect(eventRead.html_delivery).toContain("raw reply");
    if (end === "lateRenewal") {
      await runInDurableObject(getVaultStub(), async (_inst, state) => {
        state.storage.sql.exec("UPDATE event_subscription SET expires = ? WHERE name = ?",
          Date.now() / 1000 - 1, `bridge.work_requested:${code}`);
      });
    }
    if (end === "complete" || end === "lateRenewal" || end === "upgrade") {
      const read = (await callTool("read_bridge_handoff", { session_token: wkTok, message_id: sent.message_id })).structuredContent!;
      expect(read.html_delivery).toContain("author the complete document once");
      const html = '\n<!doctype html><html><meta name="viewport" content="width=device-width,initial-scale=1"><title>삼각형 연습</title><button>70°</button></html>\n';
      const tooLong = "<!doctype html><html>" + "x".repeat(100000) + "</html>";
      expect((await callRejectedTool("complete_bridge_work", { ...event, reply: tooLong })).isError).toBe(true);
      const reply = (await callTool("complete_bridge_work", { ...event, reply: html })).structuredContent!;
      const result = (await callTool("wait_bridge_work_reply", {
        session_token: cwTok, message_id: sent.message_id, wait_profile: "file",
      })).structuredContent!;
      expect(result.status).toBe("completed");
      expect(result.reply).toMatchObject({ message_id: reply.reply_id, reply_to: sent.message_id, body: html });
      expect(result.html_file).toEqual({
        filename: "work.html", utf8_bytes: new TextEncoder().encode(html).length, sha256: await sha256Hex(html),
      });
      expect(Date.parse(result.timing.reply_saved_at)).toBeLessThanOrEqual(Date.parse(result.timing.cowork_first_read_at));
      const again = (await callTool("get_bridge_work_result", { session_token: cwTok, message_id: sent.message_id })).structuredContent!;
      expect(again.timing).toEqual(result.timing);
      return;
    }
    if (end === "rotate") {
      await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET_2, undefined, true);
    } else if (end === "unsubscribe") {
      expect((await rpc("events/unsubscribe", subArgs)).json!.error).toBeUndefined();
    } else {
      // Simulate arrival after the grant deadline with a still-valid lease and case.
      const afterDeadline = Date.now() + 3601_000;
      await runInDurableObject(getVaultStub(), async (_inst, state) => {
        state.storage.sql.exec("UPDATE event_subscription SET expires = ? WHERE name = ?",
          afterDeadline / 1000 + 900, `bridge.work_requested:${code}`);
        state.storage.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?",
          afterDeadline / 1000 + 900, sent.message_id);
      });
      vi.spyOn(Date, "now").mockReturnValue(afterDeadline);
    }
    try {
      expect((await callRejectedTool("read_bridge_handoff", event)).isError).toBe(true);
      expect((await callRejectedTool("complete_bridge_work", { ...event, reply: "late" })).isError).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("enforces callback host allowlist, canonicalization, challenge verification, 300s cache, and revision fencing", async () => {
    const { code, wkTok } = await createJoinedPair("sub-sec");

    for (const badUrl of [
      "https://evil.example.com/hook",
      "http://connectors.api.openai.com/hook",
      "https://connectors.api.openai.com:8443/hook",
      "https://127.0.0.1/hook",
      "https://0177.0.0.1/hook",
      "https://[::1]/hook",
      "https://connectors.api.openai.com/hook#frag",
    ]) {
      const res = await rpc("events/subscribe", {
        name: "bridge.work_requested",
        arguments: { code, session_token: wkTok },
        delivery: { mode: "webhook", url: badUrl, secret: VALID_SECRET },
      });
      expect(res.json!.error?.code, badUrl).toBe(-32602);
    }

    // Wrong challenge -> -32015 challenge_failed
    mockWebhook(VALID_CB, 200, JSON.stringify({ challenge: "wrong" }));
    const wrongChal = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
    });
    expect(wrongChal.json!.error?.code).toBe(-32015);
    expect(wrongChal.json!.error?.data?.reason).toBe("challenge_failed");

    // 302 redirect on challenge -> -32015 (manual redirect never followed)
    mockWebhook(VALID_CB, 302, "", { headers: { location: "https://internal.example/steal" } });
    const redirChal = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
    });
    expect(redirChal.json!.error?.code).toBe(-32015);

    // Valid challenge with HMAC verification + URL canonicalization (:443 uppercase host -> canonical)
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";
    mockWebhook(VALID_CB, (opts) => {
      capturedBody = String(opts.body);
      capturedHeaders = Object.fromEntries(
        Object.entries(opts.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      const parsed = JSON.parse(capturedBody);
      return { statusCode: 200, data: JSON.stringify({ challenge: parsed.challenge }) };
    });

    const okSub = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok },
      delivery: {
        mode: "webhook",
        url: "https://CONNECTORS.API.OPENAI.COM:443/webhooks/work",
        secret: VALID_SECRET,
      },
      ttlMs: 60_000,
    });
    expect(okSub.json!.result.id).toMatch(/^sub_/);
    expect(await verifyWebhookSignature(capturedHeaders, capturedBody)).toBe(true);

    // Renewal within 300s with identical canonical URL + secret takes commit_direct (no outbound fetch!)
    const renewDirect = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
      ttlMs: 60_000,
    });
    expect(renewDirect.json!.result.id).toBe(okSub.json!.result.id);

    // Revision fencing: unsubscribe during in-flight verification prevents late commit from restoring subscription
    const stub = getVaultStub();
    await stub.unsubscribe("bridge.work_requested", { code, session_token: wkTok }, VALID_CB);
    const secretB64 = VALID_SECRET.slice(6);
    const prep = await stub.prepareSubscribe(
      "bridge.work_requested",
      { code, session_token: wkTok },
      VALID_CB,
      secretB64,
      60_000,
    );
    expect(prep.action).toBe("verify");
    await stub.unsubscribe("bridge.work_requested", { code, session_token: wkTok }, VALID_CB);
    await runInDurableObject(stub, async (instance) => {
      await expect(() => instance.commitSubscribe(
        "bridge.work_requested",
        { code, session_token: wkTok },
        prep.eventKey,
        prep.subscriptionId,
        VALID_CB,
        secretB64,
        prep.ttlSeconds,
        prep.expectedRevision,
        null,
        prep.workRequest,
      )).rejects.toThrow(/changed during callback verification/i);
    });
  });

  it("runs full signed delivery, versioned keyed HMAC storage, immediate request purge, read grace, wait_bridge_work_reply, and alarm cleanup", async () => {
    const { code, cwTok, wkTok } = await createJoinedPair("e2e-full");
    await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET, undefined, true);

    let webhookPayload: any = null;
    let webhookHeaders: Record<string, string> = {};
    let webhookBodyStr = "";
    mockWebhook(VALID_CB, (opts) => {
      webhookBodyStr = String(opts.body);
      webhookHeaders = Object.fromEntries(
        Object.entries(opts.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      webhookPayload = JSON.parse(webhookBodyStr);
      return { statusCode: 200, data: "" };
    });
    const req = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "33 + 49",
        operation_key: "op-calc-1",
      })
    ).structuredContent!;
    expect(req.status).toBe("delivered");
    expect(await verifyWebhookSignature(webhookHeaders, webhookBodyStr)).toBe(true);
    expect(webhookPayload.name).toBe("bridge.work_requested");
    expect(webhookPayload.data).toEqual({ code, message_id: req.message_id, request_token: expect.any(String) });
    const eventArgs = { session_token: webhookPayload.data.request_token, message_id: webhookPayload.data.message_id };
    const eventRead = (await callTool("read_bridge_handoff", eventArgs)).structuredContent!;
    expect(eventRead.messages).toEqual([eventRead.requested_message]);
    expect(eventRead.requested_message.body).toBe("33 + 49");
    expect(await callRejectedTool("read_bridge_handoff", { session_token: eventArgs.session_token })).toMatchObject({ isError: true });
    expect((await callRejectedTool("get_bridge_work_status", eventArgs)).isError).toBe(true);
    expect((await callRejectedTool("read_bridge_handoff", { ...eventArgs, message_id: "another-request" })).isError).toBe(true);
    expect(JSON.stringify(req).includes(eventArgs.session_token)).toBe(false);

    // Stored hash is versioned keyed HMAC (v2:...), NOT raw unsalted SHA-256
    const rawSha = await sha256Hex("33 + 49");
    const stub = getVaultStub();
    const storedHash = await runInDurableObject(stub, async (_inst: CrossdeskVault, state) => {
      return state.storage.sql
        .exec<{ body_sha256: string }>("SELECT body_sha256 FROM bridge_message WHERE message_id = ?", req.message_id)
        .one().body_sha256;
    });
    expect(storedHash.startsWith("v2:")).toBe(true);
    expect(storedHash).not.toBe(rawSha);

    // Complete work -> request body immediately purged; read_bridge_handoff triggers Cowork first-read grace,
    // and wait_bridge_work_reply returns reply through public tool
    const done = (
      await callTool("complete_bridge_work", {
        ...eventArgs,
        reply: "82",
      })
    ).structuredContent!;
    expect(done.status).toBe("completed");
    expect((await callTool("complete_bridge_work", { ...eventArgs, reply: "retry" })).structuredContent)
      .toEqual({ status: "already_completed", reply_id: done.reply_id });

    const handoff = (await callTool("read_bridge_handoff", { session_token: cwTok })).structuredContent!;
    expect(handoff.messages.some((m: any) => m.message_id === done.reply_id && m.body === "82")).toBe(true);
    const afterReadMeta = await runInDurableObject(stub, async (_inst, state) => {
      const r = state.storage.sql
        .exec<{ first_read_at: number | null }>(
          "SELECT first_read_at FROM bridge_work_request WHERE message_id = ?",
          req.message_id,
        )
        .one();
      const m = state.storage.sql
        .exec<{ created_at: number; purge_at: number }>(
          "SELECT created_at, purge_at FROM bridge_message WHERE message_id = ?",
          done.reply_id,
        )
        .one();
      return { firstReadAt: r.first_read_at, graceSpan: m.purge_at - m.created_at };
    });
    expect(afterReadMeta.firstReadAt).not.toBeNull();
    expect(afterReadMeta.graceSpan).toBeLessThanOrEqual(905);

    const waited = (
      await callTool("wait_bridge_work_reply", {
        session_token: cwTok,
        message_id: req.message_id,
        wait_profile: "short",
      })
    ).structuredContent!;
    expect(waited.status).toBe("completed");
    expect(waited.reply.body).toBe("82");

    // Repeated completion even AFTER reply body is purged still returns the original reply_id
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?", 1, done.reply_id);
      state.storage.sql.exec("UPDATE bridge_invitation SET title_purge_at = ? WHERE code = ?", 1, code);
      state.storage.sql.exec(
        "UPDATE event_subscription SET expires = ?, secret_purge_at = ? WHERE name = ?",
        1,
        1,
        `bridge.work_requested:${code}`,
      );
    });
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const alarmProof = await runInDurableObject(stub, async (_inst, state) => {
      const replyBody = state.storage.sql
        .exec<{ body: string | null }>("SELECT body FROM bridge_message WHERE message_id = ?", done.reply_id)
        .one().body;
      const titleVal = state.storage.sql
        .exec<{ title: string | null }>("SELECT title FROM bridge_invitation WHERE code = ?", code)
        .one().title;
      const subSecret = state.storage.sql
        .exec<{ secret_b64: string | null }>(
          "SELECT secret_b64 FROM event_subscription WHERE name = ?",
          `bridge.work_requested:${code}`,
        )
        .one().secret_b64;
      return { replyBody, titleVal, subSecret };
    });
    expect(alarmProof).toEqual({ replyBody: null, titleVal: null, subSecret: null });

    const repeatComplete = (
      await callTool("complete_bridge_work", {
        session_token: wkTok,
        message_id: req.message_id,
        reply: "82",
      })
    ).structuredContent!;
    expect(repeatComplete).toEqual({ status: "already_completed", reply_id: done.reply_id });

    const resAfterPurge = (
      await callTool("get_bridge_work_result", { session_token: cwTok, message_id: req.message_id })
    ).structuredContent!;
    expect(resAfterPurge.status).toBe("expired");
  });

  it("fences outbound sends on revocation, replacement, and same-destination secret change, while preserving unchanged renewals and same-lease resume", async () => {
    const { code, cwTok, wkTok } = await createJoinedPair("fencing");
    const stub = getVaultStub();
    await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET, 60_000);

    // 1. Revocation between claim and send: independently prove ZERO fetch() calls via spy!
    //    Also verify a late recordDeliveryOutcome(delivered=true) from a send that already started cannot overwrite revocation!
    const planRevoke = await stub.prepareWorkRequest(cwTok, "will revoke before send", "op-rev-send", null);
    expect(planRevoke.action).toBe("deliver");
    await stub.unsubscribe("bridge.work_requested", { code, session_token: wkTok }, VALID_CB);
    const revokeSpy = vi.spyOn(globalThis, "fetch");
    try {
      const afterRevoke = await stub.executeWorkDelivery(planRevoke.delivery!, 8000);
      expect(afterRevoke.status).toBe("subscription_revoked");
      expect(revokeSpy).toHaveBeenCalledTimes(0);
    } finally {
      revokeSpy.mockRestore();
    }
    const lateWorkOutcome = await stub.recordDeliveryOutcome(
      code,
      planRevoke.delivery!.message_id,
      planRevoke.delivery!.subscription_id,
      planRevoke.delivery!.attempt_id,
      planRevoke.delivery!.attempt_binding_rev,
      true,
      200,
    );
    expect(lateWorkOutcome.status).toBe("subscription_revoked");

    // 1a. Expired Work claim BEFORE any retry replaces it: MUST NOT call fetch()!
    await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET, 60_000);
    const expClaimPlan = await stub.prepareWorkRequest(cwTok, "expired claim no send", "op-exp-claim-1", null);
    expect(expClaimPlan.action).toBe("deliver");
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE bridge_work_request SET lease_until = ? WHERE message_id = ?",
        1,
        expClaimPlan.delivery!.message_id,
      );
    });
    const expClaimSpy = vi.spyOn(globalThis, "fetch");
    try {
      const expClaimRes = await stub.executeWorkDelivery(expClaimPlan.delivery!, 8000);
      expect(expClaimRes.status).toBe("delivery_retryable");
      expect(expClaimSpy).toHaveBeenCalledTimes(0);
    } finally {
      expClaimSpy.mockRestore();
    }

    // 1b. 410 terminal rejection purges body & blocks completion; 429 retryable + expired-lease retry (DO restart) succeeds!
    mockWebhook(VALID_CB, 410, "gone");
    const rej = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "reject 410",
        operation_key: "op-410-1",
      })
    ).structuredContent!;
    expect(rej.status).toBe("delivery_rejected");
    const badComp = await callRejectedTool("complete_bridge_work", {
      session_token: wkTok,
      message_id: rej.message_id,
      reply: "nope",
    });
    expect(badComp.isError).toBe(true);

    // Expired lease (simulating DO restart mid-send) allows retry with new attempt_id, while old attempt is fenced
    const restartPlan = await stub.prepareWorkRequest(cwTok, "retry after restart", "op-restart-1", null);
    expect(restartPlan.action).toBe("deliver");
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE bridge_work_request SET lease_until = ? WHERE message_id = ?",
        1,
        restartPlan.delivery!.message_id,
      );
    });
    mockWebhook(VALID_CB, 200, "");
    const retryAfterRestart = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "retry after restart",
        operation_key: "op-restart-1",
      })
    ).structuredContent!;
    expect(retryAfterRestart.status).toBe("delivered");
    // Stale pre-restart attempt outcome (e.g. 410) cannot overwrite delivered status
    const staleRestart = await stub.recordDeliveryOutcome(
      code,
      restartPlan.delivery!.message_id,
      restartPlan.delivery!.subscription_id,
      restartPlan.delivery!.attempt_id,
      restartPlan.delivery!.attempt_binding_rev,
      false,
      410,
    );
    expect(staleRestart.status).toBe("already_delivered");

    // 2. Same-destination secret change between claim and send: old-secret send is fenced (no fetch!), retry uses new secret!
    const planSecret = await stub.prepareWorkRequest(cwTok, "secret rotate test", "op-sec-send", null);
    expect(planSecret.action).toBe("deliver");

    // Change secret for the SAME URL before executeWorkDelivery runs
    await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET_2, 60_000);
    // Old attempt must NOT send (verified independently with fetch spy!)
    const secSpy = vi.spyOn(globalThis, "fetch");
    try {
      const fencedSecret = await stub.executeWorkDelivery(planSecret.delivery!, 8000);
      expect(fencedSecret.status).toBe("delivery_retryable");
      expect(secSpy).toHaveBeenCalledTimes(0);
    } finally {
      secSpy.mockRestore();
    }

    // Retrying with same operation key sends signed with VALID_SECRET_2!
    let sigHeaders: Record<string, string> = {};
    let sigBody = "";
    mockWebhook(VALID_CB, (opts) => {
      sigBody = String(opts.body);
      sigHeaders = Object.fromEntries(
        Object.entries(opts.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
      );
      return { statusCode: 200, data: "" };
    });
    const retryOk = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "secret rotate test",
        operation_key: "op-sec-send",
      })
    ).structuredContent!;
    expect(retryOk.status).toBe("delivered");
    expect(await verifyWebhookSignature(sigHeaders, sigBody, VALID_SECRET_RAW_2)).toBe(true);

    // 3. Unchanged renewal between claim and send PRESERVES callback binding and allows delivery!
    const planRenew = await stub.prepareWorkRequest(cwTok, "unchanged renew", "op-unchanged-renew", null);
    expect(planRenew.action).toBe("deliver");
    // Direct renewal (same URL + same secret VALID_SECRET_2, within 300s) -> commit_direct, binding_revision preserved
    const directRenew = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET_2 },
      ttlMs: 60_000,
    });
    expect(directRenew.json!.error).toBeUndefined();

    mockWebhook(VALID_CB, 200, "");
    const positiveSpy = vi.spyOn(globalThis, "fetch");
    try {
      const renewDelivered = await stub.executeWorkDelivery(planRenew.delivery!, 8000);
      expect(renewDelivered.status).toBe("delivered");
      expect(positiveSpy).toHaveBeenCalledTimes(1);
    } finally {
      positiveSpy.mockRestore();
    }

    // 4. Same-lease resume_bridge_work through public MCP tool after lease expiry -> renewal -> resume!
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE event_subscription SET expires = ?, verified_at = ? WHERE name = ?",
        1,
        1,
        `bridge.work_requested:${code}`,
      );
    });
    const queued = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "resume me after renew",
        operation_key: "op-resume-1",
      })
    ).structuredContent!;
    expect(queued.status).toBe("awaiting_subscription_renewal");

    // Renew SAME subscription URL (with fresh challenge verification since verified_at expired) -> resume_bridge_work delivers cleanly!
    await subscribeWork(code, wkTok, VALID_CB, VALID_SECRET_2, 60_000);
    mockWebhook(VALID_CB, 200, "");
    const resumed = (
      await callTool("resume_bridge_work", {
        session_token: cwTok,
        message_id: queued.message_id,
      })
    ).structuredContent!;
    expect(resumed.status).toBe("delivered");

    // 5. Join-notice revocation between claim and send + late outcome fencing after replacement
    const wkStart = (
      await callTool("start_bridge_handoff", {
        role: "work",
        title: "Join Fence Case",
        message: "Join test",
        operation_key: "wk-join-fence-1",
      })
    ).structuredContent!;
    mockWebhook("https://connectors.api.openai.com/webhooks/join", (opts) => ({
      statusCode: 200,
      data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
    }));
    await rpc("events/subscribe", {
      name: "bridge.cowork_joined",
      arguments: { code: wkStart.code, session_token: wkStart.session_token },
      delivery: { mode: "webhook", url: "https://connectors.api.openai.com/webhooks/join", secret: VALID_SECRET },
    });

    const joinRes = await stub.joinBridgeHandoff("cowork", wkStart.code, "cw-join-fence-1");
    expect(joinRes.joinNotice).toBeDefined();
    // 5a. Expired join-notice claim BEFORE any retry replaces it -> ZERO fetch() calls!
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_connection SET lease_until = ? WHERE code = ?", 1, wkStart.code);
    });
    const expJoinSpy = vi.spyOn(globalThis, "fetch");
    try {
      const expJoinRes = await stub.executeJoinNoticeDelivery(joinRes.joinNotice!, 8000);
      expect(expJoinRes.status).toBe("delivery_cancelled");
      expect(expJoinSpy).toHaveBeenCalledTimes(0);
    } finally {
      expJoinSpy.mockRestore();
    }

    // 5b. Re-claim join notice, then unsubscribe BEFORE executeJoinNoticeDelivery -> ZERO fetch() calls, delivered=0!
    const joinRes2 = await stub.joinBridgeHandoff("cowork", wkStart.code, "cw-join-fence-1");
    expect(joinRes2.joinNotice).toBeDefined();
    await stub.unsubscribe(
      "bridge.cowork_joined",
      { code: wkStart.code, session_token: wkStart.session_token },
      "https://connectors.api.openai.com/webhooks/join",
    );
    const revJoinSpy = vi.spyOn(globalThis, "fetch");
    try {
      const cancelledNotice = await stub.executeJoinNoticeDelivery(joinRes2.joinNotice!, 8000);
      expect(cancelledNotice.status).toBe("delivery_cancelled");
      expect(revJoinSpy).toHaveBeenCalledTimes(0);
    } finally {
      revJoinSpy.mockRestore();
    }

    // Late finishJoinNoticeDelivery(delivered=true) from a replaced/revoked attempt MUST NOT commit delivered=1
    const lateCommit = await stub.finishJoinNoticeDelivery(
      wkStart.code,
      joinRes2.joinNotice!.attempt_id,
      joinRes2.joinNotice!.attempt_binding_rev,
      true,
    );
    expect(lateCommit.committed).toBe(false);
    const deliveredFlag = await runInDurableObject(stub, async (_inst, state) => {
      return state.storage.sql
        .exec<{ delivered: number }>("SELECT delivered FROM bridge_connection WHERE code = ? AND role = 'cowork'", wkStart.code)
        .one().delivered;
    });
    expect(deliveredFlag).toBe(0);
  });

  it("enforces idle deadlines and unclaimed invite expiry BEFORE alarm, unified work expiry, and exact-ID read beyond 100 messages", async () => {
    const stub = getVaultStub();

    // 1. Unclaimed expired invitation does NOT expose staged body BEFORE alarm runs
    const unclaimed = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "Secret Before Alarm",
        message: "Must never leak after invite expiry",
        operation_key: "op-unclaimed-pre-alarm",
      })
    ).structuredContent!;
    await runInDurableObject(stub, async (_inst, state) => {
      // Invite expired, while bridge_message.purge_at is still 1 hour in the future and NO alarm ran!
      state.storage.sql.exec("UPDATE bridge_invitation SET expires = ? WHERE code = ?", 1, unclaimed.code);
    });
    const preAlarmRead = (
      await callTool("read_bridge_handoff", { session_token: unclaimed.session_token })
    ).structuredContent!;
    expect(preAlarmRead.title).toBe("");
    expect(preAlarmRead.messages).toEqual([]);
    const preAlarmStatus = (
      await callTool("get_bridge_work_status", { session_token: unclaimed.session_token })
    ).structuredContent!;
    expect(preAlarmStatus.status).toBe("invitation_expired");

    // 1b. Cross-case cleanup regression: expired invitation token paired with ANOTHER case's code MUST reject
    //     WITHOUT erasing the unrelated case's title or messages!
    const expWorkOrigin = (
      await callTool("start_bridge_handoff", {
        role: "work",
        title: "Expired Work Invite",
        message: "Expired msg",
        operation_key: "op-cross-exp-a",
      })
    ).structuredContent!;
    const victimCase = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "Victim Live Title",
        message: "Victim Live Body",
        operation_key: "op-cross-victim-b",
      })
    ).structuredContent!;
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_invitation SET expires = ? WHERE code = ?", 1, expWorkOrigin.code);
    });
    const crossSubRes = await rpc("events/subscribe", {
      name: "bridge.cowork_joined",
      arguments: { code: victimCase.code, session_token: expWorkOrigin.session_token },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
    }, 1, { insideVault: true });
    expect(crossSubRes.json!.error?.code).toBe(-32602);
    const victimRead = (
      await callTool("read_bridge_handoff", { session_token: victimCase.session_token })
    ).structuredContent!;
    expect(victimRead.title).toBe("Victim Live Title");
    expect(victimRead.messages[0]?.body).toBe("Victim Live Body");

    // 2. Idle case past CASE_IDLE_SECONDS cannot be revived BEFORE alarm runs (membership, join, commitSubscribe, start replay)
    const idlePair = await createJoinedPair("idle-pre-alarm");
    const thirtyDays = 30 * 24 * 60 * 60;
    await runInDurableObject(stub, async (_inst, state) => {
      const lastActive = Date.now() / 1000 - thirtyDays + 60;
      state.storage.sql.exec("UPDATE bridge_invitation SET last_active = ? WHERE code = ?", lastActive, idlePair.code);
    });
    const beforeDeadline = await callTool("get_bridge_work_status", { session_token: idlePair.cwTok });
    expect(beforeDeadline.structuredContent?.joined).toBe(true);
    const idlePrep = await stub.prepareSubscribe(
      "bridge.work_requested",
      { code: idlePair.code, session_token: idlePair.wkTok },
      VALID_CB,
      VALID_SECRET.slice(6),
      60_000,
    );
    await runInDurableObject(stub, async (_inst, state) => {
      const lastActive = Math.floor(Date.now() / 1000) - thirtyDays;
      state.storage.sql.exec("UPDATE bridge_invitation SET last_active = ? WHERE code = ?", lastActive, idlePair.code);
    });
    // commitSubscribe rejects idle-expired case and deletes it
    await runInDurableObject(stub, async (instance) => {
      await expect(() => instance.commitSubscribe(
        "bridge.work_requested",
        { code: idlePair.code, session_token: idlePair.wkTok },
        idlePrep.eventKey,
        idlePrep.subscriptionId,
        VALID_CB,
        VALID_SECRET.slice(6),
        idlePrep.ttlSeconds,
        idlePrep.expectedRevision,
        null,
        idlePrep.workRequest,
      )).rejects.toThrow(/session token/i);
    });

    const idleRead = await callRejectedTool("read_bridge_handoff", { session_token: idlePair.cwTok });
    expect(idleRead.isError).toBe(true);
    // Start replay with same operation key creates a NEW case instead of reviving the dead case
    const freshStart = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "Case idle-pre-alarm",
        message: "Staged idle-pre-alarm",
        operation_key: "start-idle-pre-alarm",
      })
    ).structuredContent!;
    expect(freshStart.code).not.toBe(idlePair.code);

    // Idle unclaimed case also fails join_bridge_handoff before alarm
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_invitation SET last_active = ? WHERE code = ?", 1, freshStart.code);
    });
    const idleJoin = (
      await callTool("join_bridge_handoff", {
        role: "work",
        code: freshStart.code,
        operation_key: "join-idle-dead",
      })
    ).structuredContent!;
    expect(idleJoin.status).toBe("invitation_unavailable");

    // Idle alarm cleanup deletes all related rows
    const alarmIdlePair = await createJoinedPair("idle-alarm-del");
    await subscribeWork(alarmIdlePair.code, alarmIdlePair.wkTok);
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_invitation SET last_active = ? WHERE code = ?", 1, alarmIdlePair.code);
    });
    await runDurableObjectAlarm(stub);
    const idleRemaining = await runInDurableObject(stub, async (_inst, state) => {
      const inv = state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM bridge_invitation WHERE code = ?", alarmIdlePair.code)
        .one().c;
      const sub = state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM event_subscription WHERE name LIKE ?", `%:${alarmIdlePair.code}`)
        .one().c;
      return { inv, sub };
    });
    expect(idleRemaining).toEqual({ inv: 0, sub: 0 });

    // 3. Unified work expiry: expired pending AND expired delivered requests cannot be completed before alarm,
    //    and fast completion while live & pending succeeds!
    const expPair = await createJoinedPair("unified-exp");
    await subscribeWork(expPair.code, expPair.wkTok);

    // 3a. Expired pending request -> complete_bridge_work rejects BEFORE alarm/poll
    mockWebhook(VALID_CB, 503, "retry");
    const expPending = (
      await callTool("request_bridge_work", {
        session_token: expPair.cwTok,
        message: "expires pending",
        operation_key: "op-exp-pending",
      })
    ).structuredContent!;
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?", 1, expPending.message_id);
    });
    const compPending = await callRejectedTool("complete_bridge_work", {
      session_token: expPair.wkTok,
      message_id: expPending.message_id,
      reply: "too late",
    });
    expect(compPending.isError).toBe(true);
    expect(compPending.content[0].text).toMatch(/expired/i);

    // 3b. Delivered request past body TTL (no reply) -> transitions to expired (not stuck open!)
    mockWebhook(VALID_CB, 200, "");
    const expDelivered = (
      await callTool("request_bridge_work", {
        session_token: expPair.cwTok,
        message: "expires delivered",
        operation_key: "op-exp-delivered",
      })
    ).structuredContent!;
    expect(expDelivered.status).toBe("delivered");
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?", 1, expDelivered.message_id);
    });
    const compDelivered = await callRejectedTool("complete_bridge_work", {
      session_token: expPair.wkTok,
      message_id: expDelivered.message_id,
      reply: "too late delivered",
    });
    expect(compDelivered.isError).toBe(true);
    const resDelivered = (
      await callTool("get_bridge_work_result", { session_token: expPair.cwTok })
    ).structuredContent!;
    expect(resDelivered.status).toBe("expired");

    // 3c. Fast completion before receipt recording succeeds while live
    const fastPlan = await stub.prepareWorkRequest(expPair.cwTok, "fast work", "op-fast-1", null);
    expect(fastPlan.action).toBe("deliver");
    const fastDone = (
      await callTool("complete_bridge_work", {
        session_token: expPair.wkTok,
        message_id: fastPlan.delivery!.message_id,
        reply: "fast answer",
      })
    ).structuredContent!;
    expect(fastDone.status).toBe("completed");
    // Subsequent delivery execution sees already_completed and makes ZERO outbound fetches
    const afterFast = await stub.executeWorkDelivery(fastPlan.delivery!, 8000);
    expect(afterFast.status).toBe("already_completed");

    // 4. Exact-ID read when >100 newer live messages exist in the same case
    const capPair = await createJoinedPair("cap-100");
    await subscribeWork(capPair.code, capPair.wkTok);
    mockWebhook(VALID_CB, 200, "");
    const oldReq = (
      await callTool("request_bridge_work", {
        session_token: capPair.cwTok,
        message: "EXACT_NEEDLE_TASK_105",
        operation_key: "op-needle-1",
      })
    ).structuredContent!;

    // Seed 105 newer live messages in the same case
    await runInDurableObject(stub, async (_inst, state) => {
      const now = Date.now() / 1000;
      for (let i = 0; i < 105; i++) {
        state.storage.sql.exec(
          `INSERT INTO bridge_message
             (code, message_id, sender, body, body_sha256, body_len, operation_key, reply_to, created_at, purge_at)
           VALUES (?, ?, 'cowork', ?, 'v2:dummy', 10, ?, NULL, ?, ?)`,
          capPair.code,
          `bridge_msg_filler_${i}`,
          `filler ${i}`,
          `filler-op-${i}`,
          now + i * 0.001,
          now + 3600,
        );
      }
    });

    // Default read keeps 100-message cap (oldReq dropped out)
    const defaultRead = (
      await callTool("read_bridge_handoff", { session_token: capPair.wkTok })
    ).structuredContent!;
    expect(defaultRead.messages.length).toBe(100);
    expect(defaultRead.messages.some((m: any) => m.message_id === oldReq.message_id)).toBe(false);

    // Exact-ID read retrieves oldReq cleanly AND lets Work complete it!
    const exactRead = (
      await callTool("read_bridge_handoff", { session_token: capPair.wkTok, message_id: oldReq.message_id })
    ).structuredContent!;
    expect(exactRead.requested_message.body).toBe("EXACT_NEEDLE_TASK_105");
    expect(exactRead.messages.some((m: any) => m.message_id === oldReq.message_id)).toBe(true);

    const exactDone = (
      await callTool("complete_bridge_work", {
        session_token: capPair.wkTok,
        message_id: oldReq.message_id,
        reply: "needle solved",
      })
    ).structuredContent!;
    expect(exactDone.status).toBe("completed");

    // Cross-case message_id is rejected
    const crossRead = await callRejectedTool("read_bridge_handoff", {
      session_token: expPair.wkTok,
      message_id: oldReq.message_id,
    });
    expect(crossRead.isError).toBe(true);
  });

  it("migrates populated round-one SQLite schema (NOT NULL secret_b64 + raw SHA-256), scrubs via alarm, and survives BRIDGE_TOKEN rotation", async () => {
    const upgradeStub = getVaultStub("round1-upgrade-test");
    const now = Date.now() / 1000;
    const rawMsgSha = await sha256Hex("legacy round1 body");

    // Seed exact round-one schema (with NOT NULL secret_b64 and no secret_purge_at / no vault_meta)
    await runInDurableObject(upgradeStub, async (inst: CrossdeskVault, state) => {
      state.storage.sql.exec(`
        DROP TABLE IF EXISTS vault_meta;
        DROP TABLE IF EXISTS event_subscription_revision;
        DROP TABLE IF EXISTS event_subscription;
        DROP TABLE IF EXISTS bridge_work_request;
        DROP TABLE IF EXISTS bridge_connection;
        DROP TABLE IF EXISTS bridge_message;
        DROP TABLE IF EXISTS bridge_invitation;

        CREATE TABLE event_subscription (
          name TEXT PRIMARY KEY,
          id TEXT NOT NULL,
          url TEXT NOT NULL,
          secret_b64 TEXT NOT NULL,
          expires REAL NOT NULL,
          verified_at REAL NOT NULL
        );
        CREATE TABLE bridge_invitation (
          code TEXT PRIMARY KEY,
          sender TEXT NOT NULL,
          title TEXT,
          start_key TEXT NOT NULL,
          sender_token TEXT NOT NULL UNIQUE,
          expires REAL NOT NULL,
          join_key TEXT,
          recipient_token TEXT UNIQUE,
          last_active REAL NOT NULL,
          UNIQUE (sender, start_key)
        );
        CREATE TABLE bridge_message (
          code TEXT NOT NULL,
          message_id TEXT PRIMARY KEY,
          sender TEXT NOT NULL,
          body TEXT,
          body_sha256 TEXT NOT NULL,
          body_len INTEGER NOT NULL,
          operation_key TEXT NOT NULL,
          reply_to TEXT,
          created_at REAL NOT NULL,
          purge_at REAL NOT NULL,
          purged_at REAL,
          UNIQUE (code, sender, operation_key)
        );
        CREATE TABLE bridge_connection (
          code TEXT NOT NULL,
          role TEXT NOT NULL,
          receipt_id TEXT NOT NULL UNIQUE,
          created_at REAL NOT NULL,
          delivered INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (code, role)
        );
        CREATE TABLE bridge_work_request (
          message_id TEXT PRIMARY KEY,
          code TEXT NOT NULL,
          created_at TEXT NOT NULL,
          delivery_status TEXT NOT NULL DEFAULT 'pending',
          http_status INTEGER,
          reply_message_id TEXT UNIQUE,
          queued_subscription_id TEXT,
          first_read_at REAL
        );
      `);

      state.storage.sql.exec(
        `INSERT INTO bridge_invitation (code, sender, title, start_key, sender_token, expires, join_key, recipient_token, last_active)
         VALUES ('R1UP', 'cowork', 'Legacy Case', 'r1-start', 'tok_cw_r1', ?, 'r1-join', 'tok_wk_r1', ?)`,
        now + 1800,
        now,
      );
      state.storage.sql.exec(
        `INSERT INTO bridge_message (code, message_id, sender, body, body_sha256, body_len, operation_key, reply_to, created_at, purge_at, purged_at)
         VALUES ('R1UP', 'bridge_msg_r1', 'cowork', NULL, ?, ?, 'r1-start', NULL, ?, ?, ?)`,
        rawMsgSha,
        "legacy round1 body".length,
        now - 100,
        now - 50,
        now - 50,
      );
      // Expired subscription due for credential scrub + active subscription with NONCANONICAL round-one URL + queued work!
      state.storage.sql.exec(
        `INSERT INTO event_subscription (name, id, url, secret_b64, expires, verified_at)
         VALUES ('bridge.cowork_joined:R1UP', 'sub_legacy_exp', ?, ?, ?, ?)`,
        VALID_CB_ALT,
        VALID_SECRET.slice(6),
        1,
        1,
      );
      state.storage.sql.exec(
        `INSERT INTO event_subscription (name, id, url, secret_b64, expires, verified_at)
         VALUES ('bridge.work_requested:R1UP', 'sub_legacy_active', ?, ?, ?, ?)`,
        "https://CONNECTORS.API.OPENAI.COM:443/webhooks/work",
        VALID_SECRET.slice(6),
        now + 1800,
        now,
      );
      state.storage.sql.exec(
        `INSERT INTO bridge_message (code, message_id, sender, body, body_sha256, body_len, operation_key, reply_to, created_at, purge_at)
         VALUES ('R1UP', 'bridge_msg_r1_queued', 'cowork', 'queued legacy task', ?, 18, 'r1-queued', NULL, ?, ?)`,
        await sha256Hex("queued legacy task"),
        now,
        now + 3600,
      );
      state.storage.sql.exec(
        `INSERT INTO bridge_work_request (message_id, code, created_at, delivery_status, queued_subscription_id)
         VALUES ('bridge_msg_r1_queued', 'R1UP', ?, 'waiting_subscription', 'sub_legacy_active')`,
        new Date(now * 1000).toISOString(),
      );

      // Set an existing alarm 12 hours in the future to prove migration moves it forward to the credential scrub deadline!
      await state.storage.setAlarm(Date.now() + 12 * 3600 * 1000);

      // Run real schema migration on the populated round-one database (test does NOT call setAlarm after this!)
      (inst as unknown as { initSchema(): void }).initSchema();
    });

    // Verify migration automatically pulled the alarm forward from +12h to imminent (~seconds from now)
    const scheduledAlarm = await runInDurableObject(upgradeStub, async (_inst, state) => {
      return await state.storage.getAlarm();
    });
    expect(scheduledAlarm).not.toBeNull();
    expect(scheduledAlarm!).toBeLessThan(Date.now() + 10_000);

    // Alarm MUST succeed (no NOT NULL constraint error!) and scrub the expired secret while preserving active one
    const alarmRan = await runDurableObjectAlarm(upgradeStub);
    expect(alarmRan).toBe(true);

    const migratedState = await runInDurableObject(upgradeStub, async (_inst, state) => {
      const expRow = state.storage.sql
        .exec<{ secret_b64: string | null }>(
          "SELECT secret_b64 FROM event_subscription WHERE name = 'bridge.cowork_joined:R1UP'",
        )
        .one();
      const actRow = state.storage.sql
        .exec<{ secret_b64: string | null; url: string }>(
          "SELECT secret_b64, url FROM event_subscription WHERE name = 'bridge.work_requested:R1UP'",
        )
        .one();
      return { expSecret: expRow.secret_b64, actSecretPresent: actRow.secret_b64 !== null, actUrl: actRow.url };
    });
    expect(migratedState).toEqual({ expSecret: null, actSecretPresent: true, actUrl: VALID_CB });

    // Replay of purged round-one message succeeds AND upgrades raw SHA-256 to v2:...
    const replayR1 = await upgradeStub.startBridgeHandoff("cowork", "Legacy Case", "legacy round1 body", "r1-start");
    expect(replayR1.code).toBe("R1UP");
    expect(replayR1.status).toBe("already_sent");
    const upgradedHash = await runInDurableObject(upgradeStub, async (_inst, state) => {
      return state.storage.sql
        .exec<{ body_sha256: string }>("SELECT body_sha256 FROM bridge_message WHERE message_id = 'bridge_msg_r1'")
        .one().body_sha256;
    });
    expect(upgradedHash.startsWith("v2:")).toBe(true);

    // Active legacy subscription (originally noncanonical URL!) renews cleanly with the EXACT SAME subscription ID
    // AND queued work stays ready_to_resume (not subscription_changed), and unsubscribe deletes it cleanly!
    const prepRenew = await upgradeStub.prepareSubscribe(
      "bridge.work_requested",
      { code: "R1UP", session_token: "tok_wk_r1" },
      VALID_CB,
      VALID_SECRET.slice(6),
      60_000,
    );
    expect(prepRenew.subscriptionId).toBe("sub_legacy_active");
    expect(prepRenew.action).toBe("commit_direct");
    await upgradeStub.commitSubscribe(
      "bridge.work_requested",
      { code: "R1UP", session_token: "tok_wk_r1" },
      prepRenew.eventKey,
      prepRenew.subscriptionId,
      VALID_CB,
      VALID_SECRET.slice(6),
      prepRenew.ttlSeconds,
      prepRenew.expectedRevision,
      prepRenew.verifiedAt ?? null,
      prepRenew.workRequest,
    );
    const legacyQueuedRes = await upgradeStub.getBridgeWorkResult("tok_cw_r1", "bridge_msg_r1_queued");
    expect(legacyQueuedRes.status).toBe("ready_to_resume");

    await upgradeStub.unsubscribe("bridge.work_requested", { code: "R1UP", session_token: "tok_wk_r1" }, VALID_CB);
    const afterLegacyUnsub = await runInDurableObject(upgradeStub, async (_inst, state) => {
      return state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM event_subscription WHERE name = 'bridge.work_requested:R1UP'")
        .one().c;
    });
    expect(afterLegacyUnsub).toBe(0);

    // BRIDGE_TOKEN rotation: worker.fetch with a brand new BRIDGE_TOKEN preserves idempotency and active subscriptions!
    const rotatedToken = "rotated_bridge_token_0123456789abcdef_NEW";
    const dummyCtx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const rotatedEnv: Env = { ...typedEnv, BRIDGE_TOKEN: rotatedToken };

    // Create a case under old TOKEN, then replay & renew under rotatedToken!
    const rotPair = await createJoinedPair("tok-rot");
    const origSub = await subscribeWork(rotPair.code, rotPair.wkTok, VALID_CB, VALID_SECRET, 60_000);

    // Old path fails with 404 under rotatedEnv
    const oldPathRes = await worker.fetch(
      new Request(`https://crossdesk.test${MCP_PATH}`, { method: "POST" }),
      rotatedEnv,
      dummyCtx,
    );
    expect(oldPathRes.status).toBe(404);

    // Exact start replay under rotatedToken succeeds (does NOT fail with "different invitation/message"!)
    const replayUnderNew = await worker.fetch(
      new Request(`https://crossdesk.test/mcp/${rotatedToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "start_bridge_handoff",
            arguments: {
              role: "cowork",
              title: "Case tok-rot",
              message: "Staged tok-rot",
              operation_key: "start-tok-rot",
            },
          },
        }),
      }),
      rotatedEnv,
      dummyCtx,
    );
    expect(replayUnderNew.status).toBe(200);
    const replayJson = (await replayUnderNew.json()) as Record<string, any>;
    expect(replayJson.result.isError).toBe(false);
    expect(replayJson.result.structuredContent.code).toBe(rotPair.code);

    // Active subscription renewal under rotatedToken keeps the SAME subscription ID (does NOT block!)
    const renewUnderNew = await worker.fetch(
      new Request(`https://crossdesk.test/mcp/${rotatedToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "events/subscribe",
          params: {
            name: "bridge.work_requested",
            arguments: { code: rotPair.code, session_token: rotPair.wkTok },
            delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
            ttlMs: 60_000,
          },
        }),
      }),
      rotatedEnv,
      dummyCtx,
    );
    expect(renewUnderNew.status).toBe(200);
    const renewJson = (await renewUnderNew.json()) as Record<string, any>;
    expect(renewJson.error).toBeUndefined();
    expect(renewJson.result.id).toBe(origSub.id);

    // Malformed/short BRIDGE_TOKEN fails closed with 503
    for (const badTok of ["", "too-short", "invalid?token#with%badchars_0123456789"]) {
      const r = await worker.fetch(
        new Request("https://crossdesk.test/mcp/anything", { method: "POST" }),
        { ...typedEnv, BRIDGE_TOKEN: badTok },
        dummyCtx,
      );
      expect(r.status).toBe(503);
    }
  });

  it("supports Work-origin pre-join bridge.work_requested subscription, unclaimed expiry scrub, and opt-in recover_bridge_session", async () => {
    const stub = getVaultStub();

    // 1. Work starts a case and subscribes to BOTH bridge.work_requested (include_request_token=true) and bridge.cowork_joined BEFORE Cowork joins
    const wkStart = (
      await callTool("start_bridge_handoff", {
        role: "work",
        title: "Work Origin Pre-Join",
        message: "Original triangle problem from Work",
        operation_key: "wk-prejoin-1",
      })
    ).structuredContent!;
    expect(wkStart.work_connection.status).toBe("awaiting_peer_join");
    expect(wkStart.work_connection.work_subscription_active).toBe(false);

    // Subscribe bridge.work_requested BEFORE Cowork joins (restores Python baseline!)
    mockWebhook(VALID_CB, (opts) => ({
      statusCode: 200,
      data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
    }));
    const preWorkSub = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code: wkStart.code, session_token: wkStart.session_token, include_request_token: true },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
      ttlMs: 60_000,
    });
    expect(preWorkSub.json!.error).toBeUndefined();
    expect(preWorkSub.json!.result.id).toMatch(/^sub_/);

    // Subscribe bridge.cowork_joined too
    mockWebhook("https://connectors.api.openai.com/webhooks/join", (opts) => ({
      statusCode: 200,
      data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
    }));
    const preJoinSub = await rpc("events/subscribe", {
      name: "bridge.cowork_joined",
      arguments: { code: wkStart.code, session_token: wkStart.session_token },
      delivery: { mode: "webhook", url: "https://connectors.api.openai.com/webhooks/join", secret: VALID_SECRET },
      ttlMs: 60_000,
    });
    expect(preJoinSub.json!.error).toBeUndefined();

    // Pre-join get_bridge_work_status exposes subscription fields while keeping status=awaiting_peer_join
    const preStatus = (
      await callTool("get_bridge_work_status", { session_token: wkStart.session_token })
    ).structuredContent!;
    expect(preStatus.status).toBe("awaiting_peer_join");
    expect(preStatus.work_subscription_active).toBe(true);
    expect(preStatus.work_event_request_token_enabled).toBe(true);
    expect(preStatus.work_connection_notice_active).toBe(true);

    // Default deployment enables code recovery for 1-person convenience: joining role is still refused before claim,
    // while starting role recovers its exact existing token without rotation!
    const preRecoverCw = (
      await callTool("recover_bridge_session", { role: "cowork", code: wkStart.code })
    ).structuredContent!;
    expect(preRecoverCw.status).toBe("invitation_not_claimed");
    const preRecoverWk = (
      await callTool("recover_bridge_session", { role: "work", code: wkStart.code })
    ).structuredContent!;
    expect(preRecoverWk.status).toBe("recovered");
    expect(preRecoverWk.session_token).toBe(wkStart.session_token);

    // Cowork joins -> immediately sees work_connection.status === "ready"!
    mockWebhook("https://connectors.api.openai.com/webhooks/join", 200, "");
    const cwJoin = (
      await callTool("join_bridge_handoff", {
        role: "cowork",
        code: wkStart.code,
        operation_key: "cw-prejoin-join-1",
      })
    ).structuredContent!;
    expect(cwJoin.status).toBe("joined");
    expect(cwJoin.work_connection.status).toBe("ready");
    expect(cwJoin.work_connection.work_subscription_active).toBe(true);
    expect(cwJoin.work_connection.work_event_request_token_enabled).toBe(true);
    // Joining already delivered Work's initial message -> unread count is 0
    expect(cwJoin.work_connection.unread_peer_message_count).toBe(0);

    // Cowork immediately sends request_bridge_work -> delivers with request_token and Work completes it!
    let deliveredPayload: any = null;
    mockWebhook(VALID_CB, (opts) => {
      deliveredPayload = JSON.parse(String(opts.body));
      return { statusCode: 200, data: "" };
    });
    const cwReq = (
      await callTool("request_bridge_work", {
        session_token: cwJoin.session_token,
        message: "Build responsive HTML based on original triangle task",
        operation_key: "cw-prejoin-req-1",
        reply_to: wkStart.message_id,
      })
    ).structuredContent!;
    expect(cwReq.status).toBe("delivered");
    expect(typeof deliveredPayload.data.request_token).toBe("string");
    expect(deliveredPayload.data.request_token.startsWith("event1.")).toBe(true);

    // Scoped event1. read returns requested_message + single live reply_to_message parent (no unrelated mailbox dump!)
    const scopedRead = (
      await callTool("read_bridge_handoff", {
        session_token: deliveredPayload.data.request_token,
        message_id: cwReq.message_id,
      })
    ).structuredContent!;
    expect(scopedRead.requested_message.body).toBe("Build responsive HTML based on original triangle task");
    expect(scopedRead.messages.length).toBe(1);
    expect(scopedRead.reply_to_message.message_id).toBe(wkStart.message_id);
    expect(scopedRead.reply_to_message.body).toBe("Original triangle problem from Work");

    // Work completes with event1. token -> Work status has 0 unread (handled event doesn't stay unread!)
    const wkDone = (
      await callTool("complete_bridge_work", {
        session_token: deliveredPayload.data.request_token,
        message_id: cwReq.message_id,
        reply: "<html>work html</html>",
      })
    ).structuredContent!;
    expect(wkDone.status).toBe("completed");
    const wkStatusAfterEvent = (
      await callTool("get_bridge_work_status", { session_token: wkStart.session_token })
    ).structuredContent!;
    expect(wkStatusAfterEvent.unread_peer_message_count).toBe(0);

    // Cowork retrieves reply via wait_bridge_work_reply -> Cowork status has 0 unread (no repeated reply on next turn!)
    const cwWaited = (
      await callTool("wait_bridge_work_reply", {
        session_token: cwJoin.session_token,
        message_id: cwReq.message_id,
        wait_profile: "short",
      })
    ).structuredContent!;
    expect(cwWaited.status).toBe("completed");
    expect(cwWaited.unread_peer_message_count).toBe(0);
    expect(cwWaited.unread_peer_message_ids).toBeUndefined();
    const cwStatusAfterWait = (
      await callTool("get_bridge_work_status", { session_token: cwJoin.session_token })
    ).structuredContent!;
    expect(cwStatusAfterWait.unread_peer_message_count).toBe(0);

    // 2. Unclaimed expired Work-origin case scrubs pre-join subscriptions cleanly via alarm!
    const expWk = (
      await callTool("start_bridge_handoff", {
        role: "work",
        title: "Unclaimed Expiring Work Case",
        message: "Will expire before Cowork joins",
        operation_key: "wk-prejoin-exp-1",
      })
    ).structuredContent!;
    mockWebhook(VALID_CB, (opts) => ({
      statusCode: 200,
      data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
    }));
    await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code: expWk.code, session_token: expWk.session_token, include_request_token: true },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
    });
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_invitation SET expires = ? WHERE code = ?", 1, expWk.code);
    });
    await runDurableObjectAlarm(stub);
    const subCountAfterUnclaimedExp = await runInDurableObject(stub, async (_inst, state) => {
      return state.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM event_subscription WHERE name LIKE ?", `%:${expWk.code}`)
        .one().c;
    });
    expect(subCountAfterUnclaimedExp).toBe(0);

    // 3. Cowork-origin case STILL rejects bridge.work_requested before Work joins
    const cwUnjoined = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "Cowork Unjoined",
        message: "Waiting",
        operation_key: "cw-unjoined-sub-1",
      })
    ).structuredContent!;
    const badCwSub = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code: cwUnjoined.code, session_token: cwUnjoined.session_token },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
    }, 1, { insideVault: true });
    expect(badCwSub.json!.error?.code).toBe(-32602);

    // 4. Rate limit blocks >10 failed lookups/min, and explicit ALLOW_CODE_RECOVERY="false" disables recovery cleanly
    const optInStub = getVaultStub("recovery-optin-test");
    await runInDurableObject(optInStub, async (inst: CrossdeskVault) => {
      const s = await inst.startBridgeHandoff("work", "Opt-In Rec", "Hello", "optin-start-1");
      const preJoinCowork = await inst.recoverBridgeSession("cowork", s.code as string);
      expect(preJoinCowork.status).toBe("invitation_not_claimed");
      const recWk = await inst.recoverBridgeSession("work", s.code as string);
      expect(recWk.status).toBe("recovered");
      expect(recWk.session_token).toBe(s.session_token);

      const j = await inst.joinBridgeHandoff("cowork", s.code as string, "optin-join-1");
      const recCw = await inst.recoverBridgeSession("cowork", s.code as string);
      expect(recCw.status).toBe("recovered");
      expect(recCw.session_token).toBe(j.result.session_token);

      // 9 more failures (1 already happened on preJoinCowork) -> 10th total succeeds as unavailable, 11th hits rate limit!
      for (let i = 0; i < 9; i++) {
        const r = await inst.recoverBridgeSession("work", `NOPE000${i}`);
        expect(r.status).toBe("invitation_unavailable");
      }
      await expect(inst.recoverBridgeSession("work", "NOPE9999")).rejects.toThrow(/Too many failed recovery attempts/i);
    });

    const dummyCtx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const disabledRes = await worker.fetch(
      new Request(`https://crossdesk.test${MCP_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "recover_bridge_session", arguments: { role: "work", code: wkStart.code } },
        }),
      }),
      { ...typedEnv, ALLOW_CODE_RECOVERY: "false" },
      dummyCtx,
    );
    expect(disabledRes.status).toBe(200);
    const disabledJson = (await disabledRes.json()) as Record<string, any>;
    expect(disabledJson.result.isError).toBe(true);
    expect(disabledJson.result.content[0].text).toMatch(/disabled/i);
  });

  it("handles ambiguous 504 + natural expiry, preserves include_request_token across secret rotation, tracks per-message unread (>100 & exact-ID), and preserves unfinished request TTL", async () => {
    const stub = getVaultStub();
    const { code, startMsgId, cwTok, wkTok } = await createJoinedPair("ambig-unread");

    // 1. Subscribe with include_request_token=true
    mockWebhook(VALID_CB, (opts) => ({
      statusCode: 200,
      data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
    }));
    const subRes = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok, include_request_token: true },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET },
      ttlMs: 60_000,
    });
    expect(subRes.json!.error).toBeUndefined();

    // 2. Onboarding reply via send_bridge_message -> status & result show initial_work_reply_status='unread'
    const onboardReply = (
      await callTool("send_bridge_message", {
        session_token: wkTok,
        message: "Derived variable design draft from Work onboarding",
        operation_key: `work-onboard:${startMsgId}`,
        reply_to: startMsgId,
      })
    ).structuredContent!;
    expect(onboardReply.status).toBe("sent");

    const cwStatusUnread = (
      await callTool("get_bridge_work_status", { session_token: cwTok })
    ).structuredContent!;
    expect(cwStatusUnread.unread_peer_message_count).toBe(1);
    expect(cwStatusUnread.unread_peer_message_ids).toEqual([onboardReply.message_id]);
    expect(cwStatusUnread.initial_work_reply_status).toBe("unread");
    expect(cwStatusUnread.initial_work_reply_id).toBe(onboardReply.message_id);

    // Exact-ID read marks ONLY that onboarding reply read -> unread=0, initial_work_reply_status='read', grace tightened!
    const exactOnboardRead = (
      await callTool("read_bridge_handoff", { session_token: cwTok, message_id: onboardReply.message_id })
    ).structuredContent!;
    expect(exactOnboardRead.requested_message.body).toBe("Derived variable design draft from Work onboarding");
    const cwStatusAfterExact = (
      await callTool("get_bridge_work_status", { session_token: cwTok })
    ).structuredContent!;
    expect(cwStatusAfterExact.unread_peer_message_count).toBe(0);
    expect(cwStatusAfterExact.initial_work_reply_status).toBe("read");
    const onboardGrace = await runInDurableObject(stub, async (_inst, state) => {
      const m = state.storage.sql
        .exec<{ created_at: number; purge_at: number }>(
          "SELECT created_at, purge_at FROM bridge_message WHERE message_id = ?",
          onboardReply.message_id,
        )
        .one();
      return m.purge_at - m.created_at;
    });
    expect(onboardGrace).toBeLessThanOrEqual(905);

    // 3. Reading an unfinished automated Work request with Work's case token MUST NOT shorten its completion TTL!
    mockWebhook(VALID_CB, 200, "");
    const ttlReq = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "Keep my full 1h deadline when Work reads me",
        operation_key: "op-keep-ttl-1",
      })
    ).structuredContent!;
    const beforeReadPurge = await runInDurableObject(stub, async (_inst, state) => {
      return state.storage.sql
        .exec<{ purge_at: number }>("SELECT purge_at FROM bridge_message WHERE message_id = ?", ttlReq.message_id)
        .one().purge_at;
    });
    await callTool("read_bridge_handoff", { session_token: wkTok, message_id: ttlReq.message_id });
    const afterReadPurge = await runInDurableObject(stub, async (_inst, state) => {
      return state.storage.sql
        .exec<{ purge_at: number }>("SELECT purge_at FROM bridge_message WHERE message_id = ?", ttlReq.message_id)
        .one().purge_at;
    });
    expect(afterReadPurge).toBe(beforeReadPurge);
    // Complete it cleanly
    const ttlDone = (
      await callTool("complete_bridge_work", { session_token: wkTok, message_id: ttlReq.message_id, reply: "done" })
    ).structuredContent!;
    expect(ttlDone.status).toBe("completed");

    // 4. Ambiguous webhook receipt (HTTP 504 -> lease cleared) + natural subscription expiry WITHOUT renewal -> STILL completes!
    let ambigToken = "";
    mockWebhook(VALID_CB, (opts) => {
      ambigToken = JSON.parse(String(opts.body)).data.request_token;
      return { statusCode: 504, data: "gateway timeout after delivery" };
    });
    const ambigReq = (
      await callTool("request_bridge_work", {
        session_token: cwTok,
        message: "Ambiguous receipt + natural lease expiry task",
        operation_key: "op-ambig-exp-1",
      })
    ).structuredContent!;
    expect(ambigReq.status).toBe("delivery_retryable");
    expect(ambigToken.startsWith("event1.")).toBe(true);

    // Move subscription expiry into the past WITHOUT renewing!
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec(
        "UPDATE event_subscription SET expires = ? WHERE name = ?",
        1,
        `bridge.work_requested:${code}`,
      );
    });
    const ambigRead = (
      await callTool("read_bridge_handoff", { session_token: ambigToken, message_id: ambigReq.message_id })
    ).structuredContent!;
    expect(ambigRead.requested_message.body).toBe("Ambiguous receipt + natural lease expiry task");
    const ambigDone = (
      await callTool("complete_bridge_work", {
        session_token: ambigToken,
        message_id: ambigReq.message_id,
        reply: "Completed after 504 + natural expiry",
      })
    ).structuredContent!;
    expect(ambigDone.status).toBe("completed");

    // 5. Renewal omitting include_request_token WITH a rotated secret on the SAME destination preserves opt-in=true
    //    (while bumping binding_revision so old-secret token is invalidated)!
    mockWebhook(VALID_CB, (opts) => ({
      statusCode: 200,
      data: JSON.stringify({ challenge: JSON.parse(String(opts.body)).challenge }),
    }));
    const omitSecretRotRenew = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET_2 },
      ttlMs: 60_000,
    });
    expect(omitSecretRotRenew.json!.error).toBeUndefined();
    const statusAfterRotRenew = (
      await callTool("get_bridge_work_status", { session_token: cwTok })
    ).structuredContent!;
    expect(statusAfterRotRenew.work_event_request_token_enabled).toBe(true);
    // Old-secret ambigToken is invalidated by secret rotation
    const oldAfterRot = await callRejectedTool("read_bridge_handoff", {
      session_token: ambigToken,
      message_id: ambigReq.message_id,
    });
    expect(oldAfterRot.isError).toBe(true);

    // 6. Explicit include_request_token=false disables opt-in
    const disableOptIn = await rpc("events/subscribe", {
      name: "bridge.work_requested",
      arguments: { code, session_token: wkTok, include_request_token: false },
      delivery: { mode: "webhook", url: VALID_CB, secret: VALID_SECRET_2 },
      ttlMs: 60_000,
    });
    expect(disableOptIn.json!.error).toBeUndefined();
    const statusAfterDisable = (
      await callTool("get_bridge_work_status", { session_token: cwTok })
    ).structuredContent!;
    expect(statusAfterDisable.work_event_request_token_enabled).toBe(false);

    // 7. 101 unread peer messages: full read returns newest 100 -> oldest 1 remains unread (never skipped!)
    const bigInboxPair = await createJoinedPair("unread-101");
    await runInDurableObject(stub, async (_inst, state) => {
      const now = Date.now() / 1000;
      for (let i = 0; i < 101; i++) {
        state.storage.sql.exec(
          `INSERT INTO bridge_message
             (code, message_id, sender, body, body_sha256, body_len, operation_key, reply_to, created_at, purge_at)
           VALUES (?, ?, 'work', ?, 'v2:dummy', 10, ?, NULL, ?, ?)`,
          bigInboxPair.code,
          `bridge_msg_u101_${i}`,
          `work msg ${i}`,
          `u101-op-${i}`,
          now + i * 0.001,
          now + 3600,
        );
      }
    });
    const beforeBigRead = (
      await callTool("get_bridge_work_status", { session_token: bigInboxPair.cwTok })
    ).structuredContent!;
    expect(beforeBigRead.unread_peer_message_count).toBe(101);
    const bigRead = (
      await callTool("read_bridge_handoff", { session_token: bigInboxPair.cwTok })
    ).structuredContent!;
    expect(bigRead.messages.length).toBe(100);
    const afterBigRead = (
      await callTool("get_bridge_work_status", { session_token: bigInboxPair.cwTok })
    ).structuredContent!;
    expect(afterBigRead.unread_peer_message_count).toBe(1);
    expect(afterBigRead.unread_peer_message_ids).toEqual(["bridge_msg_u101_0"]);

    // 8. Expired onboarding reply reports initial_work_reply_status='expired' (distinct from 'none')
    await runInDurableObject(stub, async (_inst, state) => {
      state.storage.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?", 1, onboardReply.message_id);
    });
    await runDurableObjectAlarm(stub);
    const statusAfterOnboardExp = (
      await callTool("get_bridge_work_status", { session_token: cwTok })
    ).structuredContent!;
    expect(statusAfterOnboardExp.initial_work_reply_status).toBe("expired");
    expect(statusAfterOnboardExp.initial_work_reply_id).toBe(onboardReply.message_id);
  });

  it("supports start_bridge_handoff intent ('setup' default vs 'task') and Work send_bridge_message next-turn cowork_prompt", async () => {
    // 1. Default intent is 'setup' and propagates across start -> join -> read
    const setupStart = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "연결용 케이스",
        message: "문맥만 공유합니다.",
        operation_key: "intent-setup-1",
      })
    ).structuredContent!;
    expect(setupStart.initial_intent).toBe("setup");
    const setupJoin = (
      await callTool("join_bridge_handoff", {
        role: "work",
        code: setupStart.code,
        operation_key: "intent-setup-join-1",
      })
    ).structuredContent!;
    expect(setupJoin.initial_intent).toBe("setup");
    const setupRead = (
      await callTool("read_bridge_handoff", { session_token: setupJoin.session_token })
    ).structuredContent!;
    expect(setupRead.initial_intent).toBe("setup");

    // 2. Explicit intent='task' persists across start, idempotent retry (even omitting intent), join, and read
    const taskStart = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "즉시 실행 케이스",
        message: "합류 즉시 1+2를 계산해 줘",
        operation_key: "intent-task-1",
        intent: "task",
      })
    ).structuredContent!;
    expect(taskStart.initial_intent).toBe("task");
    const taskRetry = (
      await callTool("start_bridge_handoff", {
        role: "cowork",
        title: "즉시 실행 케이스",
        message: "합류 즉시 1+2를 계산해 줘",
        operation_key: "intent-task-1",
      })
    ).structuredContent!;
    expect(taskRetry.code).toBe(taskStart.code);
    expect(taskRetry.initial_intent).toBe("task");
    const taskJoin = (
      await callTool("join_bridge_handoff", {
        role: "work",
        code: taskStart.code,
        operation_key: "intent-task-join-1",
      })
    ).structuredContent!;
    expect(taskJoin.initial_intent).toBe("task");
    const taskRead = (
      await callTool("read_bridge_handoff", { session_token: taskStart.session_token })
    ).structuredContent!;
    expect(taskRead.initial_intent).toBe("task");

    // 3. Invalid intent is rejected cleanly
    const badIntent = await callRejectedTool("start_bridge_handoff", {
      role: "work",
      title: "Bad intent",
      message: "bad",
      operation_key: "intent-bad-1",
      intent: "auto",
    });
    expect(badIntent.isError).toBe(true);

    // 4. Work send_bridge_message returns peer_delivery='next_cowork_turn' + cowork_prompt,
    //    while Cowork send_bridge_message omits them
    const workSend = (
      await callTool("send_bridge_message", {
        session_token: setupJoin.session_token,
        message: "각각 반응형 HTML로 만들어서 비교해 줘",
        operation_key: "work-to-cowork-msg-1",
      })
    ).structuredContent!;
    expect(workSend.peer_delivery).toBe("next_cowork_turn");
    expect(workSend.cowork_prompt).toBe(`Crossdesk로 ${setupStart.code} Work 요청 확인하고 진행해줘`);

    const coworkSend = (
      await callTool("send_bridge_message", {
        session_token: setupStart.session_token,
        message: "Cowork 답변 완료",
        reply_to: workSend.message_id,
        operation_key: "cowork-reply-msg-1",
      })
    ).structuredContent!;
    expect(coworkSend.peer_delivery).toBeUndefined();
    expect(coworkSend.cowork_prompt).toBeUndefined();
  });
});
