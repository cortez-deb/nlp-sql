import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { audit, pool } from "@/lib/control-plane";
import { triggerDocumentQueue } from "@/lib/document-queue";

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

async function authorizedAdmin(user: { id: string; platform_role: string }, companyId: string) {
  if (user.platform_role === "platform_admin") {
    return (await pool.query(`SELECT id FROM cp_companies WHERE id=$1`, [companyId])).rowCount === 1;
  }
  return (await pool.query(
    `SELECT 1 FROM cp_memberships WHERE company_id=$1 AND user_id=$2 AND role='company_admin'`,
    [companyId, user.id],
  )).rowCount === 1;
}

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await authorizedAdmin(user, id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const result = await pool.query(
      `SELECT id, name, original_name, mime_type, byte_size, sha256, status, status_detail, created_at, indexed_at
       FROM cp_documents WHERE company_id=$1 AND status!='removed' ORDER BY created_at DESC`,
      [id],
    );
    return NextResponse.json({ documents: result.rows });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await authorizedAdmin(user, id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "File is required" }, { status: 400 });
    if (file.size > MAX_DOCUMENT_BYTES) return NextResponse.json({ error: "Document exceeds 10 MB" }, { status: 413 });
    if (!ALLOWED_TYPES.has(file.type) && !file.name.match(/\.(pdf|docx|txt|md|markdown|csv|json)$/i)) {
      return NextResponse.json({ error: "Unsupported document type" }, { status: 415 });
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const storageRoot = path.resolve(process.env.DOCUMENT_STORAGE_DIR ?? "./storage/documents");
    const companyDir = path.join(storageRoot, id);
    await fs.mkdir(companyDir, { recursive: true, mode: 0o750 });
    const storageKey = `${crypto.randomUUID()}-${path.basename(file.name).replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
    await fs.writeFile(path.join(companyDir, storageKey), bytes, { mode: 0o640 });

    const notifyRaw = form.get("notifyPhoneId");
    const notifyPhoneId = typeof notifyRaw === "string" && notifyRaw.trim() ? notifyRaw.trim() : null;

    const result = await pool.query(
      `INSERT INTO cp_documents
       (company_id, name, original_name, mime_type, byte_size, sha256, storage_key, status, uploaded_by, notify_phone_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9)
       RETURNING id, name, original_name, mime_type, byte_size, sha256, status, status_detail, created_at, indexed_at`,
      [id, file.name, file.name, file.type || "application/octet-stream", file.size, sha256, storageKey, user.id, notifyPhoneId],
    );
    const doc = result.rows[0];
    triggerDocumentQueue();

    await audit({ companyId: id, actorUserId: user.id, action: "document.upload", targetType: "document", targetId: doc.id,
      metadata: { mimeType: file.type, byteSize: file.size, queued: true } });
    return NextResponse.json({ document: doc }, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Document upload failed" }, { status: 500 });
  }
}
