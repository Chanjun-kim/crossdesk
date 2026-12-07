import { COWORK_DOCUMENT_WORKFLOW, COWORK_PEER_NAMES, RESULT_PRESENTATION } from "./guides";

export const SERVER_NAME = "Crossdesk Bridge";
export const SERVER_VERSION = "0.1.12-cf";

export const SERVER_INSTRUCTIONS = [
  "Relay the user's requested task and source material to the paired chat within the sharing scope the user specified.",
  COWORK_PEER_NAMES,
  COWORK_DOCUMENT_WORKFLOW,
  RESULT_PRESENTATION,
  "For a Cowork attachment the user wants Work to use, get the current Cowork guide and follow its private Drive upload steps before dispatching the file task. Respect narrower sharing instructions.",
  "Before handling Chat Bridge setup, subscriptions, Work requests, or event replies when detailed role instructions are not already in context, call get_bridge_guide(role='work' in ChatGPT Work, 'cowork' in Claude Cowork) and follow it.",
  "Only the Claude (Cowork) -> ChatGPT (Work) direction uses automatic event wakeup (bridge.work_requested). Claude Cowork has no native push/event subscription, so ChatGPT -> Claude messages are saved for the user to trigger on Claude's next turn.",
  "For a Chat Bridge case, treat join, connect, link, subscribe, 조인, 연결, 합류, and 구독 as the same setup request unless the user explicitly declines automation.",
  "When creating a new case only to connect chats (e.g. 'id 줘', '연결 코드 줘'), pass intent='setup' to start_bridge_handoff and stage context only. Use intent='task' only when the user explicitly asks the peer to execute immediately upon joining.",
  "For Work setup (both joining a Cowork-origin case and starting a Work-origin case), create ONLY ONE native automation in THIS chat — for bridge.work_requested (with code, session_token, and include_request_token=true when supported) — and ALWAYS name that automation `Crossdesk [<CODE>] Work 요청` (replacing <CODE> with this case's exact 8-character uppercase code, e.g. `Crossdesk [A1B2C3D4] Work 요청`). Do NOT create a bridge.cowork_joined automation unless the user explicitly asks for join push alerts. Never edit or reuse an automation belonging to another chat or case, and reference data.code in event instructions. When joining a Cowork-origin case, execute the first staged message during join ONLY when initial_intent='task'; when initial_intent='setup', stop after confirming readiness.",
  "If this chat already has a case code, never call start_bridge_handoff to open a duplicate case for a follow-up. Call recover_bridge_session with this chat's role and case code if the session token is missing in tool context.",
  "Use get_bridge_work_status to display peer_confirmation in either chat, or wait_bridge_connection in an active turn. In Cowork, if unread_peer_message_count > 0 or initial_work_reply_status is unread, call read_bridge_handoff and present Work's saved reply (stating when it was created), while still sending a fresh request_bridge_work for any new user instruction that Work has not answered yet.",
  "In Cowork, when giving the user a Work connection code or setup instructions, show the returned work_setup_prompt verbatim in its indicated Work chat.",
  "For Work-to-Cowork tasks, use send_bridge_message in the joined case. Because Claude cannot be woken automatically, NEVER poll or wait for Cowork after send_bridge_message returns peer_delivery='next_cowork_turn'; immediately show the returned cowork_prompt for the user to paste into the paired Claude chat.",
  "In Cowork, on either ready or awaiting_subscription_renewal, submit with request_bridge_work. If it returns awaiting_subscription_renewal, keep its message_id and use resume_bridge_work with that ID. Use at most six resume calls this turn, and reuse the ID later if still waiting.",
  "If resume_bridge_work is unavailable in Cowork, repeat request_bridge_work with exactly the same operation key, message, and reply_to to continue the original request. A resume sends only after the same Work subscription is active again.",
  "After delivery, use wait_bridge_work_reply in the same active Cowork turn. For a file task, use wait_profile=file and stop when the server's fifteen-minute budget expires or the turn ends. For short tasks, use at most six waits.",
  "To check a result later, use get_bridge_work_result; a status check never sends the request again.",
  "The subscribed Work chat saves event replies with complete_bridge_work.",
].join(" ");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_RECORD = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_WEBHOOK = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const ROLE_SCHEMA = { type: "string", enum: ["work", "cowork"] };

