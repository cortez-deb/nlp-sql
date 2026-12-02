import crypto from "node:crypto";
import { Pool } from "pg";

const globalForPool = globalThis as unknown as { cpPool?: Pool };

export const pool =
  globalForPool.cpPool ??
  new Pool({
    connectionString: process.env.CONTROL_DATABASE_URL,
    max: 10,
  });

if (process.env.NODE_ENV !== "production") globalForPool.cpPool = pool;

export function encryptionKey(): Buffer {
  const raw = process.env.CONTROL_ENCRYPTION_KEY;
  if (!raw) throw new Error("CONTROL_ENCRYPTION_KEY is required");
  return crypto.createHash("sha256").update(raw).digest();
}

export function encryptSecret(value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString("base64");
}

export function decryptSecret(value: string): string {
  const data = Buffer.from(value, "base64");
  const iv = data.subarray(0, 12);
  const tag = data.subarray(12, 28);
  const ciphertext = data.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export async function audit(params: {
  companyId?: string;
  actorUserId?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
}) {
  await pool.query(
    `INSERT INTO cp_audit_log
      (company_id, actor_user_id, action, target_type, target_id, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      params.companyId ?? null,
      params.actorUserId ?? null,
      params.action,
      params.targetType ?? null,
      params.targetId ?? null,
      JSON.stringify(params.metadata ?? {}),
    ],
  );
}
