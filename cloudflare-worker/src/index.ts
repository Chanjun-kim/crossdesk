import { readBoundedRequestBytes } from "./request-body";
import { FILE_TOOL, FILE_TOOL_NAME, signFilePath, validFileRoute } from "./files";
import { COWORK_DOCUMENT_WORKFLOW, getBridgeGuide } from "./guides";
import { EVENTS, SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION, TOOLS } from "./mcp";
import { CrossdeskVault, type DeliveryJob, type Env, type JsonObject } from "./vault";
import {
  canonicalizeCallbackUrl,
  decodeWebhookSecret,
  parseCallbackHostAllowlist,
  randomHex,
  sendWebhook,
  timingSafeEqualStr,
} from "./webhook";

export { CrossdeskVault };

const WAIT_MS = 12_000;
const POLL_INTERVAL_MS = 750;
const FILE_WAIT_SECONDS = 15 * 60;
const MAX_BODY_BYTES = 1024 * 1024;
const BRIDGE_TOKEN_RE = /^[A-Za-z0-9_-]{32,}$/;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

class ProtocolError extends Error {
  readonly code: number;
  readonly reason?: string;

  constructor(code: number, message: string, reason?: string) {
    super(message);
    this.code = code;
    this.reason = reason;
  }

  toRpcError(): Record<string, unknown> {
    const out: Record<string, unknown> = { code: this.code, message: this.message };
    if (this.reason) out.data = { reason: this.reason };
    return out;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function isJsonContentType(header: string | null): boolean {
  if (!header) return false;
  const essence = header.split(";", 1)[0].trim().toLowerCase();
  return essence === "application/json";
}

function isValidRequestId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function isValidResponseId(value: unknown): value is string | number | null {
  return value === null || isValidRequestId(value);
}

function isValidRpcErrorObject(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.code === "number" && Number.isInteger(obj.code) && typeof obj.message === "string";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getVaultStub(env: Env): DurableObjectStub<CrossdeskVault> {
  const id = env.VAULT.idFromName("primary");
  return env.VAULT.get(id);
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new Error(`Parameter '${key}' must be a string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`Parameter '${key}' must be a string or null`);
  }
  return value;
}

async function deliverWorkEvent(
  ctx: ExecutionContext,
  vault: DurableObjectStub<CrossdeskVault>,
  delivery: DeliveryJob,
  timeoutMs = 8000,
): Promise<JsonObject> {
  const work = vault.executeWorkDelivery(delivery, timeoutMs);
  ctx.waitUntil(work.catch(() => {}));
  return await work;
}

async function handleToolCall(
  env: Env,
  ctx: ExecutionContext,
  vault: DurableObjectStub<CrossdeskVault>,
  origin: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  switch (toolName) {
    case FILE_TOOL_NAME: {
      if (!env.FILES) throw new Error("Temporary file transfer is not enabled on this Worker");
      const ticket = await vault.prepareFile(
        requireString(args, "session_token"), optionalString(args, "message_id"),
        requireString(args, "operation_key"), requireString(args, "filename"),
        args.byte_length, requireString(args, "sha256"),
      );
      const key = env.BRIDGE_TOKEN!.trim();
      const [upload, download] = await Promise.all([
        signFilePath(key, ticket.upload_url), signFilePath(key, ticket.download_url),
      ]);
      return { ...ticket, upload_url: origin + upload, download_url: origin + download };
    }
    case "get_bridge_guide":
      return { ...getBridgeGuide(args.role), file_transfer_enabled: Boolean(env.FILES) };

    case "start_bridge_handoff":
      return await vault.startBridgeHandoff(
        requireString(args, "role"),
        requireString(args, "title"),
        requireString(args, "message"),
        requireString(args, "operation_key"),
        optionalString(args, "existing_code"),
        optionalString(args, "intent"),
      );

    case "join_bridge_handoff": {
      const { result, joinNotice } = await vault.joinBridgeHandoff(
        requireString(args, "role"),
        requireString(args, "code"),
        requireString(args, "operation_key"),
      );
      const out: JsonObject = { ...result };
      if (joinNotice) {
        const noticeTask = vault.executeJoinNoticeDelivery(joinNotice, 8000);
        ctx.waitUntil(noticeTask.catch(() => {}));
        out.work_notice_delivery = await noticeTask;
      }
      return out;
    }

    case "recover_bridge_session": {
      const rawAllow = (env.ALLOW_CODE_RECOVERY ?? "true").trim().toLowerCase();
      if (rawAllow === "false" || rawAllow === "0" || rawAllow === "no") {
        throw new Error("Case recovery by code is disabled on this deployment");
      }
      return await vault.recoverBridgeSession(
        requireString(args, "role"),
        requireString(args, "code"),
      );
    }

    case "read_bridge_handoff":
      if (args.body_offset !== undefined || args.page_source !== undefined) {
        return await vault.readBridgeTextPage(
          requireString(args, "session_token"), requireString(args, "message_id"), args.body_offset, args.page_source,
        );
      }
      return await vault.readBridgeHandoff(
        requireString(args, "session_token"),
        optionalString(args, "message_id"),
      );

    case "send_bridge_message":
      return await vault.sendBridgeMessage(
        requireString(args, "session_token"),
        requireString(args, "message"),
        requireString(args, "operation_key"),
        optionalString(args, "reply_to"),
      );

    case "get_bridge_work_status":
      return await vault.getBridgeWorkStatus(requireString(args, "session_token"));

    case "wait_bridge_connection": {
      const token = requireString(args, "session_token");
      const deadline = Date.now() + WAIT_MS;
      while (true) {
        const status = await vault.getBridgeWorkStatus(token);
        const remaining = deadline - Date.now();
        if (
          status.peer_confirmation ||
          (status.status !== "awaiting_peer_join" && status.status !== "no_active_work_subscription") ||
          remaining <= 0
        ) {
          return status;
        }
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    }

    case "request_bridge_work": {
      const plan = await vault.prepareWorkRequest(
        requireString(args, "session_token"),
        requireString(args, "message"),
        requireString(args, "operation_key"),
        optionalString(args, "reply_to"),
      );
      if (plan.action === "return" || !plan.delivery) {
        return plan.response!;
      }
      return await deliverWorkEvent(ctx, vault, plan.delivery);
    }

    case "resume_bridge_work": {
      const token = requireString(args, "session_token");
      const messageId = requireString(args, "message_id");
      const deadline = Date.now() + WAIT_MS;
      while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            message_id: messageId,
            status: "delivery_retryable",
            reason: "wait_budget_exhausted",
            next_step: "Check get_bridge_work_result with this message_id before retrying.",
          };
        }
        const plan = await vault.prepareResumeWork(token, messageId);
        if (plan.action === "deliver" && plan.delivery) {
          const deliveryBudget = deadline - Date.now();
          if (deliveryBudget <= 50) {
            await vault.recordDeliveryOutcome(
              plan.delivery.code,
              plan.delivery.message_id,
              plan.delivery.subscription_id,
              plan.delivery.attempt_id,
              plan.delivery.attempt_binding_rev,
              false,
              null,
            );
            return {
              message_id: messageId,
              status: "delivery_retryable",
              reason: "wait_budget_exhausted",
              next_step: "Check get_bridge_work_result with this message_id before retrying.",
            };
          }
          return await deliverWorkEvent(ctx, vault, plan.delivery, Math.min(8000, deliveryBudget));
        }
        const res = plan.response!;
        const left = deadline - Date.now();
        if (res.status !== "awaiting_subscription_renewal" || left <= 0) {
          return res;
        }
        await sleep(Math.min(POLL_INTERVAL_MS, left));
      }
    }

    case "complete_bridge_work":
      return await vault.completeBridgeWork(
        requireString(args, "session_token"),
        requireString(args, "message_id"),
        requireString(args, "reply"),
      );

    case "get_bridge_work_result":
      if (args.status_only !== undefined && typeof args.status_only !== "boolean") throw new Error("status_only must be a boolean");
      if (args.list_recent !== undefined && typeof args.list_recent !== "boolean") {
        throw new Error("list_recent must be a boolean");
      }
      return await vault.getBridgeWorkResult(
        requireString(args, "session_token"),
        optionalString(args, "message_id"),
        args.list_recent === true,
        args.status_only === true,
      );

    case "wait_bridge_work_reply": {
      const token = requireString(args, "session_token");
      const messageId = requireString(args, "message_id");
      const rawProfile = args.wait_profile;
      if (rawProfile !== undefined && rawProfile !== "short" && rawProfile !== "file") {
        throw new Error("Parameter 'wait_profile' must be 'short' or 'file'");
      }
      const profile = rawProfile === "file" ? "file" : "short";
      const deadline = Date.now() + WAIT_MS;
      while (true) {
        const res = await vault.getBridgeWorkResult(token, messageId);
        if (res.status !== "awaiting_reply") return res;
        let remaining = deadline - Date.now();
        if (profile === "file") {
          const elapsedSec = typeof res.elapsed_seconds === "number" ? res.elapsed_seconds : 0;
          const fileRemainingMs = (FILE_WAIT_SECONDS - elapsedSec) * 1000;
          if (fileRemainingMs <= 0) {
            return { ...res, wait_budget_exhausted: true };
          }
          remaining = Math.min(remaining, fileRemainingMs);
        }
        if (remaining <= 0) return res;
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    }

    default:
      throw new ProtocolError(-32601, `Unknown tool: ${toolName}`);
  }
}

async function handleEventsRpc(
  env: Env,
  vault: DurableObjectStub<CrossdeskVault>,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  if (method === "events/list") {
    return { events: EVENTS };
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new ProtocolError(-32602, "Unknown event or unexpected filters");
  }
  const p = params as Record<string, unknown>;
  const delivery = p.delivery;
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw new ProtocolError(-32602, "Webhook delivery requires an https URL");
  }
  const del = delivery as Record<string, unknown>;
  if (del.mode !== "webhook" || typeof del.url !== "string" || !del.url) {
    throw new ProtocolError(-32602, "Webhook delivery requires an https URL");
  }
  const allowlist = parseCallbackHostAllowlist(env.CALLBACK_HOST_ALLOWLIST);
  let canonicalUrl: string;
  try {
    canonicalUrl = canonicalizeCallbackUrl(del.url, allowlist);
  } catch (err) {
    throw new ProtocolError(-32602, err instanceof Error ? err.message : "Invalid callback URL");
  }

  const eventName = typeof p.name === "string" ? p.name : "";
  const eventArgs = (
    p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments) ? p.arguments : {}
  ) as JsonObject;

  if (method === "events/unsubscribe") {
    try {
      return await vault.unsubscribe(eventName, eventArgs, canonicalUrl);
    } catch (err) {
      throw new ProtocolError(-32602, err instanceof Error ? err.message : "Invalid unsubscribe");
    }
  }

  let secret: { b64: string; bytes: Uint8Array };
  try {
    secret = decodeWebhookSecret(del.secret);
  } catch {
    throw new ProtocolError(-32602, "Invalid webhook signing secret");
  }

  let ttlMs: number | null = null;
  if (p.ttlMs !== undefined && p.ttlMs !== null) {
    if (typeof p.ttlMs !== "number" || !Number.isInteger(p.ttlMs) || p.ttlMs <= 0) {
      throw new ProtocolError(-32602, "ttlMs must be a positive integer or null");
    }
    ttlMs = p.ttlMs;
  }

  let prep;
  try {
    prep = await vault.prepareSubscribe(eventName, eventArgs, canonicalUrl, secret.b64, ttlMs);
  } catch (err) {
    throw new ProtocolError(-32602, err instanceof Error ? err.message : "Invalid subscribe request");
  }

  if (prep.action === "verify" && prep.challenge) {
    try {
      const res = await sendWebhook(
        canonicalUrl,
        secret.bytes,
        prep.subscriptionId,
        `verify_${randomHex(12)}`,
        { type: "verification", challenge: prep.challenge },
        { timeoutMs: 8000, readBody: true, allowlist },
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error("Non-2xx challenge status");
      }
      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      const returned = parsed && typeof parsed === "object" ? parsed.challenge : null;
      if (typeof returned !== "string" || !(await timingSafeEqualStr(returned, prep.challenge))) {
        throw new Error("Challenge mismatch");
      }
    } catch {
      throw new ProtocolError(-32015, "Callback verification failed", "challenge_failed");
    }
  }

  try {
    return await vault.commitSubscribe(
      eventName,
      eventArgs,
      prep.eventKey,
      prep.subscriptionId,
      canonicalUrl,
      secret.b64,
      prep.ttlSeconds,
      prep.expectedRevision,
      prep.verifiedAt ?? null,
      prep.workRequest,
    );
  } catch (err) {
    throw new ProtocolError(-32602, err instanceof Error ? err.message : "Subscription commit failed");
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const routeToken = (env.BRIDGE_TOKEN || "").trim();
    if (!BRIDGE_TOKEN_RE.test(routeToken)) {
      return new Response(
        "BRIDGE_TOKEN secret is not configured or invalid. Set a 32+ char URL-safe secret matching ^[A-Za-z0-9_-]{32,}$.",
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }

    const url = new URL(request.url);
    if (env.FILES && url.pathname.startsWith("/files/")) {
      if (!await validFileRoute(url, routeToken)) {
        return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
      }
      return getVaultStub(env).fetch(request);
    }
    const expectedPath = `/mcp/${routeToken}`;
    if (!(await timingSafeEqualStr(url.pathname, expectedPath))) {
      return new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
    }

    // Reject cross-origin browser requests while preserving server-to-server MCP connectors (which omit Origin).
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== url.origin) {
      return new Response("Forbidden Origin", { status: 403, headers: { "cache-control": "no-store" } });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "POST", "cache-control": "no-store" },
      });
    }

    // Validate supplied MCP-Protocol-Version HTTP header (when omitted, allow initialize / legacy clients).
    const headerProtocolVersion = request.headers.get("mcp-protocol-version");
    if (headerProtocolVersion !== null && !SUPPORTED_PROTOCOL_VERSIONS.has(headerProtocolVersion.trim())) {
      return new Response("Unsupported MCP-Protocol-Version", {
        status: 400,
        headers: { "cache-control": "no-store" },
      });
    }

    if (!isJsonContentType(request.headers.get("content-type"))) {
      return new Response("Unsupported Media Type", {
        status: 415,
        headers: { "cache-control": "no-store" },
      });
    }

    const rawBytes = await readBoundedRequestBytes(request, MAX_BODY_BYTES);
    if (rawBytes === null) {
      return new Response("Payload Too Large", { status: 413, headers: { "cache-control": "no-store" } });
    }

    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBytes));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
      }
      message = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }

    if (message.jsonrpc !== "2.0") {
      const safeId = isValidResponseId(message.id) ? message.id : null;
      return jsonResponse({ jsonrpc: "2.0", id: safeId, error: { code: -32600, message: "Invalid Request" } }, 400);
    }

    const hasMethod = "method" in message;
    const hasResult = "result" in message;
    const hasError = "error" in message;

    // Client JSON-RPC response (no method):
    // - Success response: requires non-null string/number id and an object result (per MCP Result schema).
    // - Error response: allows string/number/null id and requires a valid JSON-RPC error object.
    if (!hasMethod) {
      const validSuccess =
        hasResult &&
        !hasError &&
        "id" in message &&
        isValidRequestId(message.id) &&
        message.result !== null &&
        typeof message.result === "object" &&
        !Array.isArray(message.result);
      const validError =
        hasError &&
        !hasResult &&
        "id" in message &&
        isValidResponseId(message.id) &&
        isValidRpcErrorObject(message.error);
      if (validSuccess || validError) {
        return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
      }
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
    }

    // Request or notification: method must be a non-empty string and must not also carry result/error.
    if (typeof message.method !== "string" || !message.method || hasResult || hasError) {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
    }
    if (
      "params" in message &&
      message.params !== undefined &&
      (message.params === null || typeof message.params !== "object" || Array.isArray(message.params))
    ) {
      const safeId = "id" in message && isValidRequestId(message.id) ? message.id : null;
      return jsonResponse({ jsonrpc: "2.0", id: safeId, error: { code: -32600, message: "Invalid Request" } }, 400);
    }

    const method = message.method;

    // Notifications (no id) return 202 Accepted cleanly.
    if (!("id" in message)) {
      return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    }

    // Request IDs must be string or finite number (never echo malformed/null request IDs).
    if (!isValidRequestId(message.id)) {
      return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
    }
    const id = message.id;

    if (method === "initialize") {
      const params = (message.params && typeof message.params === "object"
        ? message.params
        : {}) as Record<string, unknown>;
      const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return jsonResponse({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            events: {},
          },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        },
      });
    }

    if (method === "ping") {
      return jsonResponse({ jsonrpc: "2.0", id, result: {} });
    }

    if (method === "tools/list") {
      return jsonResponse({ jsonrpc: "2.0", id, result: { tools: env.FILES ? [...TOOLS, FILE_TOOL] : TOOLS } });
    }

    if (method === "resources/list") {
      return jsonResponse({ jsonrpc: "2.0", id, result: { resources: [] } });
    }

    if (method === "prompts/list") {
      return jsonResponse({ jsonrpc: "2.0", id, result: { prompts: [] } });
    }

    const vault = getVaultStub(env);

    if (method === "events/list" || method === "events/subscribe" || method === "events/unsubscribe") {
      try {
        const result = await handleEventsRpc(env, vault, method, message.params ?? {});
        return jsonResponse({ jsonrpc: "2.0", id, result });
      } catch (err) {
        if (err instanceof ProtocolError) {
          return jsonResponse({ jsonrpc: "2.0", id, error: err.toRpcError() });
        }
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Internal error" },
        });
      }
    }

    if (method === "tools/call") {
      const params = (message.params && typeof message.params === "object"
        ? message.params
        : {}) as Record<string, unknown>;
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const structured = await handleToolCall(env, ctx, vault, url.origin, toolName, toolArgs);
        // Existing Cowork chats can reuse a cached tool schema and guide across releases.
        const dispatchReceipt = toolName === "request_bridge_work" || toolName === "resume_bridge_work";
        const waitingForFile = toolName === "wait_bridge_work_reply" &&
          toolArgs.wait_profile === "file" && structured.status === "awaiting_reply";
        if (dispatchReceipt || waitingForFile) structured.document_workflow = COWORK_DOCUMENT_WORKFLOW;
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(structured) }],
            structuredContent: structured,
            isError: false,
          },
        });
      } catch (err) {
        if (err instanceof ProtocolError) {
          return jsonResponse({ jsonrpc: "2.0", id, error: err.toRpcError() });
        }
        const msg = err instanceof Error ? err.message : "Tool execution failed";
        return jsonResponse({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: msg }],
            isError: true,
          },
        });
      }
    }

    return jsonResponse({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  },
};
