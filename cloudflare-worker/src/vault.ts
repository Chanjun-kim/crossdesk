import { FileTransfers } from "./files";
import { DurableObject } from "cloudflare:workers";
import { COWORK_ATTACHMENT_GUIDE, COWORK_DOCUMENT_WORKFLOW, DOCUMENT_GUIDE, HTML_WORK_DELIVERY, RESULT_LOOKUP, RESULT_PRESENTATION } from "./guides";
import {
  base64ToBytes,
  canonicalizeCallbackUrl,
  finalizeWebhookResponse,
  hmacSha256Hex,
  parseCallbackHostAllowlist,
  prepareSignedWebhook,
  randomHex,
  randomTokenUrlSafe,
  sha256Hex,
  timingSafeEqualStr,
} from "./webhook";

export type JsonPrimitive = string | number | boolean | null;
export type FlatJsonObject = Record<string, JsonPrimitive>;
export type JsonObject = Record<string, JsonPrimitive | string[] | FlatJsonObject | FlatJsonObject[] | Record<string, JsonPrimitive | string[]>>;

export interface Env {
  FILES?: R2Bucket;
  VAULT: DurableObjectNamespace<CrossdeskVault>;
  BRIDGE_TOKEN?: string;
  CONNECTOR_LABEL?: string;
  CALLBACK_HOST_ALLOWLIST?: string;
  ALLOW_CODE_RECOVERY?: string;
  MESSAGE_TTL_SECONDS?: string;
  READ_GRACE_SECONDS?: string;
  CASE_IDLE_SECONDS?: string;
}

export interface SubscriptionRow {
  name: string;
  id: string;
  url: string;
  secret_b64: string | null;
  expires: number;
  verified_at: number;
  secret_purge_at: number;
  include_request_token: number;
}

export interface DeliveryJob {
  code: string;
  message_id: string;
  attempt_id: string;
  attempt_binding_rev: number;
  event_name: string;
  created_at: string;
  subscription_id: string;
  url: string;
  secret_b64: string;
  data: FlatJsonObject;
  include_request_token: boolean;
}

export interface DispatchPlan {
  action: "deliver" | "return";
  response?: JsonObject;
  delivery?: DeliveryJob;
}

export interface JoinNoticeJob {
  code: string;
  receipt_id: string;
  attempt_id: string;
  attempt_binding_rev: number;
  created_at: string;
  subscription_id: string;
  url: string;
  secret_b64: string;
}

export interface JoinResult {
  result: JsonObject;
  joinNotice?: JoinNoticeJob;
}

export interface SubscribePrep {
  action: "commit_direct" | "verify";
  eventKey: string;
  subscriptionId: string;
  ttlSeconds: number;
  expectedRevision: number;
  verifiedAt?: number;
  challenge?: string;
  workRequest: boolean;
}

interface TextDigests {
  v2: string;
  legacyRaw: string;
}

interface EventRequestGrant {
  code: string;
  bindingRevision: number;
  expiresAt: number;
  subscriptionId: string;
}

const PEER_ROLES: Record<"work" | "cowork", "work" | "cowork"> = {
  work: "cowork",
  cowork: "work",
};

const INVITE_SECONDS = 30 * 60;
const SUBSCRIPTION_TTL = 3600;
const SUBSCRIPTION_SECRET_GRACE = 3600;
const DELIVERY_LEASE_SECONDS = 12;
const TOUCH_THROTTLE_SECONDS = 60;
const MAX_HANDOFF_MESSAGES = 100;
const MAX_TEXT_UNITS = 100_000;
const INLINE_TEXT_UNITS = 12_000;
const PAGE_UNITS = 4_096;
const PAGE_READ_HINT = "Call read_bridge_handoff with the same session_token and next_page_id as message_id. Concatenate text until next_page_id is null.";
const RECOVERY_FAIL_WINDOW_SECONDS = 60;
const RECOVERY_MAX_FAILURES = 10;
const WORK_EVENT = "bridge.work_requested";
const EVENT_TOKEN_PREFIX = "event1.";
const JOIN_EVENT = "bridge.cowork_joined";

// A closed vocabulary lets choices distinguish live tasks without returning document text or retaining titles.
function taskKind(sample: string): string | null {
  if (/비교|compare|comparison/i.test(sample)) return "비교";
  if (/html|웹페이지/i.test(sample)) return "HTML 작업";
  if (/요약|summari[sz]e|summary/i.test(sample)) return "요약";
  if (/수정|편집|revise|edit/i.test(sample)) return "문서 수정";
  if (/검토|리뷰|review/i.test(sample)) return "검토";
  if (/계산|곱하기|더하기|빼기|나누기/i.test(sample)) return "계산";
  return null;
}

function isoTime(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toISOString();
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

function boundedText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") {
    throw new Error("Provide non-empty text");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new Error(`Provide text between 1 and ${maxLen} characters`);
  }
  return trimmed;
}

function isStandaloneHtml(text: string): boolean {
  return /^\s*<!doctype\s+html\s*>/i.test(text) && /<\/html\s*>\s*$/i.test(text);
}

// Preserve legacy trimming for short prose and the exact source for documents.
function messageText(value: string, preserveHtml = false): string {
  if (typeof value !== "string" || value.length > MAX_TEXT_UNITS || !value.trim()) {
    throw new Error("Provide non-empty message text of at most 100,000 UTF-16 units including whitespace");
  }
  return value.length > INLINE_TEXT_UNITS || (preserveHtml && isStandaloneHtml(value)) ? value : value.trim();
}

function pageId(messageId: string, parent: boolean, offset: number): string {
  return `page:${messageId}:${parent ? "p" : "m"}:${offset}`;
}

function messageView(message: FlatJsonObject, eventParentOf?: string): FlatJsonObject {
  const body = message.body;
  if (typeof body !== "string" || body.length <= INLINE_TEXT_UNITS) return message;
  return { ...message, body: null, body_length: body.length, next_offset: 0,
    next_page_id: pageId(eventParentOf ?? String(message.message_id), eventParentOf !== undefined, 0) };
}

function assertRole(role: unknown): "work" | "cowork" {
  if (role === "work" || role === "cowork") return role;
  throw new Error("Role must be 'work' or 'cowork'");
}

function assertIntent(intent: unknown): "setup" | "task" {
  if (intent === undefined || intent === null) return "setup";
  if (intent === "setup" || intent === "task") return intent;
  throw new Error("Intent must be 'setup' or 'task'");
}

