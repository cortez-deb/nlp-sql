import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import mysql from "mysql2/promise";
import { requireUser } from "@/lib/auth";
import { audit, decryptSecret, encryptSecret, pool } from "@/lib/control-plane";

const updateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  active: z.boolean().optional(),
  dbHost: z.string().trim().min(1).optional().nullable(),
  dbPort: z.coerce.number().int().min(1).max(65535).optional(),
  dbName: z.string().trim().min(1).optional().nullable(),
  dbUser: z.string().trim().min(1).optional().nullable(),
  dbPassword: z.string().min(1).optional(),
  dbSsl: z.boolean().optional(),
  llmModel: z.string().trim().min(1).optional(),
  llmApiKey: z.string().min(1).optional(),
  memoryEnabled: z.boolean().optional(),
  catalogEnabled: z.boolean().optional(),
});

async function authorizedCompany(user: { id: string; platform_role: string }, companyId: string) {
  if (user.platform_role === "platform_admin") {
    const result = await pool.query(`SELECT * FROM cp_companies WHERE id = $1`, [companyId]);
    return result.rows[0] ?? null;
  }
  const result = await pool.query(
    `SELECT c.* FROM cp_companies c
     JOIN cp_memberships m ON m.company_id = c.id
     WHERE c.id = $1 AND m.user_id = $2`,
    [companyId, user.id],
  );
  return result.rows[0] ?? null;
}

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const company = await authorizedCompany(user, id);
    if (!company) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const { db_password_ciphertext, llm_api_key_ciphertext, ...safe } = company;
    return NextResponse.json({
      company: {
        ...safe,
        dbPasswordConfigured: Boolean(db_password_ciphertext),
        llmApiKeyConfigured: Boolean(llm_api_key_ciphertext),
      },
    });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const company = await authorizedCompany(user, id);
    if (!company) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const membership = user.platform_role === "platform_admin"
      ? { role: "company_admin" }
      : (await pool.query(`SELECT role FROM cp_memberships WHERE company_id=$1 AND user_id=$2`, [id, user.id])).rows[0];
    if (membership?.role !== "company_admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const parsed = updateSchema.safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: "Invalid configuration", issues: parsed.error.issues }, { status: 400 });
    const d = parsed.data;

    await pool.query(
      `UPDATE cp_companies SET
        name=COALESCE($2,name), active=COALESCE($3,active), db_host=$4, db_port=COALESCE($5,db_port),
        db_name=$6, db_user=$7,
        db_password_ciphertext=CASE WHEN $8::text IS NULL THEN db_password_ciphertext ELSE $8 END,
        db_ssl=COALESCE($9,db_ssl), llm_model=COALESCE($10,llm_model),
        llm_api_key_ciphertext=CASE WHEN $11::text IS NULL THEN llm_api_key_ciphertext ELSE $11 END,
        memory_enabled=COALESCE($12,memory_enabled), catalog_enabled=COALESCE($13,catalog_enabled),
        updated_at=now()
       WHERE id=$1`,
      [id, d.name ?? null, d.active ?? null, d.dbHost ?? null, d.dbPort ?? null, d.dbName ?? null,
       d.dbUser ?? null, d.dbPassword ? encryptSecret(d.dbPassword) : null, d.dbSsl ?? null,
       d.llmModel ?? null, d.llmApiKey ? encryptSecret(d.llmApiKey) : null,
       d.memoryEnabled ?? null, d.catalogEnabled ?? null],
    );

    await audit({ companyId: id, actorUserId: user.id, action: "company.update", targetType: "company", targetId: id,
      metadata: { updated: Object.keys(d).filter((key) => !key.toLowerCase().includes("password") && !key.toLowerCase().includes("apikey")) } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error && error.message === "UNAUTHORIZED" ? "Unauthorized" : "Update failed" },
      { status: error instanceof Error && error.message === "UNAUTHORIZED" ? 401 : 500 });
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const company = await authorizedCompany(user, id);
    if (!company) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const password = company.db_password_ciphertext ? decryptSecret(company.db_password_ciphertext) : undefined;
    if (!company.db_host || !company.db_name || !company.db_user) {
      return NextResponse.json({ ok: false, error: "Database configuration is incomplete" }, { status: 400 });
    }

    const connection = await mysql.createConnection({
      host: company.db_host,
      port: company.db_port,
      user: company.db_user,
      password,
      database: company.db_name,
      ssl: company.db_ssl ? {} : undefined,
      connectTimeout: 5000,
    });
    await connection.query("SELECT 1 AS ok");
    await connection.end();
    await audit({ companyId: id, actorUserId: user.id, action: "company.database.test", targetType: "company", targetId: id });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ ok: false, error: "Database connection failed" }, { status: 400 });
  }
}
