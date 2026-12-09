import { readBoundedRequestBytes } from "./request-body";
import { bytesToHex, hmacSha256Hex, randomHex, timingSafeEqualStr } from "./webhook";

const MAX_BYTES = 4 * 1024 * 1024;
const TTL_SECONDS = 3600;
const OBJECT_PREFIX = "crossdesk-files/";
export const FILE_TOOL_NAME = "prepare_bridge_file";

export const FILE_TOOL = {
  name: FILE_TOOL_NAME,
  description: "Reserve a temporary private file on this deployment. Compute byte_length and SHA-256 from the actual file. PUT its raw bytes to upload_url using a file-capable runtime. Share only download_url after success. An event authorizes a revision for its exact message_id. Reuse operation_key for retries.",
  inputSchema: {
    type: "object",
    properties: {
      session_token: { type: "string" }, message_id: { type: "string" },
      operation_key: { type: "string" }, filename: { type: "string" },
      byte_length: { type: "integer", minimum: 1, maximum: MAX_BYTES },
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
    },
    required: ["session_token", "operation_key", "filename", "byte_length", "sha256"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

type FileRow = {
  id: string; filename: string; size: number; digest: string; expires: number;
  ready: number; scope: string; event_grant: string | null;
};

const responseHeaders = {
  "cache-control": "private, no-store",
  "content-security-policy": "default-src 'none'; sandbox",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function empty(status: number) {
  return new Response(null, { status, headers: responseHeaders });
}

// The inner capability is issued by the vault. A second tag lets the Worker
// reject forged URLs without waking the shared vault or exposing its private key.
const FILE_PATH = /^\/files\/(write|read)\/([a-f0-9]{32})\/([a-f0-9]{32})([a-f0-9]{32})$/;

async function edgeTag(connectorKey: string, path: string) {
  return (await hmacSha256Hex(connectorKey, "file-route-v1", path)).slice(0, 32);
}

export async function signFilePath(connectorKey: string, path: string) {
  return path + await edgeTag(connectorKey, path);
}

export async function validFileRoute(url: URL, connectorKey: string) {
  const match = FILE_PATH.exec(url.pathname);
  if (!match || url.search) return false;
  const path = url.pathname.slice(0, -32);
  return timingSafeEqualStr(match[4], await edgeTag(connectorKey, path));
}

export class FileTransfers {
  private readonly writing = new Set<string>();

  constructor(private sql: SqlStorage, private key: string) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bridge_file (
      id TEXT PRIMARY KEY, code TEXT NOT NULL, scope TEXT NOT NULL, operation_key TEXT NOT NULL,
      filename TEXT NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, expires REAL NOT NULL,
      ready INTEGER NOT NULL DEFAULT 0, event_grant TEXT, UNIQUE(code,scope,operation_key)
    ); CREATE INDEX IF NOT EXISTS idx_file_expiry ON bridge_file(expires);`);
  }

  nextExpiry() {
    return this.sql.exec<{ deadline: number | null }>("SELECT min(expires) AS deadline FROM bridge_file").one().deadline;
  }

  expireCase(code: string) {
    this.sql.exec("UPDATE bridge_file SET expires = 0 WHERE code = ?", code);
  }

  async cleanup(bucket: R2Bucket) {
    const expired = this.sql.exec<{ id: string }>("SELECT id FROM bridge_file WHERE expires <= ?", Date.now() / 1000)
      .toArray().filter(row => !this.writing.has(row.id));
    if (!expired.length) return;
    await bucket.delete(expired.map(row => OBJECT_PREFIX + row.id));
    for (const { id } of expired) this.sql.exec("DELETE FROM bridge_file WHERE id = ?", id);
  }

  async reserve(code: string, scope: string, operationKey: string, filename: string, size: unknown, hash: string, grant: string | null) {
    if (!filename.trim() || filename.length > 180 || /[\uD800-\uDFFF]/u.test(filename) || /[/\\\x00-\x1f\x7f]/u.test(filename) || filename === "." || filename === "..") {
      throw new Error("Provide a filename without a directory or control characters");
    }
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES) {
      throw new Error("Choose a file between 1 byte and 4 MiB");
    }
    if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error("Provide the SHA-256 of the exact file bytes");
    const digest = hash.toLowerCase();
    const now = Date.now() / 1000;
    const prior = this.sql.exec<FileRow>("SELECT * FROM bridge_file WHERE code=? AND scope=? AND operation_key=?", code, scope, operationKey).toArray()[0];
    let id: string, expires: number;
    if (prior) {
      if (prior.expires <= now || prior.filename !== filename || prior.digest !== digest || prior.size !== size || prior.event_grant !== grant) {
        throw new Error("File operation key expired or belongs to different input. Use a new key for a new transfer");
      }
      ({ id, expires } = prior);
    } else {
      const quota = this.sql.exec<{ total: number; in_case: number }>(
        "SELECT count(*) AS total, count(CASE WHEN code=? THEN 1 END) AS in_case FROM bridge_file", code,
      ).one();
      if (quota.total >= 128 || quota.in_case >= 8) throw new Error("Temporary file slots are full. Try again after expiry");
      id = randomHex(16);
      expires = now + TTL_SECONDS;
      this.sql.exec(`INSERT INTO bridge_file(id,code,scope,operation_key,filename,size,digest,expires,event_grant)
        VALUES(?,?,?,?,?,?,?,?,?)`, id, code, scope, operationKey, filename, size, digest, expires, grant);
    }
    const [write, read] = await Promise.all(["write", "read"].map(mode => this.signature(id, mode)));
    return { upload_url: "/files/write/" + id + "/" + write, download_url: "/files/read/" + id + "/" + read,
      filename, byte_length: size, sha256: digest, expires_at: new Date(expires * 1000).toISOString() };
  }

  private async signature(id: string, mode: string) {
    return (await hmacSha256Hex(this.key, "file-v1-" + mode, id)).slice(0, 32);
  }

  private liveFile(id: string) {
    return this.sql.exec<FileRow>("SELECT * FROM bridge_file WHERE id=? AND expires>?", id, Date.now() / 1000).toArray()[0];
  }

  async serve(request: Request, bucket: R2Bucket | undefined, eventCanWrite: (grant: string, scope: string) => boolean) {
    const url = new URL(request.url);
    const match = FILE_PATH.exec(url.pathname);
    if (!bucket || !match || url.search) return empty(404);
    const [, mode, id, mac] = match;
    if (!await timingSafeEqualStr(mac, await this.signature(id, mode))) return empty(404);
    if (request.headers.has("origin") && request.headers.get("origin") !== url.origin) return empty(403);
    const row = this.liveFile(id);
    if (!row) return empty(404);
    const objectKey = OBJECT_PREFIX + id;

    if (mode === "read") {
      if (!["GET", "HEAD"].includes(request.method)) return empty(405);
      if (!row.ready) return empty(404);
      const headers = { ...responseHeaders, "content-type": "application/octet-stream", "content-length": String(row.size),
        "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(row.filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16)),
        "x-crossdesk-sha256": row.digest };
      if (request.method === "HEAD") return new Response(null, { headers });
      const obj = await bucket.get(objectKey);
      return obj ? new Response(obj.body, { headers }) : empty(404);
    }

    if (request.method !== "PUT") return empty(405);
    const canWrite = () => this.liveFile(id) && (!row.event_grant || eventCanWrite(row.event_grant, row.scope));
    if (!canWrite()) return empty(404);
    if (this.writing.has(id) || this.writing.size >= 4) return empty(429);
    const length = request.headers.get("content-length");
    if (length !== null && Number(length) !== row.size) return empty(413);
    this.writing.add(id);
    try {
      const bytes = await readBoundedRequestBytes(request, row.size);
      if (!bytes || bytes.length !== row.size) return empty(413);
      const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
      if (digest !== row.digest) return empty(422);
      if (!canWrite()) return empty(404);
      if (!row.ready) {
        await bucket.put(objectKey, bytes, { sha256: row.digest });
        if (!canWrite()) return empty(404);
        this.sql.exec("UPDATE bridge_file SET ready=1 WHERE id=?", id);
      }
      return empty(204);
    } finally {
      this.writing.delete(id);
    }
  }
}