export class CrossdeskVault extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private files!: FileTransfers;
  private stateKey = "";
  private recoveryFailTimestamps: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.initSchema();
  }

  private get connectorLabel(): string {
    return (this.env.CONNECTOR_LABEL || "Crossdesk").trim();
  }

  private get callbackAllowlist(): string[] {
    return parseCallbackHostAllowlist(this.env.CALLBACK_HOST_ALLOWLIST);
  }

  private get allowCodeRecovery(): boolean {
    const raw = (this.env.ALLOW_CODE_RECOVERY ?? "true").trim().toLowerCase();
    return raw !== "false" && raw !== "0" && raw !== "no";
  }

  private get messageTtlSeconds(): number {
    const n = Number(this.env.MESSAGE_TTL_SECONDS || "3600");
    return Number.isFinite(n) && n >= 1 ? n : 3600;
  }

  private get readGraceSeconds(): number {
    const n = Number(this.env.READ_GRACE_SECONDS || "900");
    return Number.isFinite(n) && n >= 1 ? n : 900;
  }

  private get caseIdleSeconds(): number {
    const n = Number(this.env.CASE_IDLE_SECONDS || "86400");
    return Number.isFinite(n) && n >= 5 ? n : 86400;
  }

  private get touchThrottleSeconds(): number {
    return Math.min(TOUCH_THROTTLE_SECONDS, Math.max(1, this.caseIdleSeconds / 4));
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS vault_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS event_subscription (
        name TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        url TEXT NOT NULL,
        secret_b64 TEXT,
        expires REAL NOT NULL,
        verified_at REAL NOT NULL,
        secret_purge_at REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS event_subscription_revision (
        name TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0,
        binding_revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS bridge_invitation (
        code TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        title TEXT,
        title_sha256 TEXT NOT NULL DEFAULT '',
        title_len INTEGER NOT NULL DEFAULT 0,
        title_purge_at REAL NOT NULL DEFAULT 0,
        start_key TEXT NOT NULL,
        sender_token TEXT NOT NULL UNIQUE,
        expires REAL NOT NULL,
        join_key TEXT,
        recipient_token TEXT UNIQUE,
        last_active REAL NOT NULL,
        initial_intent TEXT NOT NULL DEFAULT 'setup',
        UNIQUE (sender, start_key)
      );
      CREATE TABLE IF NOT EXISTS bridge_message (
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
        peer_read_at REAL,
        UNIQUE (code, sender, operation_key)
      );
      CREATE TABLE IF NOT EXISTS bridge_connection (
        code TEXT NOT NULL,
        role TEXT NOT NULL,
        receipt_id TEXT NOT NULL UNIQUE,
        created_at REAL NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        attempt_id TEXT,
        lease_until REAL,
        attempt_sub_revision INTEGER,
        PRIMARY KEY (code, role)
      );
      CREATE TABLE IF NOT EXISTS bridge_work_request (
        message_id TEXT PRIMARY KEY,
        code TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending',
        http_status INTEGER,
        reply_message_id TEXT UNIQUE,
        queued_subscription_id TEXT,
        first_read_at REAL,
        attempt_id TEXT,
        lease_until REAL,
        attempt_sub_revision INTEGER
      );
    `);

    const ensureCols = (table: string, defs: Array<[string, string]>) => {
      const existing = new Set(
        this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name),
      );
      for (const [col, ddl] of defs) {
        if (!existing.has(col)) {
          this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
        }
      }
    };

    ensureCols("event_subscription", [["secret_purge_at", "REAL NOT NULL DEFAULT 0"]]);
    ensureCols("event_subscription_revision", [["binding_revision", "INTEGER NOT NULL DEFAULT 0"]]);
    ensureCols("bridge_invitation", [
      ["title_sha256", "TEXT NOT NULL DEFAULT ''"],
      ["title_len", "INTEGER NOT NULL DEFAULT 0"],
      ["title_purge_at", "REAL NOT NULL DEFAULT 0"],
      ["initial_intent", "TEXT NOT NULL DEFAULT 'setup'"],
    ]);
    ensureCols("bridge_message", [["peer_read_at", "REAL"]]);
    ensureCols("bridge_connection", [
      ["attempt_id", "TEXT"],
      ["lease_until", "REAL"],
      ["attempt_sub_revision", "INTEGER"],
    ]);
    ensureCols("bridge_work_request", [
      ["attempt_id", "TEXT"],
      ["lease_until", "REAL"],
      ["attempt_sub_revision", "INTEGER"],
      ["dispatched_binding_rev", "INTEGER"],
    ]);

    // Transactional migration for round-one deployments where event_subscription.secret_b64 was NOT NULL.
    let migrated = false;
    const subCols = this.sql
      .exec<{ name: string; notnull: number }>("PRAGMA table_info(event_subscription)")
      .toArray();
    const secretCol = subCols.find((c) => c.name === "secret_b64");
    if (secretCol && secretCol.notnull !== 0) {
      migrated = true;
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(`
          CREATE TABLE event_subscription_v2 (
            name TEXT PRIMARY KEY,
            id TEXT NOT NULL,
            url TEXT NOT NULL,
            secret_b64 TEXT,
            expires REAL NOT NULL,
            verified_at REAL NOT NULL,
            secret_purge_at REAL NOT NULL DEFAULT 0
          );
          INSERT INTO event_subscription_v2 (name, id, url, secret_b64, expires, verified_at, secret_purge_at)
          SELECT name, id, url, secret_b64, expires, verified_at, secret_purge_at
          FROM event_subscription;
          DROP TABLE event_subscription;
          ALTER TABLE event_subscription_v2 RENAME TO event_subscription;
        `);
      });
    }

    // Old subscriptions keep their originally advertised two-field event payload.
    ensureCols("event_subscription", [["include_request_token", "INTEGER NOT NULL DEFAULT 0"]]);

    // Canonicalize supported legacy callback URLs in place while preserving subscription IDs.
    const allowlist = this.callbackAllowlist;
    const existingSubs = this.sql.exec<{ name: string; url: string }>("SELECT name, url FROM event_subscription").toArray();
    for (const row of existingSubs) {
      try {
        const canon = canonicalizeCallbackUrl(row.url, allowlist);
        if (canon !== row.url) {
          this.sql.exec("UPDATE event_subscription SET url = ? WHERE name = ?", canon, row.name);
        }
      } catch {
        // Leave non-allowlisted legacy rows untouched rather than failing startup.
      }
    }

    // Backfill legacy rows with zero expiry deadlines so background sweeps always cover them.
    const backfilledTitles = this.sql.exec(
      "UPDATE bridge_invitation SET title_purge_at = last_active + ? WHERE title IS NOT NULL AND title_purge_at = 0",
      this.messageTtlSeconds,
    );
    const backfilledSecrets = this.sql.exec(
      "UPDATE event_subscription SET secret_purge_at = expires + ? WHERE secret_b64 IS NOT NULL AND secret_purge_at = 0",
      SUBSCRIPTION_SECRET_GRACE,
    );

    // Ensure a stable DO-internal state key independent of BRIDGE_TOKEN rotation.
    const keyRow = this.firstRow<{ value: string }>("SELECT value FROM vault_meta WHERE key = 'hmac_key'");
    if (keyRow && keyRow.value) {
      this.stateKey = keyRow.value;
    } else {
      this.stateKey = randomTokenUrlSafe(32);
      this.sql.exec("INSERT INTO vault_meta (key, value) VALUES ('hmac_key', ?)", this.stateKey);
    }

    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_msg_purge ON bridge_message(purge_at) WHERE body IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_msg_code ON bridge_message(code);
      CREATE INDEX IF NOT EXISTS idx_inv_active ON bridge_invitation(last_active);
      CREATE INDEX IF NOT EXISTS idx_req_code ON bridge_work_request(code);
      CREATE INDEX IF NOT EXISTS idx_sub_secret_purge ON event_subscription(secret_purge_at) WHERE secret_b64 IS NOT NULL;
    `);

    this.files = new FileTransfers(this.sql, this.stateKey);
    if (migrated || backfilledTitles.rowsWritten > 0 || backfilledSecrets.rowsWritten > 0) {
      this.ctx.blockConcurrencyWhile(() => this.scheduleNextAlarm());
    }
  }

  private urlsEquivalent(storedUrl: string, canonicalUrl: string): boolean {
    if (storedUrl === canonicalUrl) return true;
    try {
      return canonicalizeCallbackUrl(storedUrl, this.callbackAllowlist) === canonicalUrl;
    } catch {
      return false;
    }
  }

  private async computeTextDigests(domain: "title:v1" | "body:v1", text: string): Promise<TextDigests> {
    const [mac, legacyRaw] = await Promise.all([
      hmacSha256Hex(this.stateKey, domain, text),
      sha256Hex(text),
    ]);
    return { v2: `v2:${mac}`, legacyRaw };
  }

  private workSetupPrompt(code: string): string {
    return this.connectorLabel
      ? `${this.connectorLabel}로 ${code} 자동 연결해줘`
      : `${code} 자동 연결해줘`;
  }

  private coworkSetupPrompt(code: string): string {
    return this.connectorLabel
      ? `${this.connectorLabel}로 ${code} 연결해줘`
      : `${code} 연결해줘`;
  }

  private coworkTaskPrompt(code: string): string {
    return this.connectorLabel
      ? `${this.connectorLabel}로 ${code} Work 요청 확인하고 진행해줘`
      : `${code} Work 요청 확인하고 진행해줘`;
  }

  private eventKey(code: string, name: string = WORK_EVENT): string {
    return `${name}:${code}`;
  }

  private firstRow<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...params: SqlStorageValue[]
  ): T | null {
    const rows = this.sql.exec<T>(query, ...params).toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  private isCaseIdleExpired(invitation: Record<string, SqlStorageValue>, now: number): boolean {
    return (invitation.last_active as number) <= now - this.caseIdleSeconds;
  }

  private isUnclaimedExpired(invitation: Record<string, SqlStorageValue>, now: number): boolean {
    return invitation.recipient_token === null && (invitation.expires as number) <= now;
  }

  private scrubUnclaimedExpired(code: string, now: number): void {
    this.sql.exec(
      "UPDATE bridge_message SET body = NULL, purged_at = ? WHERE code = ? AND body IS NOT NULL",
      now,
      code,
    );
    this.sql.exec("UPDATE bridge_invitation SET title = NULL WHERE code = ? AND title IS NOT NULL", code);
    const workKey = this.eventKey(code, WORK_EVENT);
    const joinKey = this.eventKey(code, JOIN_EVENT);
    const removed = this.sql.exec(
      "DELETE FROM event_subscription WHERE name = ? OR name = ?",
      workKey,
      joinKey,
    );
    if (removed.rowsWritten > 0) {
      this.bumpRevision(workKey, true);
      this.bumpRevision(joinKey, true);
    }
  }

  private touchCase(code: string, lastActive: number, now: number): void {
    if (lastActive < now - this.touchThrottleSeconds) {
      this.sql.exec("UPDATE bridge_invitation SET last_active = ? WHERE code = ?", now, code);
    }
  }

  private getRevisions(eventKey: string): { revision: number; bindingRevision: number } {
    const row = this.firstRow<{ revision: number; binding_revision: number }>(
      "SELECT revision, binding_revision FROM event_subscription_revision WHERE name = ?",
      eventKey,
    );
    return row ? { revision: row.revision, bindingRevision: row.binding_revision } : { revision: 0, bindingRevision: 0 };
  }

  private bumpRevision(eventKey: string, bumpBinding: boolean): { revision: number; bindingRevision: number } {
    const cur = this.getRevisions(eventKey);
    const next = {
      revision: cur.revision + 1,
      bindingRevision: bumpBinding ? cur.bindingRevision + 1 : cur.bindingRevision,
    };
    this.sql.exec(
      "INSERT OR REPLACE INTO event_subscription_revision (name, revision, binding_revision) VALUES (?, ?, ?)",
      eventKey,
      next.revision,
      next.bindingRevision,
    );
    return next;
  }

  private expireCaseRequests(code: string, now: number): void {
    this.sql.exec(
      "UPDATE bridge_message SET body = NULL, purged_at = ? WHERE code = ? AND body IS NOT NULL AND purge_at <= ?",
      now,
      code,
      now,
    );
    this.sql.exec(
      `UPDATE bridge_work_request
       SET delivery_status = 'expired', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
       WHERE code = ?
         AND reply_message_id IS NULL
         AND delivery_status IN ('pending', 'waiting_subscription', 'delivered')
         AND message_id IN (
           SELECT message_id FROM bridge_message WHERE code = ? AND (body IS NULL OR purge_at <= ?)
         )`,
      code,
      code,
      now,
    );
  }

  private async scheduleNextAlarm(): Promise<void> {
    const now = nowSeconds();
    const candidates: number[] = [];

    if (this.env.FILES) {
      const deadline = this.files.nextExpiry();
      if (deadline !== null) candidates.push(deadline);
    }

    const nextMsg = this.firstRow<{ next_at: number | null }>(
      "SELECT MIN(purge_at) AS next_at FROM bridge_message WHERE body IS NOT NULL",
    );
    if (nextMsg && typeof nextMsg.next_at === "number") candidates.push(nextMsg.next_at);

    const nextTitle = this.firstRow<{ next_at: number | null }>(
      "SELECT MIN(title_purge_at) AS next_at FROM bridge_invitation WHERE title IS NOT NULL AND title_purge_at > 0",
    );
    if (nextTitle && typeof nextTitle.next_at === "number") candidates.push(nextTitle.next_at);

    const nextUnclaimed = this.firstRow<{ next_at: number | null }>(
      `SELECT MIN(expires) AS next_at FROM bridge_invitation
       WHERE recipient_token IS NULL AND (
         title IS NOT NULL
         OR EXISTS (SELECT 1 FROM bridge_message WHERE bridge_message.code = bridge_invitation.code AND body IS NOT NULL)
         OR EXISTS (SELECT 1 FROM event_subscription WHERE name IN ('bridge.work_requested:' || bridge_invitation.code, 'bridge.cowork_joined:' || bridge_invitation.code))
       )`,
    );
    if (nextUnclaimed && typeof nextUnclaimed.next_at === "number") candidates.push(nextUnclaimed.next_at);

    const nextSecret = this.firstRow<{ next_at: number | null }>(
      "SELECT MIN(secret_purge_at) AS next_at FROM event_subscription WHERE secret_b64 IS NOT NULL AND secret_purge_at > 0",
    );
    if (nextSecret && typeof nextSecret.next_at === "number") candidates.push(nextSecret.next_at);

    const nextIdle = this.firstRow<{ next_at: number | null }>(
      "SELECT MIN(last_active) AS next_at FROM bridge_invitation",
    );
    if (nextIdle && typeof nextIdle.next_at === "number") {
      candidates.push(nextIdle.next_at + this.caseIdleSeconds);
    }

    if (candidates.length === 0) return;
    const earliest = Math.max(now + 0.5, Math.min(...candidates));
    await this.ctx.storage.setAlarm(Math.ceil(earliest * 1000));
  }

  private purgeExpired(now: number): void {
    // 1. Clear expired message bodies while retaining row + versioned keyed HMAC for idempotency and reply_to integrity.
    this.sql.exec(
      "UPDATE bridge_message SET body = NULL, purged_at = ? WHERE body IS NOT NULL AND purge_at <= ?",
      now,
      now,
    );

    // 2. Mark unreplied requests (including delivered requests past their finite TTL window) as terminal 'expired'.
    this.sql.exec(
      `UPDATE bridge_work_request
       SET delivery_status = 'expired', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
       WHERE reply_message_id IS NULL
         AND delivery_status IN ('pending', 'waiting_subscription', 'delivered')
         AND message_id IN (SELECT message_id FROM bridge_message WHERE body IS NULL OR purge_at <= ?)`,
      now,
    );

    // 3. Clear expired case titles while retaining keyed title_sha256/title_len.
    this.sql.exec(
      "UPDATE bridge_invitation SET title = NULL WHERE title IS NOT NULL AND title_purge_at > 0 AND title_purge_at <= ?",
      now,
    );

    // 4. Tombstone unclaimed expired invitations: scrub title, message bodies, and pre-join subscriptions,
    //    keeping the tombstone until idle expiry so get_bridge_work_status still accurately returns 'invitation_expired'.
    const expiredUnclaimed = this.sql
      .exec<{ code: string }>(
        `SELECT code FROM bridge_invitation
         WHERE recipient_token IS NULL AND expires <= ?
           AND (
             title IS NOT NULL
             OR EXISTS (SELECT 1 FROM bridge_message WHERE bridge_message.code = bridge_invitation.code AND body IS NOT NULL)
             OR EXISTS (SELECT 1 FROM event_subscription WHERE name IN ('bridge.work_requested:' || bridge_invitation.code, 'bridge.cowork_joined:' || bridge_invitation.code))
           )`,
        now,
      )
      .toArray();
    for (const row of expiredUnclaimed) {
      this.scrubUnclaimedExpired(row.code, now);
    }

    // 5. Scrub expired subscription signing secrets after grace period (keep id/url/expires for same-sub recognition).
    this.sql.exec(
      "UPDATE event_subscription SET secret_b64 = NULL WHERE secret_b64 IS NOT NULL AND secret_purge_at > 0 AND secret_purge_at <= ?",
      now,
    );

    // 6. Delete idle cases past CASE_IDLE_SECONDS along with their tokens, subscriptions, and revisions.
    const idleCutoff = now - this.caseIdleSeconds;
    const idleCases = this.sql
      .exec<{ code: string }>("SELECT code FROM bridge_invitation WHERE last_active <= ?", idleCutoff)
      .toArray();
    for (const row of idleCases) {
      this.deleteCase(row.code);
    }
  }

  private deleteCase(code: string): void {
    const workKey = this.eventKey(code, WORK_EVENT);
    const joinKey = this.eventKey(code, JOIN_EVENT);
    this.files.expireCase(code);
    this.sql.exec("DELETE FROM bridge_work_request WHERE code = ?", code);
    this.sql.exec("DELETE FROM bridge_connection WHERE code = ?", code);
    this.sql.exec("DELETE FROM bridge_message WHERE code = ?", code);
    this.sql.exec("DELETE FROM event_subscription WHERE name = ? OR name = ?", workKey, joinKey);
    this.sql.exec("DELETE FROM event_subscription_revision WHERE name = ? OR name = ?", workKey, joinKey);
    this.sql.exec("DELETE FROM bridge_invitation WHERE code = ?", code);
  }

  async alarm(): Promise<void> {
    this.purgeExpired(nowSeconds());
    if (this.env.FILES) await this.files.cleanup(this.env.FILES);
    await this.scheduleNextAlarm();
  }

  private membership(
    token: string,
    now: number,
  ): {
    invitation: Record<string, SqlStorageValue>;
    role: "work" | "cowork";
  } {
    const invitation = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE sender_token = ? OR recipient_token = ?",
      token,
      token,
    );
    if (!invitation) {
      throw new Error("Use the session token returned in this chat");
    }
    if (this.isCaseIdleExpired(invitation, now)) {
      this.deleteCase(invitation.code as string);
      throw new Error("Use the session token returned in this chat");
    }
    const sender = invitation.sender as "work" | "cowork";
    const role = token === invitation.sender_token ? sender : PEER_ROLES[sender];
    return { invitation, role };
  }

  private pairedCode(
    token: string,
    expectedRole: "work" | "cowork",
    now: number,
  ): { code: string; lastActive: number } {
    const { invitation, role } = this.membership(token, now);
    if (role !== expectedRole || !invitation.recipient_token) {
      throw new Error(`Use the joined ${expectedRole} chat's session token`);
    }
    return { code: invitation.code as string, lastActive: invitation.last_active as number };
  }

  private subscriptionRecord(name: string): SubscriptionRow | null {
    return this.firstRow<SubscriptionRow & Record<string, SqlStorageValue>>(
      "SELECT name, id, url, secret_b64, expires, verified_at, secret_purge_at, include_request_token FROM event_subscription WHERE name = ?",
      name,
    );
  }

  private subscriptionStatus(sub: SubscriptionRow | null, now: number): FlatJsonObject {
    if (!sub) {
      return { work_subscription_state: "no_record", work_subscription_active: false };
    }
    const active = sub.expires > now && sub.secret_b64 !== null;
    return {
      work_subscription_state: active ? "active" : "expired",
      work_subscription_active: active,
      work_event_request_token_enabled: Boolean(sub.include_request_token),
      subscription_id: sub.id,
      refresh_before: isoTime(sub.expires),
      subscription_verified_at: isoTime(sub.verified_at),
    };
  }

  private joinStatus(invitation: Record<string, SqlStorageValue>, now: number): FlatJsonObject {
    const expired = (invitation.expires as number) <= now;
    const status = expired ? "invitation_expired" : "awaiting_peer_join";
    const code = invitation.code as string;
    const waitingFor = invitation.sender === "cowork" ? "work" : "cowork";
    const result: FlatJsonObject = {
      status,
      code,
      joined: false,
      work_subscription_active: false,
      waiting_for: waitingFor,
    };
    if (status === "awaiting_peer_join" && waitingFor === "work") {
      result.work_setup_prompt = this.workSetupPrompt(code);
      result.work_setup_target = "new_work_chat";
    }
    if (status === "awaiting_peer_join" && waitingFor === "cowork") {
      result.cowork_setup_prompt = this.coworkSetupPrompt(code);
    }
    return result;
  }

  private awaitingSubscription(code: string, sender: string, subStatus: FlatJsonObject): FlatJsonObject {
    const prompt = this.workSetupPrompt(code);
    const target = sender === "work" ? "originating Work chat" : "already joined Work chat";
    return {
      status: "no_active_work_subscription",
      code,
      joined: true,
      ...subStatus,
      work_setup_prompt: prompt,
      work_setup_target: target.toLowerCase().replace(/ /g, "_"),
      next_step: `Enter '${prompt}' in the ${target}.`,
    };
  }

  private peerInboxSummary(
    invitation: Record<string, SqlStorageValue>,
    role: "work" | "cowork",
    now: number,
  ): Record<string, JsonPrimitive | string[]> {
    const code = invitation.code as string;
    const peerRole = PEER_ROLES[role];
    const unreadRows = this.sql
      .exec<{ message_id: string }>(
        `SELECT message_id FROM bridge_message
         WHERE code = ? AND sender = ? AND body IS NOT NULL AND purge_at > ? AND peer_read_at IS NULL
         ORDER BY rowid ASC`,
        code,
        peerRole,
        now,
      )
      .toArray();
    const out: Record<string, JsonPrimitive | string[]> = {
      unread_peer_message_count: unreadRows.length,
    };
    if (unreadRows.length > 0) {
      out.unread_peer_message_ids = unreadRows.slice(0, 5).map((r) => r.message_id);
    }

    if (role === "cowork" && invitation.sender === "cowork") {
      const staged = this.firstRow<{ message_id: string }>(
        "SELECT message_id FROM bridge_message WHERE code = ? AND sender = 'cowork' AND operation_key = ?",
        code,
        invitation.start_key as string,
      );
      if (staged) {
        const initReply = this.firstRow<{
          message_id: string;
          body: string | null;
          purge_at: number;
          peer_read_at: number | null;
        }>(
          `SELECT message_id, body, purge_at, peer_read_at FROM bridge_message
           WHERE code = ? AND sender = 'work' AND reply_to = ?
           ORDER BY rowid DESC LIMIT 1`,
          code,
          staged.message_id,
        );
        if (initReply) {
          const live = initReply.body !== null && initReply.purge_at > now;
          out.initial_work_reply_status = !live
            ? "expired"
            : initReply.peer_read_at === null
              ? "unread"
              : "read";
          out.initial_work_reply_id = initReply.message_id;
        } else {
          out.initial_work_reply_status = "none";
        }
      }
    }
    return out;
  }

  private markPeerMessagesRead(
    code: string,
    role: "work" | "cowork",
    messageIds: string[],
    now: number,
  ): boolean {
    if (messageIds.length === 0) return false;
    const peerRole = PEER_ROLES[role];
    let tightened = false;

    for (const mid of messageIds) {
      if (role === "cowork" && this.recordFirstReadIfNeeded(mid, now)) {
        tightened = true;
      }
      const row = this.firstRow<{
        sender: string;
        purge_at: number;
        has_body: number;
        peer_read_at: number | null;
      }>(
        "SELECT sender, purge_at, body IS NOT NULL AS has_body, peer_read_at FROM bridge_message WHERE code = ? AND message_id = ?",
        code,
        mid,
      );
      if (!row || row.sender !== peerRole || !row.has_body) continue;
      if (row.peer_read_at === null) {
        this.sql.exec(
          "UPDATE bridge_message SET peer_read_at = ? WHERE message_id = ? AND peer_read_at IS NULL",
          now,
          mid,
        );
        // Never shorten the completion deadline of an unfinished automated Work request!
        const openAutoReq = this.firstRow<{ ok: number }>(
          "SELECT 1 AS ok FROM bridge_work_request WHERE message_id = ? AND reply_message_id IS NULL",
          mid,
        );
        if (!openAutoReq) {
          const newPurgeAt = Math.min(row.purge_at, now + this.readGraceSeconds);
          if (newPurgeAt < row.purge_at) {
            this.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?", newPurgeAt, mid);
            tightened = true;
          }
        }
      }
    }

    return tightened;
  }

  private recordRecoveryFailure(now: number): void {
    this.recoveryFailTimestamps = this.recoveryFailTimestamps.filter((t) => now - t < RECOVERY_FAIL_WINDOW_SECONDS);
    this.recoveryFailTimestamps.push(now);
  }

  private checkRecoveryRateLimit(now: number): void {
    this.recoveryFailTimestamps = this.recoveryFailTimestamps.filter((t) => now - t < RECOVERY_FAIL_WINDOW_SECONDS);
    if (this.recoveryFailTimestamps.length >= RECOVERY_MAX_FAILURES) {
      throw new Error("Too many failed recovery attempts; try again shortly");
    }
  }

  async recoverBridgeSession(roleInput: string, codeInput: string): Promise<JsonObject> {
    if (!this.allowCodeRecovery) {
      throw new Error("Case recovery by code is disabled on this deployment");
    }
    const role = assertRole(roleInput);
    const code = boundedText(codeInput, 8).toUpperCase();
    const now = nowSeconds();
    this.checkRecoveryRateLimit(now);

    const invitation = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE code = ?",
      code,
    );
    if (!invitation) {
      this.recordRecoveryFailure(now);
      return { status: "invitation_unavailable" };
    }
    if (this.isCaseIdleExpired(invitation, now)) {
      this.deleteCase(code);
      this.recordRecoveryFailure(now);
      return { status: "invitation_unavailable" };
    }

    const sender = invitation.sender as "work" | "cowork";
    let token: string;
    if (role === sender) {
      if (this.isUnclaimedExpired(invitation, now)) {
        this.scrubUnclaimedExpired(code, now);
        this.recordRecoveryFailure(now);
        return { status: "invitation_expired", code };
      }
      token = invitation.sender_token as string;
    } else {
      if (!invitation.recipient_token) {
        this.recordRecoveryFailure(now);
        return { status: "invitation_not_claimed", code };
      }
      token = invitation.recipient_token as string;
    }

    this.touchCase(code, invitation.last_active as number, now);
    const workConnection = this.computeWorkStatus(token, now);
    return {
      status: "recovered",
      code,
      role,
      joined: invitation.recipient_token !== null,
      title: this.liveTitle(invitation, now),
      session_token: token,
      work_connection: workConnection,
    };
  }

  private liveTitle(invitation: Record<string, SqlStorageValue>, now: number): string {
    const title = invitation.title;
    if (typeof title !== "string" || !title) return "";
    const purgeAt = Number(invitation.title_purge_at || 0);
    if (purgeAt > 0 && purgeAt <= now) return "";
    if (this.isUnclaimedExpired(invitation, now)) return "";
    return title;
  }

  private liveMessages(code: string, now: number): FlatJsonObject[] {
    // Budget the overview inside SQLite so a busy case never loads 100 full documents.
    const rows = this.sql.exec<{
      message_id: string; sender: string; reply_to: string | null; body: string | null; body_len: number;
    }>(
      `WITH recent AS (
         SELECT rowid AS seq, message_id, sender, reply_to, body_len
         FROM bridge_message WHERE code = ? AND body IS NOT NULL AND purge_at > ?
         ORDER BY rowid DESC LIMIT ?
       ), budget AS (
         SELECT *, sum(CASE WHEN body_len <= ? THEN body_len ELSE 0 END)
           OVER (ORDER BY seq DESC) AS running_units FROM recent
       )
       SELECT b.message_id, b.sender, b.reply_to, b.body_len,
              CASE WHEN b.body_len <= ? AND b.running_units <= ? THEN m.body END AS body
       FROM budget b JOIN bridge_message m ON m.rowid = b.seq ORDER BY b.seq`,
      code, now, MAX_HANDOFF_MESSAGES, INLINE_TEXT_UNITS, INLINE_TEXT_UNITS, INLINE_TEXT_UNITS,
    ).toArray();
    return rows.map(({ body_len, ...message }) => message.body === null
      ? { ...message, body_length: body_len, next_offset: 0, next_page_id: pageId(message.message_id, false, 0) }
      : message);
  }

  private recordFirstReadIfNeeded(replyMessageId: string, now: number): boolean {
    const req = this.firstRow<{ message_id: string; first_read_at: number | null }>(
      "SELECT message_id, first_read_at FROM bridge_work_request WHERE reply_message_id = ?",
      replyMessageId,
    );
    if (!req || req.first_read_at !== null) return false;
    const msg = this.firstRow<{ purge_at: number }>(
      "SELECT purge_at FROM bridge_message WHERE message_id = ?",
      replyMessageId,
    );
    if (!msg) return false;
    const newPurgeAt = Math.min(msg.purge_at, now + this.readGraceSeconds);
    this.sql.exec(
      "UPDATE bridge_work_request SET first_read_at = ? WHERE message_id = ? AND first_read_at IS NULL",
      now,
      req.message_id,
    );
    this.sql.exec("UPDATE bridge_message SET purge_at = ? WHERE message_id = ?", newPurgeAt, replyMessageId);
    return true;
  }

  private matchAndUpgradeDigest(storedHash: string, digests: TextDigests): { ok: boolean; upgraded: boolean } {
    if (storedHash.startsWith("v2:")) {
      return { ok: storedHash === digests.v2, upgraded: false };
    }
    if (storedHash && storedHash === digests.legacyRaw) {
      return { ok: true, upgraded: true };
    }
    return { ok: false, upgraded: false };
  }

  private storeMessageSync(
    code: string,
    role: "work" | "cowork",
    body: string,
    digests: TextDigests,
    operationKey: string,
    replyTo: string | null,
    now: number,
  ): { status: "sent" | "already_sent"; message_id: string } {
    const len = body.length;
    const prior = this.firstRow<{
      message_id: string;
      body_sha256: string;
      body_len: number;
      reply_to: string | null;
    }>(
      `SELECT message_id, body_sha256, body_len, reply_to FROM bridge_message
       WHERE code = ? AND sender = ? AND operation_key = ?`,
      code,
      role,
      operationKey,
    );
    if (prior) {
      const match = this.matchAndUpgradeDigest(prior.body_sha256, digests);
      if (!match.ok || prior.body_len !== len || prior.reply_to !== replyTo) {
        throw new Error("This operation key is already used for a different message");
      }
      if (match.upgraded) {
        this.sql.exec("UPDATE bridge_message SET body_sha256 = ? WHERE message_id = ?", digests.v2, prior.message_id);
      }
      return { status: "already_sent", message_id: prior.message_id };
    }
    const messageId = `bridge_msg_${randomHex(8)}`;
    const purgeAt = now + this.messageTtlSeconds;
    this.sql.exec(
      `INSERT INTO bridge_message
         (code, message_id, sender, body, body_sha256, body_len, operation_key, reply_to, created_at, purge_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      code,
      messageId,
      role,
      body,
      digests.v2,
      len,
      operationKey,
      replyTo,
      now,
      purgeAt,
    );
    return { status: "sent", message_id: messageId };
  }

  async startBridgeHandoff(
    roleInput: string,
    titleInput: string,
    messageInput: string,
    operationKeyInput: string,
    existingCodeInput: string | null = null,
    intentInput: string | null = null,
  ): Promise<JsonObject> {
    const role = assertRole(roleInput);
    const title = boundedText(titleInput, 120);
    const body = messageText(messageInput);
    const operationKey = boundedText(operationKeyInput, 100);
    const existingCode = existingCodeInput === null ? null : boundedText(existingCodeInput, 8).toUpperCase();
    const intent = assertIntent(intentInput);
    // Compute versioned HMACs + legacy fallback BEFORE first SQL read so zero awaits interleave reads/writes.
    const [titleDigests, bodyDigests] = await Promise.all([
      this.computeTextDigests("title:v1", title),
      this.computeTextDigests("body:v1", body),
    ]);

    const now = nowSeconds();
    let invitation = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE sender = ? AND start_key = ?",
      role,
      operationKey,
    );
    if (existingCode !== null && (!invitation || invitation.code !== existingCode ||
        this.isCaseIdleExpired(invitation, now) || this.isUnclaimedExpired(invitation, now))) {
      return { status: "invitation_unavailable" };
    }
    if (invitation && this.isCaseIdleExpired(invitation, now)) {
      this.deleteCase(invitation.code as string);
      invitation = null;
    }

    let code: string;
    let token: string;
    let resolvedIntent: "setup" | "task" = intent;
    if (invitation) {
      code = invitation.code as string;
      token = invitation.sender_token as string;
      resolvedIntent = invitation.initial_intent === "task" ? "task" : "setup";
      const storedHash = String(invitation.title_sha256 || "");
      const storedLen = Number(invitation.title_len || 0);
      if (storedHash) {
        const match = this.matchAndUpgradeDigest(storedHash, titleDigests);
        if (!match.ok || storedLen !== title.length) {
          throw new Error("This operation key is already used for a different invitation");
        }
        if (match.upgraded) {
          this.sql.exec("UPDATE bridge_invitation SET title_sha256 = ? WHERE code = ?", titleDigests.v2, code);
        }
      } else if (invitation.title !== null && invitation.title === title) {
        this.sql.exec(
          "UPDATE bridge_invitation SET title_sha256 = ?, title_len = ? WHERE code = ?",
          titleDigests.v2,
          title.length,
          code,
        );
      } else {
        throw new Error("This operation key is already used for a different invitation");
      }
      if (!this.isUnclaimedExpired(invitation, now)) {
        this.touchCase(code, invitation.last_active as number, now);
      } else {
        this.scrubUnclaimedExpired(code, now);
      }
    } else {
      code = randomHex(4).toUpperCase();
      token = randomTokenUrlSafe(24);
      this.sql.exec(
        `INSERT INTO bridge_invitation
           (code, sender, title, title_sha256, title_len, title_purge_at, start_key, sender_token, expires, last_active, initial_intent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        code,
        role,
        title,
        titleDigests.v2,
        title.length,
        now + this.messageTtlSeconds,
        operationKey,
        token,
        now + INVITE_SECONDS,
        now,
        intent,
      );
    }

    const msg = this.storeMessageSync(code, role, body, bodyDigests, operationKey, null, now);
    const workConnection = this.computeWorkStatus(token, now);
    await this.scheduleNextAlarm();
    return {
      ...msg,
      code,
      title,
      initial_intent: resolvedIntent,
      session_token: token,
      work_connection: workConnection,
    };
  }

  async joinBridgeHandoff(
    roleInput: string,
    codeInput: string,
    operationKeyInput: string,
  ): Promise<JoinResult> {
    const role = assertRole(roleInput);
    const code = boundedText(codeInput, 8).toUpperCase();
    const operationKey = boundedText(operationKeyInput, 100);
    const now = nowSeconds();

    const invitation = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE code = ?",
      code,
    );
    if (!invitation || role !== PEER_ROLES[invitation.sender as "work" | "cowork"]) {
      return { result: { status: "invitation_unavailable" } };
    }
    if (this.isCaseIdleExpired(invitation, now)) {
      this.deleteCase(code);
      return { result: { status: "invitation_unavailable" } };
    }

    let status: "joined" | "already_joined";
    let token: string;
    if (invitation.join_key === operationKey) {
      status = "already_joined";
      token = invitation.recipient_token as string;
    } else if (invitation.recipient_token) {
      return { result: { status: "invitation_already_claimed" } };
    } else if ((invitation.expires as number) <= now) {
      this.scrubUnclaimedExpired(code, now);
      return { result: { status: "invitation_unavailable" } };
    } else {
      status = "joined";
      token = randomTokenUrlSafe(24);
      this.sql.exec(
        "UPDATE bridge_invitation SET join_key = ?, recipient_token = ?, last_active = ? WHERE code = ?",
        operationKey,
        token,
        now,
        code,
      );
    }

    this.touchCase(code, invitation.last_active as number, now);
    let joinNotice: JoinNoticeJob | undefined;
    let noticeState: FlatJsonObject | undefined;

    if (role === "cowork") {
      this.sql.exec(
        "INSERT OR IGNORE INTO bridge_connection (code, role, receipt_id, created_at) VALUES (?, ?, ?, ?)",
        code,
        role,
        `bridge_conn_${randomHex(8)}`,
        now,
      );
      const conn = this.firstRow<{
        receipt_id: string;
        created_at: number;
        delivered: number;
        lease_until: number | null;
      }>(
        "SELECT receipt_id, created_at, delivered, lease_until FROM bridge_connection WHERE code = ? AND role = 'cowork'",
        code,
      );
      const joinEventKey = this.eventKey(code, JOIN_EVENT);
      const sub = this.subscriptionRecord(joinEventKey);
      if (conn && conn.delivered === 1) {
        noticeState = { status: "already_delivered", receipt_id: conn.receipt_id };
      } else if (conn && conn.lease_until !== null && conn.lease_until > now) {
        noticeState = { status: "delivery_in_flight", receipt_id: conn.receipt_id };
      } else if (conn && sub && sub.expires > now && sub.secret_b64 !== null) {
        const attemptId = `att_${randomHex(8)}`;
        const bindingRev = this.getRevisions(joinEventKey).bindingRevision;
        this.sql.exec(
          `UPDATE bridge_connection SET attempt_id = ?, lease_until = ?, attempt_sub_revision = ?
           WHERE code = ? AND role = 'cowork' AND delivered = 0`,
          attemptId,
          now + DELIVERY_LEASE_SECONDS,
          bindingRev,
          code,
        );
        joinNotice = {
          code,
          receipt_id: conn.receipt_id,
          attempt_id: attemptId,
          attempt_binding_rev: bindingRev,
          created_at: isoTime(conn.created_at),
          subscription_id: sub.id,
          url: sub.url,
          secret_b64: sub.secret_b64,
        };
      } else {
        noticeState = { status: "no_active_work_connection_notice" };
      }
    }

    const refreshedInv = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE code = ?",
      code,
    )!;
    const messages = this.liveMessages(code, now);
    this.markPeerMessagesRead(
      code,
      role,
      messages.filter((m) => m.body !== null).map((m) => m.message_id as string),
      now,
    );
    const workConnection = this.computeWorkStatus(token, now);
    await this.scheduleNextAlarm();

    const result: JsonObject = {
      status,
      code,
      title: this.liveTitle(refreshedInv, now),
      initial_intent: refreshedInv.initial_intent === "task" ? "task" : "setup",
      session_token: token,
      messages,
      work_connection: workConnection,
    };
    if (messages.some(m => m.next_page_id)) result.page_read_hint = PAGE_READ_HINT;
    if (role === "cowork" && noticeState) {
      result.work_notice_delivery = noticeState;
    }
    return { result, joinNotice };
  }

  private verifyJoinAttemptFence(job: JoinNoticeJob, now: number, timeoutMs: number): boolean {
    const inv = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE code = ?",
      job.code,
    );
    if (!inv || this.isCaseIdleExpired(inv, now)) {
      if (inv) this.deleteCase(job.code);
      return false;
    }
    const conn = this.firstRow<{
      delivered: number;
      attempt_id: string | null;
      lease_until: number | null;
      attempt_sub_revision: number | null;
    }>(
      "SELECT delivered, attempt_id, lease_until, attempt_sub_revision FROM bridge_connection WHERE code = ? AND role = 'cowork'",
      job.code,
    );
    if (
      !conn ||
      conn.delivered !== 0 ||
      conn.attempt_id !== job.attempt_id ||
      conn.attempt_sub_revision !== job.attempt_binding_rev
    ) {
      return false;
    }
    if (conn.lease_until === null || conn.lease_until <= now) {
      this.sql.exec(
        `UPDATE bridge_connection SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
         WHERE code = ? AND role = 'cowork' AND attempt_id = ?`,
        job.code,
        job.attempt_id,
      );
      return false;
    }
    const joinEventKey = this.eventKey(job.code, JOIN_EVENT);
    const sub = this.subscriptionRecord(joinEventKey);
    const { bindingRevision } = this.getRevisions(joinEventKey);
    if (
      !sub ||
      sub.id !== job.subscription_id ||
      !this.urlsEquivalent(sub.url, job.url) ||
      sub.secret_b64 !== job.secret_b64 ||
      sub.expires <= now ||
      bindingRevision !== job.attempt_binding_rev
    ) {
      this.sql.exec(
        `UPDATE bridge_connection SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
         WHERE code = ? AND role = 'cowork' AND attempt_id = ?`,
        job.code,
        job.attempt_id,
      );
      return false;
    }
    // Hold the active lease across the bounded outbound call so no concurrent retry overlaps it.
    const requiredLease = Math.max(conn.lease_until, now + Math.max(50, timeoutMs) / 1000 + 2);
    if (requiredLease > conn.lease_until) {
      this.sql.exec(
        `UPDATE bridge_connection SET lease_until = ?
         WHERE code = ? AND role = 'cowork' AND attempt_id = ?`,
        requiredLease,
        job.code,
        job.attempt_id,
      );
    }
    return true;
  }

  async executeJoinNoticeDelivery(job: JoinNoticeJob, timeoutMs = 8000): Promise<FlatJsonObject> {
    const task = (async (): Promise<FlatJsonObject> => {
      const eventPayload = {
        eventId: job.receipt_id,
        name: JOIN_EVENT,
        timestamp: job.created_at,
        data: { code: job.code, receipt_id: job.receipt_id },
        cursor: null,
      };
      let prepared;
      try {
        prepared = await prepareSignedWebhook(
          job.url,
          base64ToBytes(job.secret_b64),
          job.subscription_id,
          job.receipt_id,
          eventPayload,
          { timeoutMs, allowlist: this.callbackAllowlist },
        );
      } catch {
        await this.finishJoinNoticeDelivery(job.code, job.attempt_id, job.attempt_binding_rev, false);
        return { status: "delivery_failed", request_id: job.receipt_id };
      }

      // SYNCHRONOUS DO pre-send fence: zero awaits between SQL check and fetch()!
      if (!this.verifyJoinAttemptFence(job, nowSeconds(), timeoutMs)) {
        return { status: "delivery_cancelled", request_id: job.receipt_id };
      }
      const fetchPromise = fetch(prepared.url, prepared.init);

      let delivered = false;
      let httpStatus: number | null = null;
      try {
        const res = await finalizeWebhookResponse(await fetchPromise, false);
        httpStatus = res.status;
        delivered = res.status >= 200 && res.status < 300;
      } catch {
        delivered = false;
      }

      const outcome = await this.finishJoinNoticeDelivery(job.code, job.attempt_id, job.attempt_binding_rev, delivered);
      if (delivered && !outcome.committed) {
        return { status: "delivery_cancelled", request_id: job.receipt_id };
      }
      const out: FlatJsonObject = {
        status: delivered ? "delivered" : "delivery_failed",
        request_id: job.receipt_id,
      };
      if (httpStatus !== null) out.http_status = httpStatus;
      return out;
    })();

    this.ctx.waitUntil(task.catch(() => {}));
    return await task;
  }

  async finishJoinNoticeDelivery(
    code: string,
    attemptId: string,
    attemptBindingRev: number,
    delivered: boolean,
  ): Promise<{ committed: boolean }> {
    const joinEventKey = this.eventKey(code, JOIN_EVENT);
    const currentBindingRev = this.getRevisions(joinEventKey).bindingRevision;
    if (delivered) {
      if (currentBindingRev !== attemptBindingRev) {
        this.sql.exec(
          `UPDATE bridge_connection
           SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
           WHERE code = ? AND role = 'cowork' AND attempt_id = ?`,
          code,
          attemptId,
        );
        return { committed: false };
      }
      const cursor = this.sql.exec(
        `UPDATE bridge_connection
         SET delivered = 1, attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
         WHERE code = ? AND role = 'cowork' AND delivered = 0 AND attempt_id = ? AND attempt_sub_revision = ?`,
        code,
        attemptId,
        attemptBindingRev,
      );
      return { committed: cursor.rowsWritten > 0 };
    }
    this.sql.exec(
      `UPDATE bridge_connection
       SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
       WHERE code = ? AND role = 'cowork' AND attempt_id = ?`,
      code,
      attemptId,
    );
    return { committed: false };
  }

  private async makeEventRequestToken(job: DeliveryJob): Promise<string> {
    const expiresAt = Math.floor(Date.parse(job.created_at) / 1000 + Math.min(this.messageTtlSeconds, 3600));
    const prefix = `${EVENT_TOKEN_PREFIX}${job.code}.${job.attempt_binding_rev}.${expiresAt}.${job.subscription_id}`;
    const mac = await hmacSha256Hex(this.stateKey, "event-request:v1", `${prefix}:${job.message_id}`);
    return `${prefix}.${mac}`;
  }

  private async verifyEventRequestToken(token: string, messageId: string): Promise<EventRequestGrant> {
    const match = /^event1\.([A-Z0-9_-]{1,8})\.(\d{1,16})\.(\d{1,12})\.(sub_[a-zA-Z0-9_-]{1,80})\.([a-f0-9]{64})$/.exec(token);
    if (!match) throw new Error("Invalid or expired Work event authorization");
    const prefix = token.slice(0, token.lastIndexOf("."));
    const mac = await hmacSha256Hex(this.stateKey, "event-request:v1", `${prefix}:${messageId}`);
    if (!(await timingSafeEqualStr(match[5], mac))) throw new Error("Invalid or expired Work event authorization");
    return { code: match[1], bindingRevision: Number(match[2]), expiresAt: Number(match[3]), subscriptionId: match[4] };
  }

  // Run after all async credential checks, in the same synchronous turn as the
  // protected read or write. Rotation and unsubscribe invalidate old events.
  private activeEventRequest(grant: EventRequestGrant, messageId: string, now: number) {
    const key = this.eventKey(grant.code, WORK_EVENT);
    const sub = this.subscriptionRecord(key);
    const row = this.firstRow<{
      last_active: number; queued_subscription_id: string | null; delivery_status: string;
      attempt_sub_revision: number | null; lease_until: number | null; dispatched_binding_rev: number | null;
      reply_message_id: string | null; body: string | null; purge_at: number; reply_to: string | null;
    }>(
      `SELECT i.last_active, r.queued_subscription_id, r.delivery_status, r.attempt_sub_revision,
              r.lease_until, r.dispatched_binding_rev, r.reply_message_id, m.body, m.purge_at, m.reply_to
       FROM bridge_work_request r
       JOIN bridge_message m ON m.message_id = r.message_id AND m.code = r.code
       JOIN bridge_invitation i ON i.code = r.code
       WHERE r.code = ? AND r.message_id = ? AND i.recipient_token IS NOT NULL`,
      grant.code, messageId,
    );
    if (!row || !sub || !sub.include_request_token || grant.expiresAt <= now ||
        this.isCaseIdleExpired(row, now) || sub.id !== grant.subscriptionId || sub.id !== row.queued_subscription_id ||
        this.getRevisions(key).bindingRevision !== grant.bindingRevision) {
      throw new Error("Invalid or expired Work event authorization");
    }
    // Natural subscription expiry stops new sends; an already-dispatched exact grant may still finish
    // through its request deadline as long as the binding, opt-in, and request remain valid.
    const pendingDispatched =
      (row.delivery_status === "pending" || row.delivery_status === "waiting_subscription") &&
      ((row.attempt_sub_revision === grant.bindingRevision && (row.lease_until ?? 0) > now) ||
        row.dispatched_binding_rev === grant.bindingRevision);
    if ((row.delivery_status !== "delivered" && !pendingDispatched) ||
        (!row.reply_message_id && (row.body === null || row.purge_at <= now))) {
      throw new Error("Work event request is no longer available");
    }
    return row;
  }

  async prepareFile(token: string, messageId: string | null, operationKey: string, filename: string, size: unknown, sha256: string) {
    if (!this.env.FILES) throw new Error("Temporary file transfer is not enabled");
    const grant = token.startsWith(EVENT_TOKEN_PREFIX)
      ? await this.verifyEventRequestToken(token, boundedText(messageId, 64)) : null;
    const now = nowSeconds();
    let code: string;
    let scope: string;
    if (grant) {
      if (this.activeEventRequest(grant, messageId!, now).reply_message_id) throw new Error("Work reply already saved");
      code = grant.code;
      scope = messageId!;
    } else {
      const { invitation, role } = this.membership(token, now);
      if (!invitation.recipient_token) throw new Error("Pair the two chats before transferring a file");
      code = String(invitation.code);
      scope = role;
    }
    const ticket = await this.files.reserve(code, scope, boundedText(operationKey, 100), filename, size, sha256,
      grant ? JSON.stringify(grant) : null);
    await this.scheduleNextAlarm();
    return ticket;
  }

  async fetch(request: Request): Promise<Response> {
    return this.files.serve(request, this.env.FILES, (grant, messageId) => {
      try {
        return !this.activeEventRequest(JSON.parse(grant) as EventRequestGrant, messageId, nowSeconds()).reply_message_id;
      } catch {
        return false;
      }
    });
  }

  async readBridgeTextPage(sessionToken: string, messageIdInput: string, offset: unknown, source: unknown): Promise<JsonObject> {
    const messageId = boundedText(messageIdInput, 64);
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset >= MAX_TEXT_UNITS) {
      throw new Error("Use the non-negative body_offset supplied by the previous result");
    }
    if (source !== undefined && source !== "message" && source !== "reply_to") throw new Error("Invalid page_source");
    let code: string;
    let role: "work" | "cowork";
    let targetId = messageId;
    const grant = sessionToken.startsWith(EVENT_TOKEN_PREFIX) ? await this.verifyEventRequestToken(sessionToken, messageId) : null;
    const now = nowSeconds();
    if (grant) {
      const request = this.activeEventRequest(grant, messageId, now);
      if (request.reply_message_id) throw new Error("This Work request is already complete");
      code = grant.code;
      role = "work";
      if (source === "reply_to") {
        if (!request.reply_to) throw new Error("This request has no linked parent");
        targetId = request.reply_to;
      }
    } else {
      const member = this.membership(sessionToken, now);
      if (source === "reply_to") throw new Error("With a case token use the exact parent message ID");
      if (this.isUnclaimedExpired(member.invitation, now)) throw new Error("Invitation expired");
      code = member.invitation.code as string;
      role = member.role;
      this.touchCase(code, member.invitation.last_active as number, now);
    }
    const row = this.firstRow<{ body: string }>(
      "SELECT body FROM bridge_message WHERE code = ? AND message_id = ? AND body IS NOT NULL AND purge_at > ?",
      code, targetId, now,
    );
    if (!row) throw new Error("Message unavailable or expired");
    const body = row.body;
    const insidePair = (i: number) => i > 0 && /[\uD800-\uDBFF]/.test(body.charAt(i - 1)) && /[\uDC00-\uDFFF]/.test(body.charAt(i));
    if (offset >= body.length || insidePair(offset)) throw new Error("Use the body_offset supplied by the server");
    let end = Math.min(offset + PAGE_UNITS, body.length);
    if (insidePair(end)) end--;
    if (end === body.length && this.markPeerMessagesRead(code, role, [targetId], now)) await this.scheduleNextAlarm();
    return {
      message_id: targetId, body_offset: offset, body_length: body.length,
      text: body.slice(offset, end), next_offset: end < body.length ? end : null,
      next_page_id: end < body.length ? pageId(messageId, source === "reply_to", end) : null,
    };
  }

  async readBridgeHandoff(sessionToken: string, messageIdInput: string | null = null): Promise<JsonObject> {
    // The existing message_id parameter also works on clients with a cached MCP schema.
    const cursor = messageIdInput?.match(/^page:([^:]{1,64}):([mp]):(\d{1,6})$/);
    if (cursor) return this.readBridgeTextPage(sessionToken, cursor[1], Number(cursor[3]), cursor[2] === "p" ? "reply_to" : "message");
    if (sessionToken.startsWith(EVENT_TOKEN_PREFIX)) {
      if (!messageIdInput) throw new Error("Provide the message ID from this Work event");
      const messageId = boundedText(messageIdInput, 64);
      const grant = await this.verifyEventRequestToken(sessionToken, messageId);
      const now = nowSeconds();
      const row = this.activeEventRequest(grant, messageId, now);
      if (row.reply_message_id) return { status: "already_completed", reply_id: row.reply_message_id, response_guidance: RESULT_PRESENTATION, messages: [] };
      const message = messageView({ message_id: messageId, sender: "cowork", body: row.body, reply_to: row.reply_to });
      const out: JsonObject = {
        code: grant.code,
        role: "work",
        joined: true,
        requested_message: message,
        html_delivery: HTML_WORK_DELIVERY,
        document_delivery: DOCUMENT_GUIDE,
        response_guidance: RESULT_PRESENTATION,
        messages: [message],
      };
      const readIds = message.body === null ? [] : [messageId];
      // Least-privilege reference lookup: include only the single live same-case reply_to parent if present.
      if (row.reply_to) {
        const parent = this.firstRow<{
          message_id: string;
          sender: string;
          body: string | null;
          reply_to: string | null;
          purge_at: number;
        }>(
          "SELECT message_id, sender, body, reply_to, purge_at FROM bridge_message WHERE code = ? AND message_id = ?",
          grant.code,
          row.reply_to,
        );
        if (parent && parent.body !== null && parent.purge_at > now) {
          out.reply_to_message = messageView({
            message_id: parent.message_id,
            sender: parent.sender,
            body: parent.body,
            reply_to: parent.reply_to,
          }, messageId);
          if (out.reply_to_message.body !== null) readIds.push(parent.message_id);
        }
      }
      if (this.markPeerMessagesRead(grant.code, "work", readIds, now)) {
        await this.scheduleNextAlarm();
      }
      return out;
    }
    const now = nowSeconds();
    const { invitation, role } = this.membership(sessionToken, now);
    const code = invitation.code as string;

    if (this.isUnclaimedExpired(invitation, now)) {
      this.scrubUnclaimedExpired(code, now);
      if (messageIdInput !== null) {
        const mid = boundedText(messageIdInput, 64);
        const exists = this.firstRow<{ ok: number }>(
          "SELECT 1 AS ok FROM bridge_message WHERE code = ? AND message_id = ?",
          code,
          mid,
        );
        if (!exists) throw new Error("Use a message ID from this case");
        return {
          code,
          title: "",
          role,
          joined: false,
          messages: [],
          requested_message_id: mid,
          requested_message_expired: true,
        };
      }
      return { code, title: "", role, joined: false, messages: [] };
    }

    this.touchCase(code, invitation.last_active as number, now);
    const messages = this.liveMessages(code, now);
    let requestedMessage: FlatJsonObject | undefined;
    let requestedMessageExpired = false;
    let requestedMessageId: string | undefined;

    if (messageIdInput !== null) {
      const mid = boundedText(messageIdInput, 64);
      requestedMessageId = mid;
      const target = this.firstRow<{
        message_id: string;
        sender: string;
        body: string | null;
        reply_to: string | null;
        purge_at: number;
      }>(
        "SELECT message_id, sender, body, reply_to, purge_at FROM bridge_message WHERE code = ? AND message_id = ?",
        code,
        mid,
      );
      if (!target) {
        throw new Error("Use a message ID from this case");
      }
      if (target.body === null || target.purge_at <= now) {
        if (target.body !== null) {
          this.sql.exec("UPDATE bridge_message SET body = NULL, purged_at = ? WHERE message_id = ?", now, mid);
        }
        requestedMessageExpired = true;
      } else {
        requestedMessage = messageView({
          message_id: target.message_id,
          sender: target.sender,
          body: target.body,
          reply_to: target.reply_to,
        });
        if (!messages.some((m) => m.message_id === mid)) {
          messages.unshift(requestedMessage);
        }
      }
    }

    const idsToMark =
      messageIdInput === null
        ? messages.filter((m) => m.body !== null).map((m) => m.message_id as string)
        : requestedMessage && requestedMessage.body !== null
          ? [requestedMessage.message_id as string]
          : [];
    const tightened = this.markPeerMessagesRead(code, role, idsToMark, now);
    if (tightened) {
      await this.scheduleNextAlarm();
    }

    const out: JsonObject = {
      code,
      title: this.liveTitle(invitation, now),
      initial_intent: invitation.initial_intent === "task" ? "task" : "setup",
      role,
      joined: invitation.recipient_token !== null,
      messages,
    };
    if (messages.some(m => m.next_page_id) || requestedMessage?.next_page_id) out.page_read_hint = PAGE_READ_HINT;
    if (requestedMessage) {
      out.requested_message = requestedMessage;
      if (role === "work" && requestedMessage.sender === "cowork") {
        out.html_delivery = HTML_WORK_DELIVERY;
        out.document_delivery = DOCUMENT_GUIDE;
        out.response_guidance = RESULT_PRESENTATION;
      }
    } else if (requestedMessageExpired && requestedMessageId) {
      out.requested_message_id = requestedMessageId;
      out.requested_message_expired = true;
    }
    return out;
  }

  async sendBridgeMessage(
    sessionToken: string,
    messageInput: string,
    operationKeyInput: string,
    replyToInput: string | null,
  ): Promise<JsonObject> {
    const body = messageText(messageInput);
    const operationKey = boundedText(operationKeyInput, 100);
    const replyTo = replyToInput === null ? null : boundedText(replyToInput, 64);
    const bodyDigests = await this.computeTextDigests("body:v1", body);

    const now = nowSeconds();
    const { invitation, role } = this.membership(sessionToken, now);
    if (!invitation.recipient_token) {
      throw new Error("The other chat must join before sending more messages");
    }
    const code = invitation.code as string;
    if (replyTo !== null) {
      const exists = this.firstRow<{ ok: number }>(
        "SELECT 1 AS ok FROM bridge_message WHERE code = ? AND message_id = ?",
        code,
        replyTo,
      );
      if (!exists) throw new Error("Reply to a message in this handoff");
    }
    const msg = this.storeMessageSync(code, role, body, bodyDigests, operationKey, replyTo, now);
    this.touchCase(code, invitation.last_active as number, now);
    await this.scheduleNextAlarm();
    const out: JsonObject = { code, reply_to: replyTo, ...msg };
    if (role === "work") {
      out.peer_delivery = "next_cowork_turn";
      out.cowork_prompt = this.coworkTaskPrompt(code);
    }
    return out;
  }

  private computeWorkStatus(sessionToken: string, now: number): Record<string, JsonPrimitive | string[]> {
    const { invitation, role } = this.membership(sessionToken, now);
    const code = invitation.code as string;
    if (!this.isUnclaimedExpired(invitation, now)) {
      this.touchCase(code, invitation.last_active as number, now);
    } else {
      this.scrubUnclaimedExpired(code, now);
    }

    const joined = invitation.recipient_token !== null;
    const workSub = this.subscriptionRecord(this.eventKey(code, WORK_EVENT));
    const subStatus = this.subscriptionStatus(workSub, now);
    const noticeSub = this.subscriptionRecord(this.eventKey(code, JOIN_EVENT));
    const noticeActive = Boolean(noticeSub && noticeSub.expires > now && noticeSub.secret_b64 !== null);

    let result: Record<string, JsonPrimitive | string[]>;
    if (!joined) {
      result = this.joinStatus(invitation, now);
    } else if (subStatus.work_subscription_active) {
      result = { status: "ready", code, joined: true };
    } else if (subStatus.work_subscription_state === "expired") {
      result = { status: "awaiting_subscription_renewal", code, joined: true };
    } else {
      result = this.awaitingSubscription(code, invitation.sender as string, subStatus);
    }

    if (role === "cowork" && joined) {
      result.document_workflow = COWORK_DOCUMENT_WORKFLOW;
      result.file_transfer_enabled = Boolean(this.env.FILES);
      result.attachment_handoff = DOCUMENT_GUIDE + "\n\n" + COWORK_ATTACHMENT_GUIDE;
      result.result_lookup = RESULT_LOOKUP;
    }

    // Always expose current Work subscription status (including pre-join subscriptions on Work-origin cases).
    Object.assign(result, subStatus);
    if (role === "work" && invitation.sender === "work") {
      result.work_connection_notice_active = noticeActive;
      if (noticeActive && noticeSub) {
        result.work_connection_notice_refresh_before = isoTime(noticeSub.expires);
      }
    }
    if (joined && subStatus.work_subscription_active && role === "cowork") {
      result.peer_confirmation = "Work가 구독하고 있습니다.";
    } else if (joined && role === "work") {
      result.peer_confirmation = "Cowork가 연결됐습니다.";
    }
    if (joined) {
      Object.assign(result, this.peerInboxSummary(invitation, role, now));
    }
    return result;
  }

  async getBridgeWorkStatus(sessionToken: string): Promise<Record<string, JsonPrimitive | string[]>> {
    return this.computeWorkStatus(sessionToken, nowSeconds());
  }

  async prepareWorkRequest(
    sessionToken: string,
    messageInput: string,
    operationKeyInput: string,
    replyToInput: string | null,
  ): Promise<DispatchPlan> {
    const body = messageText(messageInput);
    const operationKey = boundedText(operationKeyInput, 100);
    const replyTo = replyToInput === null ? null : boundedText(replyToInput, 64);
    const bodyDigests = await this.computeTextDigests("body:v1", body);

    const now = nowSeconds();
    const { invitation, role } = this.membership(sessionToken, now);
    if (role !== "cowork") {
      throw new Error("Use this case's Cowork session token");
    }
    const code = invitation.code as string;
    if (!invitation.recipient_token) {
      if (this.isUnclaimedExpired(invitation, now)) {
        this.scrubUnclaimedExpired(code, now);
      } else {
        this.touchCase(code, invitation.last_active as number, now);
      }
      return { action: "return", response: this.joinStatus(invitation, now) };
    }
    this.touchCase(code, invitation.last_active as number, now);
    this.expireCaseRequests(code, now);

    const workEventKey = this.eventKey(code, WORK_EVENT);
    const sub = this.subscriptionRecord(workEventKey);
    const subStatus = this.subscriptionStatus(sub, now);

    const existingMsg = this.firstRow<{ message_id: string }>(
      "SELECT message_id FROM bridge_message WHERE code = ? AND sender = 'cowork' AND operation_key = ?",
      code,
      operationKey,
    );
    if (!existingMsg && !sub) {
      return {
        action: "return",
        response: this.awaitingSubscription(code, invitation.sender as string, subStatus),
      };
    }

    if (replyTo !== null) {
      const exists = this.firstRow<{ ok: number }>(
        "SELECT 1 AS ok FROM bridge_message WHERE code = ? AND message_id = ?",
        code,
        replyTo,
      );
      if (!exists) throw new Error("Reply to a message in this handoff");
    }

    const stored = this.storeMessageSync(code, "cowork", body, bodyDigests, operationKey, replyTo, now);
    const messageId = stored.message_id;

    let req = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
      code,
      messageId,
    );
    if (!req) {
      const state = subStatus.work_subscription_active ? "pending" : "waiting_subscription";
      const queuedSubId = sub ? sub.id : null;
      this.sql.exec(
        `INSERT INTO bridge_work_request (message_id, code, created_at, delivery_status, queued_subscription_id)
         VALUES (?, ?, ?, ?, ?)`,
        messageId,
        code,
        isoTime(now),
        state,
        queuedSubId,
      );
      req = this.firstRow<Record<string, SqlStorageValue>>(
        "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
        code,
        messageId,
      )!;
    }

    const plan = this.buildDispatchPlan(req, sub, workEventKey, now);
    await this.scheduleNextAlarm();
    return plan;
  }

  async prepareResumeWork(sessionToken: string, messageIdInput: string): Promise<DispatchPlan> {
    const messageId = boundedText(messageIdInput, 64);
    const now = nowSeconds();
    const { code, lastActive } = this.pairedCode(sessionToken, "cowork", now);
    this.touchCase(code, lastActive, now);
    this.expireCaseRequests(code, now);
    const req = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
      code,
      messageId,
    );
    if (!req) throw new Error("Use a Work request ID from this case");
    const workEventKey = this.eventKey(code, WORK_EVENT);
    const sub = this.subscriptionRecord(workEventKey);
    return this.buildDispatchPlan(req, sub, workEventKey, now);
  }

  private buildDispatchPlan(
    req: Record<string, SqlStorageValue>,
    sub: SubscriptionRow | null,
    workEventKey: string,
    now: number,
  ): DispatchPlan {
    const code = req.code as string;
    const messageId = req.message_id as string;
    const base = { code, message_id: messageId };
    if (req.reply_message_id) {
      return { action: "return", response: { ...base, status: "already_completed" } };
    }
    const state = req.delivery_status as string;
    if (state === "delivered") {
      return { action: "return", response: { ...base, status: "already_delivered" } };
    }
    if (state === "rejected") {
      return {
        action: "return",
        response: { ...base, status: "delivery_rejected", http_status: (req.http_status as number | null) ?? null },
      };
    }
    if (state === "subscription_revoked" || state === "subscription_changed" || state === "expired") {
      return { action: "return", response: { ...base, status: state } };
    }
    const queuedId = req.queued_subscription_id as string | null;
    if (!queuedId || !sub || sub.id !== queuedId) {
      if (!queuedId) {
        this.sql.exec(
          `UPDATE bridge_work_request
           SET delivery_status = 'subscription_changed', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
           WHERE message_id = ? AND delivery_status IN ('pending', 'waiting_subscription')`,
          messageId,
        );
      }
      return { action: "return", response: { ...base, status: "subscription_changed" } };
    }

    const msgRow = this.firstRow<{ body: string | null; purge_at: number }>(
      "SELECT body, purge_at FROM bridge_message WHERE message_id = ?",
      messageId,
    );
    if (!msgRow || msgRow.body === null || msgRow.purge_at <= now) {
      this.sql.exec(
        "UPDATE bridge_message SET body = NULL, purged_at = ? WHERE message_id = ? AND body IS NOT NULL",
        now,
        messageId,
      );
      this.sql.exec(
        `UPDATE bridge_work_request
         SET delivery_status = 'expired', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
         WHERE message_id = ? AND delivery_status IN ('pending', 'waiting_subscription', 'delivered')`,
        messageId,
      );
      return { action: "return", response: { ...base, status: "expired" } };
    }

    const subStatus = this.subscriptionStatus(sub, now);
    if (!subStatus.work_subscription_active || sub.secret_b64 === null) {
      return {
        action: "return",
        response: {
          ...base,
          ...subStatus,
          status: sub ? "awaiting_subscription_renewal" : "no_active_work_subscription",
        },
      };
    }

    const leaseUntil = req.lease_until as number | null;
    if (leaseUntil !== null && leaseUntil > now) {
      return {
        action: "return",
        response: { ...base, status: "delivery_retryable", reason: "delivery_in_flight" },
      };
    }

    const attemptId = `att_${randomHex(8)}`;
    const bindingRev = this.getRevisions(workEventKey).bindingRevision;
    this.sql.exec(
      `UPDATE bridge_work_request
       SET attempt_id = ?, lease_until = ?, attempt_sub_revision = ?
       WHERE message_id = ? AND delivery_status IN ('pending', 'waiting_subscription') AND queued_subscription_id = ?`,
      attemptId,
      now + DELIVERY_LEASE_SECONDS,
      bindingRev,
      messageId,
      sub.id,
    );

    return {
      action: "deliver",
      delivery: {
        code,
        message_id: messageId,
        attempt_id: attemptId,
        attempt_binding_rev: bindingRev,
        event_name: WORK_EVENT,
        include_request_token: Boolean(sub.include_request_token),
        created_at: req.created_at as string,
        subscription_id: sub.id,
        url: sub.url,
        secret_b64: sub.secret_b64,
        data: { code, message_id: messageId },
      },
    };
  }

  private currentFencedResponse(
    code: string,
    messageId: string,
    current: Record<string, SqlStorageValue> | null,
    httpStatus: number | null,
  ): JsonObject {
    const base = { code, message_id: messageId };
    if (!current) return { ...base, status: "expired" };
    if (current.reply_message_id) return { ...base, status: "already_completed" };
    const st = current.delivery_status as string;
    if (st === "delivered") return { ...base, status: "already_delivered" };
    if (st === "rejected") {
      return { ...base, status: "delivery_rejected", http_status: (current.http_status as number | null) ?? null };
    }
    if (st === "subscription_revoked" || st === "subscription_changed" || st === "expired") {
      return { ...base, status: st };
    }
    return { ...base, status: "delivery_retryable", http_status: httpStatus };
  }

  private verifyWorkAttemptFence(
    job: DeliveryJob,
    now: number,
    timeoutMs: number,
  ): { ok: true } | { ok: false; response: JsonObject } {
    const inv = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_invitation WHERE code = ?",
      job.code,
    );
    if (!inv || this.isCaseIdleExpired(inv, now)) {
      if (inv) this.deleteCase(job.code);
      return { ok: false, response: { code: job.code, message_id: job.message_id, status: "expired" } };
    }

    this.expireCaseRequests(job.code, now);
    const current = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
      job.code,
      job.message_id,
    );
    if (
      !current ||
      current.reply_message_id !== null ||
      (current.delivery_status !== "pending" && current.delivery_status !== "waiting_subscription") ||
      current.queued_subscription_id !== job.subscription_id ||
      current.attempt_id !== job.attempt_id ||
      current.attempt_sub_revision !== job.attempt_binding_rev
    ) {
      return { ok: false, response: this.currentFencedResponse(job.code, job.message_id, current, null) };
    }

    const leaseUntil = current.lease_until as number | null;
    if (leaseUntil === null || leaseUntil <= now) {
      this.sql.exec(
        `UPDATE bridge_work_request
         SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
         WHERE message_id = ? AND attempt_id = ?`,
        job.message_id,
        job.attempt_id,
      );
      const refreshed = this.firstRow<Record<string, SqlStorageValue>>(
        "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
        job.code,
        job.message_id,
      );
      return { ok: false, response: this.currentFencedResponse(job.code, job.message_id, refreshed, null) };
    }

    const workEventKey = this.eventKey(job.code, WORK_EVENT);
    const sub = this.subscriptionRecord(workEventKey);
    const { bindingRevision } = this.getRevisions(workEventKey);
    if (
      !sub ||
      sub.id !== job.subscription_id ||
      !this.urlsEquivalent(sub.url, job.url) ||
      sub.secret_b64 !== job.secret_b64 ||
      sub.expires <= now ||
      bindingRevision !== job.attempt_binding_rev
    ) {
      this.sql.exec(
        `UPDATE bridge_work_request
         SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
         WHERE message_id = ? AND attempt_id = ?`,
        job.message_id,
        job.attempt_id,
      );
      const refreshed = this.firstRow<Record<string, SqlStorageValue>>(
        "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
        job.code,
        job.message_id,
      );
      return { ok: false, response: this.currentFencedResponse(job.code, job.message_id, refreshed, null) };
    }

    // Hold the active lease across the bounded outbound call AND record that dispatch started
    // for this callback binding so an ambiguous webhook timeout never strands a valid Work execution.
    const requiredLease = Math.max(leaseUntil, now + Math.max(50, timeoutMs) / 1000 + 2);
    this.sql.exec(
      `UPDATE bridge_work_request
       SET lease_until = ?, dispatched_binding_rev = ?
       WHERE message_id = ? AND attempt_id = ?`,
      requiredLease,
      job.attempt_binding_rev,
      job.message_id,
      job.attempt_id,
    );

    return { ok: true };
  }

  async executeWorkDelivery(job: DeliveryJob, timeoutMs = 8000): Promise<JsonObject> {
    const work = (async (): Promise<JsonObject> => {
      const eventPayload = {
        eventId: job.message_id,
        name: job.event_name,
        timestamp: job.created_at,
        data: job.include_request_token
          ? { ...job.data, request_token: await this.makeEventRequestToken(job) }
          : job.data,
        cursor: null,
      };
      let prepared;
      try {
        prepared = await prepareSignedWebhook(
          job.url,
          base64ToBytes(job.secret_b64),
          job.subscription_id,
          job.message_id,
          eventPayload,
          { timeoutMs, allowlist: this.callbackAllowlist },
        );
      } catch {
        return await this.recordDeliveryOutcome(
          job.code,
          job.message_id,
          job.subscription_id,
          job.attempt_id,
          job.attempt_binding_rev,
          false,
          null,
        );
      }

      // SYNCHRONOUS DO pre-send fence: zero awaits between SQL check and fetch()!
      const fence = this.verifyWorkAttemptFence(job, nowSeconds(), timeoutMs);
      if (!fence.ok) {
        return fence.response;
      }
      const fetchPromise = fetch(prepared.url, prepared.init);

      let delivered = false;
      let httpStatus: number | null = null;
      try {
        const res = await finalizeWebhookResponse(await fetchPromise, false);
        httpStatus = res.status;
        delivered = res.status >= 200 && res.status < 300;
      } catch {
        delivered = false;
        httpStatus = null;
      }

      return await this.recordDeliveryOutcome(
        job.code,
        job.message_id,
        job.subscription_id,
        job.attempt_id,
        job.attempt_binding_rev,
        delivered,
        httpStatus,
      );
    })();

    this.ctx.waitUntil(work.catch(() => {}));
    return await work;
  }

  async recordDeliveryOutcome(
    code: string,
    messageId: string,
    subscriptionId: string,
    attemptId: string,
    attemptBindingRev: number,
    delivered: boolean,
    httpStatus: number | null,
  ): Promise<JsonObject> {
    const base = { code, message_id: messageId };
    const terminalFailure =
      httpStatus !== null && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429;

    const current = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
      code,
      messageId,
    );
    if (!current) {
      return { ...base, status: "expired" };
    }

    const workEventKey = this.eventKey(code, WORK_EVENT);
    const currentBindingRev = this.getRevisions(workEventKey).bindingRevision;

    // Fence stale outcomes when attempt_id OR callback binding changed (revocation, replacement, secret change).
    if (
      current.attempt_id !== attemptId ||
      current.attempt_sub_revision !== attemptBindingRev ||
      currentBindingRev !== attemptBindingRev
    ) {
      if (current.attempt_id === attemptId) {
        this.sql.exec(
          `UPDATE bridge_work_request
           SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
           WHERE message_id = ? AND attempt_id = ?`,
          messageId,
          attemptId,
        );
      }
      return this.currentFencedResponse(code, messageId, current, httpStatus);
    }

    if (delivered || terminalFailure) {
      const storedStatus = delivered ? "delivered" : "rejected";
      const cursor = this.sql.exec(
        `UPDATE bridge_work_request
         SET delivery_status = ?, http_status = ?, attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL,
             dispatched_binding_rev = CASE WHEN ? = 'rejected' THEN NULL ELSE dispatched_binding_rev END
         WHERE message_id = ?
           AND attempt_id = ?
           AND attempt_sub_revision = ?
           AND delivery_status IN ('pending', 'waiting_subscription')
           AND queued_subscription_id = ?`,
        storedStatus,
        httpStatus,
        storedStatus,
        messageId,
        attemptId,
        attemptBindingRev,
        subscriptionId,
      );
      if (cursor.rowsWritten === 0) {
        const refreshed = this.firstRow<Record<string, SqlStorageValue>>(
          "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
          code,
          messageId,
        );
        return this.currentFencedResponse(code, messageId, refreshed, httpStatus);
      }
      if (storedStatus === "rejected") {
        this.sql.exec(
          "UPDATE bridge_message SET body = NULL, purged_at = ? WHERE message_id = ? AND body IS NOT NULL",
          nowSeconds(),
          messageId,
        );
        return { ...base, status: "delivery_rejected", http_status: httpStatus };
      }
      return { ...base, status: "delivered", http_status: httpStatus };
    }

    // Retryable failure: release only our own attempt lease.
    this.sql.exec(
      `UPDATE bridge_work_request
       SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
       WHERE message_id = ? AND attempt_id = ?`,
      messageId,
      attemptId,
    );
    return { ...base, status: "delivery_retryable", http_status: httpStatus };
  }

  async completeBridgeWork(
    sessionToken: string,
    messageIdInput: string,
    replyInput: string,
  ): Promise<JsonObject> {
    const messageId = boundedText(messageIdInput, 64);
    const body = messageText(replyInput, true);
    const bodyDigests = await this.computeTextDigests("body:v1", body);

    const grant = sessionToken.startsWith(EVENT_TOKEN_PREFIX)
      ? await this.verifyEventRequestToken(sessionToken, messageId)
      : null;
    const now = nowSeconds();
    const { code, lastActive } = grant
      ? { code: grant.code, lastActive: this.activeEventRequest(grant, messageId, now).last_active }
      : this.pairedCode(sessionToken, "work", now);
    this.touchCase(code, lastActive, now);

    const initialReq = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
      code,
      messageId,
    );
    if (!initialReq) throw new Error("Use a Work request ID from this case");
    // Preserve idempotent retries returning the original reply ID even after body purge.
    if (initialReq.reply_message_id) {
      return { status: "already_completed", reply_id: initialReq.reply_message_id as string };
    }

    // Apply the exact same unified deadline rule used by dispatch and result lookup.
    this.expireCaseRequests(code, now);
    const req = this.firstRow<Record<string, SqlStorageValue>>(
      "SELECT * FROM bridge_work_request WHERE code = ? AND message_id = ?",
      code,
      messageId,
    );
    if (!req) throw new Error("Use a Work request ID from this case");
    const st = req.delivery_status as string;
    if (st === "rejected" || st === "subscription_revoked" || st === "subscription_changed" || st === "expired") {
      throw new Error(`Cannot complete request in terminal state '${st}'`);
    }

    const reply = this.storeMessageSync(code, "work", body, bodyDigests, `work-auto:${messageId}`, messageId, now);
    this.sql.exec(
      `UPDATE bridge_work_request
       SET reply_message_id = ?, delivery_status = 'delivered', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
       WHERE message_id = ? AND reply_message_id IS NULL`,
      reply.message_id,
      messageId,
    );

    // Low-retention mailbox: purge request body immediately once Work saves its reply, and mark read.
    this.sql.exec(
      "UPDATE bridge_message SET body = NULL, purged_at = ?, peer_read_at = COALESCE(peer_read_at, ?) WHERE message_id = ?",
      now,
      now,
      messageId,
    );

    await this.scheduleNextAlarm();
    return { status: "completed", reply_id: reply.message_id, response_guidance: RESULT_PRESENTATION };
  }

  async getBridgeWorkResult(sessionToken: string, messageIdInput: string | null, listRecent = false, statusOnly = false): Promise<JsonObject> {
    const now = nowSeconds();
    const { invitation, role } = this.membership(sessionToken, now);
    if (role !== "cowork") {
      throw new Error("Use this case's Cowork session token");
    }
    const code = invitation.code as string;
    if (!this.isUnclaimedExpired(invitation, now)) {
      this.touchCase(code, invitation.last_active as number, now);
    }

    this.expireCaseRequests(code, now);
    const inboxSummary = invitation.recipient_token !== null ? this.peerInboxSummary(invitation, role, now) : {};

    // Select a small live prefix for a fixed-category hint. Do not retain or echo the source text.
    const selectRequest = `SELECT request.*, message.peer_read_at AS read_at, message.purge_at AS request_purge_at,
             answer.peer_read_at AS answer_read_at, answer.purge_at AS answer_expires,
             (answer.body IS NOT NULL AND answer.purge_at > ?) AS reply_available,
             CASE WHEN message.purge_at > ? THEN substr(message.body, 1, 240) END AS topic_sample,
             (request.reply_message_id IS NULL AND
              request.delivery_status NOT IN ('rejected', 'subscription_revoked', 'subscription_changed', 'expired')) AS is_open
           FROM bridge_work_request AS request
           JOIN bridge_message AS message ON message.code = request.code AND message.message_id = request.message_id
           LEFT JOIN bridge_message AS answer ON answer.code = request.code AND answer.message_id = request.reply_message_id
           WHERE request.code = ?`;
    let req: Record<string, SqlStorageValue> | null;
    if (messageIdInput === null) {
      const order = listRecent ? "message.rowid DESC" : "(is_open OR (reply_available AND answer_read_at IS NULL)) DESC, reply_available DESC, message.rowid DESC";
      const requests = this.sql.exec<Record<string, SqlStorageValue>>(
        `${selectRequest} ORDER BY ${order} LIMIT 11`, now, now, code,
      ).toArray();
      if (requests.length === 0) return { code, status: "no_requests", ...inboxSummary };
      const candidates = requests.filter((row) => row.is_open === 1 || (row.reply_available === 1 && row.answer_read_at === null));
      if (listRecent || candidates.length > 1) {
        const choices = listRecent ? requests : candidates;
        return {
          code, status: "select_request", has_more: choices.length > 10,
          request_choices: choices.slice(0, 10).map((row) => this.resultDetails(code, row, now)),
          open_requests: choices.slice(0, 10).filter((row) => row.is_open === 1).map((row) => this.resultDetails(code, row, now)),
          ...inboxSummary,
        };
      }
      req = requests[0];
    } else {
      if (listRecent) throw new Error("Choose an exact request or list recent requests");
      req = this.firstRow<Record<string, SqlStorageValue>>(
        `${selectRequest} AND request.message_id = ?`, now, now, code, boundedText(messageIdInput, 64),
      );
      if (!req) throw new Error("Use a Work request ID from this case");
    }

    const details = this.resultDetails(code, req, now);
    const result: JsonObject = { ...details, ...inboxSummary };
    if (req.reply_message_id) {
      if (req.reply_available !== 1) return { ...result, status: "expired", expired_item: "reply" };
      if (statusOnly) return { ...result, status: "reply_available" };
      const replyId = req.reply_message_id as string;
      const replyRow = this.firstRow<{
        message_id: string;
        sender: string;
        body: string | null;
        reply_to: string | null;
        purge_at: number;
        created_at: number;
        peer_read_at: number | null;
      }>(
        `SELECT a.message_id, a.sender, a.body, a.reply_to, a.purge_at, a.created_at,
                a.peer_read_at
         FROM bridge_message a
         WHERE a.code = ? AND a.message_id = ?`,
        code, replyId,
      );
      if (!replyRow || replyRow.body === null || replyRow.purge_at <= now) {
        if (replyRow && replyRow.body !== null) {
          this.sql.exec("UPDATE bridge_message SET body = NULL, purged_at = ? WHERE message_id = ?", now, replyId);
        }
        return { ...result, status: "expired", expired_item: "reply" };
      }
      const reply = messageView({ message_id: replyRow.message_id, sender: replyRow.sender, body: replyRow.body, reply_to: replyRow.reply_to });
      if (reply.body !== null && this.markPeerMessagesRead(code, "cowork", [replyId], now)) {
        await this.scheduleNextAlarm();
      }
      const updatedInbox = invitation.recipient_token !== null ? this.peerInboxSummary(invitation, role, now) : {};
      const completed: JsonObject = {
        ...details,
        ...updatedInbox,
        status: "completed",
        reply,
      };
      if (reply.next_page_id) completed.page_read_hint = PAGE_READ_HINT;
      if (isStandaloneHtml(replyRow.body)) {
        completed.html_file = {
          filename: "work.html",
          utf8_bytes: new TextEncoder().encode(replyRow.body).byteLength,
          sha256: await sha256Hex(replyRow.body),
        };
      }
      const firstCoworkRead = replyRow.peer_read_at ?? (reply.body !== null ? now : null);
      completed.timing = {
        // A completion can synthesize the peer-read timestamp at the same instant.
        work_first_read_at: typeof req.read_at === "number" && req.read_at < replyRow.created_at ? isoTime(req.read_at) : null,
        reply_saved_at: isoTime(replyRow.created_at),
        cowork_first_read_at: firstCoworkRead === null ? null : isoTime(firstCoworkRead),
      };
      if (replyRow.peer_read_at === null && firstCoworkRead !== null) {
        const stored = this.firstRow<{ purge_at: number }>(
          "SELECT purge_at FROM bridge_message WHERE code = ? AND message_id = ?", code, replyId,
        );
        if (stored) completed.reply_expires_at = isoTime(stored.purge_at);
      }
      return completed;
    }

    const status = req.delivery_status as string;
    if (status === "expired") {
      return { ...result, status: "expired", expired_item: "request" };
    }
    if (status === "waiting_subscription") {
      const sub = this.subscriptionRecord(this.eventKey(code, WORK_EVENT));
      if (!sub || sub.id !== req.queued_subscription_id) {
        return { ...result, status: "subscription_changed" };
      }
      if (this.subscriptionStatus(sub, now).work_subscription_active) {
        return { ...result, status: "ready_to_resume" };
      }
    }

    const mapped: Record<string, string> = {
      delivered: "awaiting_reply",
      rejected: "delivery_rejected",
      pending: "awaiting_delivery",
      waiting_subscription: "awaiting_subscription_renewal",
      subscription_revoked: "subscription_revoked",
      subscription_changed: "subscription_changed",
      expired: "expired",
    };
    return { ...result, status: mapped[status] || status };
  }

  private resultDetails(
    code: string,
    req: Record<string, SqlStorageValue>,
    now: number,
  ): FlatJsonObject {
    const createdMs = Date.parse(req.created_at as string);
    const elapsed = Number.isFinite(createdMs) ? Math.max(0, now - createdMs / 1000) : 0;
    return {
      code,
      message_id: req.message_id as string,
      created_at: req.created_at as string,
      delivery_status: req.delivery_status as string,
      http_status: (req.http_status as number | null) ?? null,
      elapsed_seconds: elapsed,
      task_kind: taskKind(String(req.topic_sample ?? "")),
      has_reply: req.reply_message_id !== null,
      reply_available: req.reply_available === 1,
      ...(req.reply_available === 1 ? { reply_expires_at: isoTime(req.answer_expires as number) } : {}),
      ...(req.is_open === 1 ? {
        work_first_read_at: typeof req.read_at === "number" ? isoTime(req.read_at) : null,
        request_expires_at: isoTime(req.request_purge_at as number),
        unread_reply_retention_seconds: this.messageTtlSeconds,
      } : {}),
    };
  }

  private authorizeEventKey(
    name: string,
    args: JsonObject,
    now: number,
  ): { eventKey: string; code: string; workRequest: boolean } {
    if (name !== WORK_EVENT && name !== JOIN_EVENT) {
      throw new Error("Unknown event or unexpected filters");
    }
    const validKeys = Object.keys(args).every(key => key === "code" || key === "session_token" ||
      (name === WORK_EVENT && key === "include_request_token" && typeof args[key] === "boolean"));
    if (!validKeys || !("code" in args) || !("session_token" in args)) {
      throw new Error("Invalid event arguments for this subscription");
    }
    const code = boundedText(args.code, 8).toUpperCase();
    const token = boundedText(args.session_token, 200);
    const { invitation, role } = this.membership(token, now);
    const invCode = invitation.code as string;
    const valid =
      invCode === code &&
      role === "work" &&
      (name === WORK_EVENT
        ? invitation.recipient_token !== null || invitation.sender === "work"
        : invitation.sender === "work");
    if (!valid) {
      throw new Error("Use the Work chat's token for this event and case");
    }
    if (this.isUnclaimedExpired(invitation, now)) {
      this.scrubUnclaimedExpired(invCode, now);
      throw new Error("This invitation has expired");
    }
    return { eventKey: `${name}:${invCode}`, code: invCode, workRequest: name === WORK_EVENT };
  }

  async prepareSubscribe(
    name: string,
    args: JsonObject,
    canonicalUrl: string,
    secretB64: string,
    ttlMs: number | null,
  ): Promise<SubscribePrep> {
    if (ttlMs !== null && (!Number.isInteger(ttlMs) || ttlMs <= 0)) {
      throw new Error("ttlMs must be a positive integer or null");
    }
    const ttlSeconds =
      ttlMs === null ? SUBSCRIPTION_TTL : Math.min(ttlMs, SUBSCRIPTION_TTL * 1000) / 1000;

    // Validate authorization first, compute deterministic subscriptionId from stable stateKey, then re-read synchronously.
    const checkNow = nowSeconds();
    const { eventKey, workRequest } = this.authorizeEventKey(name, args, checkNow);
    const subHash = await sha256Hex(`${this.stateKey}\n${eventKey}\n${canonicalUrl}`);
    const derivedSubId = `sub_${subHash.slice(0, 24)}`;

    const now = nowSeconds();
    this.authorizeEventKey(name, args, now);
    const expectedRevision = this.getRevisions(eventKey).revision;
    const existing = this.subscriptionRecord(eventKey);
    const sameUrl = Boolean(existing && this.urlsEquivalent(existing.url, canonicalUrl));
    // Preserve existing subscription ID for same canonical URL across upgrades or token rotation.
    const subscriptionId = sameUrl && existing ? existing.id : derivedSubId;

    if (existing && existing.expires > now && existing.secret_b64 !== null && existing.id !== subscriptionId) {
      throw new Error("This case already has an active Work subscription for this event");
    }

    if (
      existing &&
      existing.id === subscriptionId &&
      sameUrl &&
      existing.secret_b64 !== null &&
      existing.secret_b64 === secretB64 &&
      now - existing.verified_at < 300
    ) {
      return {
        action: "commit_direct",
        eventKey,
        subscriptionId,
        ttlSeconds,
        expectedRevision,
        verifiedAt: existing.verified_at,
        workRequest,
      };
    }

    return {
      action: "verify",
      eventKey,
      subscriptionId,
      ttlSeconds,
      expectedRevision,
      challenge: randomTokenUrlSafe(24),
      workRequest,
    };
  }

  async commitSubscribe(
    name: string,
    args: JsonObject,
    eventKey: string,
    subscriptionId: string,
    canonicalUrl: string,
    secretB64: string,
    ttlSeconds: number,
    expectedRevision: number,
    verifiedAt: number | null,
    workRequest: boolean,
  ): Promise<JsonObject> {
    const commitNow = nowSeconds();
    // Re-authorize case & membership at commit time (enforces idle deadline & invitation expiry).
    const auth = this.authorizeEventKey(name, args, commitNow);
    if (auth.eventKey !== eventKey) {
      throw new Error("Subscription scope mismatch");
    }
    const currentRevision = this.getRevisions(eventKey).revision;
    if (currentRevision !== expectedRevision) {
      throw new Error("Subscription state changed during callback verification; retry subscribe");
    }
    const current = this.subscriptionRecord(eventKey);
    if (current && current.expires > commitNow && current.secret_b64 !== null && current.id !== subscriptionId) {
      throw new Error("This case already has an active Work subscription for this event");
    }

    const sameDestination = Boolean(
      current && current.id === subscriptionId && this.urlsEquivalent(current.url, canonicalUrl),
    );
    const sameCallbackBinding = Boolean(
      sameDestination && current && current.secret_b64 !== null && current.secret_b64 === secretB64,
    );
    const hasTokenFlag = "include_request_token" in args && typeof args.include_request_token === "boolean";
    // Preserve saved include_request_token opt-in when omitted on the same verified destination
    // (including across secret rotations); require explicit opt-in for new destinations.
    const includeRequestToken = !workRequest
      ? 0
      : hasTokenFlag
        ? args.include_request_token === true
          ? 1
          : 0
        : sameDestination && current
          ? current.include_request_token
          : 0;
    const bindingUnchanged = Boolean(
      sameCallbackBinding && current && current.include_request_token === includeRequestToken,
    );

    const expires = commitNow + ttlSeconds;
    const finalVerifiedAt = verifiedAt ?? commitNow;
    const secretPurgeAt = expires + SUBSCRIPTION_SECRET_GRACE;
    this.bumpRevision(eventKey, !bindingUnchanged);
    this.sql.exec(
      `INSERT OR REPLACE INTO event_subscription (name, id, url, secret_b64, expires, verified_at, secret_purge_at, include_request_token)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      eventKey,
      subscriptionId,
      canonicalUrl,
      secretB64,
      expires,
      finalVerifiedAt,
      secretPurgeAt,
      includeRequestToken,
    );

    if (!bindingUnchanged) {
      if (workRequest) {
        if (current && current.id !== subscriptionId) {
          this.sql.exec(
            `UPDATE bridge_work_request
             SET delivery_status = 'subscription_changed', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
             WHERE queued_subscription_id = ? AND delivery_status IN ('waiting_subscription', 'pending')`,
            current.id,
          );
        } else {
          // Same destination with new/restored secret or changed request-token opt-in: fence old attempts.
          this.sql.exec(
            `UPDATE bridge_work_request
             SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
             WHERE code = ? AND delivery_status IN ('waiting_subscription', 'pending')`,
            auth.code,
          );
        }
      } else {
        this.sql.exec(
          `UPDATE bridge_connection
           SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
           WHERE code = ? AND role = 'cowork' AND delivered = 0`,
          auth.code,
        );
      }
    }

    await this.scheduleNextAlarm();
    return { id: subscriptionId, refreshBefore: isoTime(expires), cursor: null, truncated: false };
  }

  async unsubscribe(name: string, args: JsonObject, canonicalUrl: string): Promise<JsonObject> {
    const now = nowSeconds();
    const { eventKey, code, workRequest } = this.authorizeEventKey(name, args, now);
    const sub = this.subscriptionRecord(eventKey);
    const matchesTarget = !sub || this.urlsEquivalent(sub.url, canonicalUrl);
    // Always advance revision to fence in-flight verifications; advance binding_revision when target matches.
    this.bumpRevision(eventKey, matchesTarget);
    if (matchesTarget) {
      if (workRequest) {
        if (sub) {
          this.sql.exec(
            `UPDATE bridge_work_request
             SET delivery_status = 'subscription_revoked', attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL, dispatched_binding_rev = NULL
             WHERE queued_subscription_id = ? AND delivery_status IN ('waiting_subscription', 'pending')`,
            sub.id,
          );
        }
      } else {
        this.sql.exec(
          `UPDATE bridge_connection
           SET attempt_id = NULL, lease_until = NULL, attempt_sub_revision = NULL
           WHERE code = ? AND role = 'cowork' AND delivered = 0`,
          code,
        );
      }
      if (sub) {
        this.sql.exec("DELETE FROM event_subscription WHERE name = ? AND url = ?", eventKey, sub.url);
      }
    }
    return {};
  }
}