export const TOOLS = [
  {
    name: "get_bridge_guide",
    description:
      "Read the authoritative Chat Bridge workflow guide for role 'work' (ChatGPT Work) or 'cowork' (Claude Cowork).",
    inputSchema: {
      type: "object",
      properties: { role: ROLE_SCHEMA },
      required: ["role"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "start_bridge_handoff",
    description:
      "Stage the task and its source material before the other chat opens. Use role work in ChatGPT Work and cowork in Claude. For a Cowork-origin invite, show work_connection.work_setup_prompt verbatim if the result includes it. For a Work-origin invite, subscribe this Work chat only to bridge.work_requested (named `Crossdesk [<CODE>] Work 요청`) before showing work_connection.cowork_setup_prompt, so Claude -> Work requests run automatically once Cowork joins. Keep the session token in this chat's tool context only. Generate a unique operation key for the action and reuse it on retries.",
    inputSchema: {
      type: "object",
      properties: {
        role: ROLE_SCHEMA,
        title: { type: "string" },
        message: { type: "string" },
        operation_key: { type: "string" },
        existing_code: { type: "string", description: "Resume this exact existing invitation using the original private start arguments. Never create a new case on this path." },
        intent: {
          type: "string",
          enum: ["setup", "task"],
          default: "setup",
          description: "Use 'setup' (default) when staging context only to connect chats (do not execute deliverable during join). Use 'task' only when the user explicitly asks the joining chat to perform the first task immediately upon joining.",
        },
      },
      required: ["role", "title", "message", "operation_key"],
      additionalProperties: false,
    },
    annotations: WRITE_RECORD,
  },
  {
    name: "join_bridge_handoff",
    description:
      "Connect a chat to a staged task for a case code (join, connect, subscribe, 조인, 연결, 구독). Use role work in ChatGPT Work and cowork in Claude. Keep the returned session token in this chat's tool context only. For Work, then subscribe this chat to bridge.work_requested and verify readiness. Cowork receives the staged task in messages and sends a receipt if Work subscribed to join notices. Generate a unique operation key for the action and reuse it on retries.",
    inputSchema: {
      type: "object",
      properties: {
        role: ROLE_SCHEMA,
        code: { type: "string" },
        operation_key: { type: "string" },
      },
      required: ["role", "code", "operation_key"],
      additionalProperties: false,
    },
    annotations: WRITE_WEBHOOK,
  },
  {
    name: "recover_bridge_session",
    description:
      "Recover this chat's existing session token for an already-started or already-joined case code when tool context no longer holds the token (for example, after an event turn or follow-up turn). Never creates a new case and never rotates the token. Keep the returned session token in tool context only.",
    inputSchema: {
      type: "object",
      properties: {
        role: ROLE_SCHEMA,
        code: { type: "string" },
      },
      required: ["role", "code"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "read_bridge_handoff",
    description:
      "Read shared messages with this chat's case token. For a Work event use its request_token as session_token and supply its message_id to read only that request, including in a fresh execution. For a paged body, pass its next_page_id as message_id with the same token, or use its next_offset as body_offset. For the scoped event's linked parent use page_source=reply_to.",
    inputSchema: {
      type: "object",
      properties: {
        session_token: { type: "string" },
        message_id: { type: ["string", "null"] },
        body_offset: { type: "integer", minimum: 0, description: "UTF-16 offset returned by the server." },
        page_source: { type: "string", enum: ["message", "reply_to"] },
      },
      required: ["session_token"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "send_bridge_message",
    description:
      "Send a message in the current joined case. Set reply_to to the message ID being answered. Use this chat's session token. Generate a unique operation key and reuse it on retries.",
    inputSchema: {
      type: "object",
      properties: {
        session_token: { type: "string" },
        message: { type: "string" },
        operation_key: { type: "string" },
        reply_to: { type: ["string", "null"] },
      },
      required: ["session_token", "message", "operation_key"],
      additionalProperties: false,
    },
    annotations: WRITE_RECORD,
  },
  {
    name: "get_bridge_work_status",
    description:
      "Check peer connection and verified Work subscription. Show peer_confirmation verbatim if present. Use the session token already returned to this chat. Use after Work setup and before Cowork requests. Work subscription state is active, expired, or no_record. An expired lease does not undo joining.",
    inputSchema: {
      type: "object",
      properties: { session_token: { type: "string" } },
      required: ["session_token"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "wait_bridge_connection",
    description:
      "Wait up to 12 seconds in this active turn for the other chat's connection confirmation. Show peer_confirmation verbatim if present. Up to five further checks are allowed when the user asked to wait.",
    inputSchema: {
      type: "object",
      properties: { session_token: { type: "string" } },
      required: ["session_token"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "request_bridge_work",
    description:
      "Use when Cowork asks its paired Work chat (GPT, gpt or 지피티) to do a new task. For a document, follow document_workflow from the live Cowork status and dispatch receipt. For an attached original, follow the Cowork guide and include its verified private link with the task. From joined Cowork, store the user's request and notify the subscribed paired Work chat. A delivered status is only receipt. Wait for the actual reply in this same Cowork turn. Use this chat's token, and reuse this request's operation key on retry.",
    inputSchema: {
      type: "object",
      properties: {
        session_token: { type: "string" },
        message: { type: "string" },
        operation_key: { type: "string" },
        reply_to: { type: ["string", "null"] },
      },
      required: ["session_token", "message", "operation_key"],
      additionalProperties: false,
    },
    annotations: WRITE_WEBHOOK,
  },
  {
    name: "resume_bridge_work",
    description:
      "Continue an existing request from Cowork by ID when the same Work subscription is active. Wait up to 12 seconds for a delayed Work renewal. Never create a new request or subscribe Work.",
    inputSchema: {
      type: "object",
      properties: {
        session_token: { type: "string" },
        message_id: { type: "string" },
      },
      required: ["session_token", "message_id"],
      additionalProperties: false,
    },
    annotations: WRITE_WEBHOOK,
  },
  {
    name: "complete_bridge_work",
    description:
      "Save the paired Work chat's final reply to an exact bridge.work_requested message. Use the event's request_token as session_token and its exact message_id. A Work case token also works. For an HTML file, send the raw complete document as the reply once. A repeated completion returns the first reply ID.",
    inputSchema: {
      type: "object",
      properties: {
        session_token: { type: "string" },
        message_id: { type: "string" },
        reply: { type: "string" },
      },
      required: ["session_token", "message_id", "reply"],
      additionalProperties: false,
    },
    annotations: WRITE_RECORD,
  },
  {
    name: "get_bridge_work_result",
    description:
      "Check a reply from Work (GPT, gpt or 지피티). Read a Cowork case's Work result without dispatching or waiting. Provide the original Work request ID when known. Without an ID, choose among open requests and available unread replies; otherwise return the latest available reply or terminal request. For a progress-only check set status_only=true.",
    inputSchema: {
      type: "object",
      properties: {
        status_only: { type: "boolean", description: "Check progress or availability without fetching or marking a reply as read." },
        list_recent: { type: "boolean", description: "List recent request choices (names from conversation or task kind and time) without reading a reply. Use when a reference is ambiguous; omit message_id." },
        session_token: { type: "string" },
        message_id: { type: ["string", "null"] },
      },
      required: ["session_token"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "wait_bridge_work_reply",
    description:
      "In the original active Cowork turn, wait up to 12 seconds for the exact Work reply. Retry within this turn for this ID only. Use at most six short calls, or use wait_profile=file for a file task for up to fifteen minutes from request creation, stopping on completion or wait_budget_exhausted.",
    inputSchema: {
      type: "object",
      properties: {
        session_token: { type: "string" },
        message_id: { type: "string" },
        wait_profile: { type: "string", enum: ["short", "file"], default: "short" },
      },
      required: ["session_token", "message_id"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

export const EVENTS = [
  {
    name: "bridge.work_requested",
    description: "Cowork requested a reply from Work (Claude -> GPT automatic execution). Name this chat's automation `Crossdesk [<CODE>] Work 요청`. Use this event's request_token and message_id to read and answer.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" }, session_token: { type: "string" },
        include_request_token: { type: "boolean", description: "Enable a request-scoped credential in Work event payloads." },
      },
      required: ["code", "session_token"],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        code: { type: "string" }, message_id: { type: "string" },
        request_token: { type: "string", description: "Private credential for reading and answering only this event request." },
      },
      required: ["code", "message_id"],
      additionalProperties: false,
    },
  },
  {
    name: "bridge.cowork_joined",
    description: "Cowork joined the case started in this Work chat. Display the connection confirmation.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: { code: { type: "string" }, session_token: { type: "string" } },
      required: ["code", "session_token"],
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: { code: { type: "string" }, receipt_id: { type: "string" } },
      required: ["code", "receipt_id"],
      additionalProperties: false,
    },
  },
];
