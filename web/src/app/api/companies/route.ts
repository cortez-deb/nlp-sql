import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { audit, encryptSecret, pool } from "@/lib/control-plane";

const companySchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().regex(/^[a-z0-9-]{2,80}$/),
  dbHost: z.string().trim().min(1).optional().nullable(),
  dbPort: z.coerce.number().int().min(1).max(65535).default(3306),
  dbName: z.string().trim().min(1).optional().nullable(),
  dbUser: z.string().trim().min(1).optional().nullable(),
  dbPassword: z.string().min(1).optional(),
  dbSsl: z.boolean().default(false),
  llmModel: z.string().trim().min(1).default("gemini-3.5-flash-lite"),
  llmApiKey: z.string().min(1).optional(),
  memoryEnabled: z.boolean().default(false),
  catalogEnabled: z.boolean().default(true),
});

export async function GET() {
  try {
    const user = await requireUser();
    let result;
    if (user.platform_role === "platform_admin") {
      result = await pool.query(`SELECT id, name, slug, active, memory_enabled, catalog_enabled, created_at
                                 FROM cp_companies ORDER BY name`);
    } else {
      result = await pool.query(
        `SELECT c.id, c.name, c.slug, c.active, c.memory_enabled, c.catalog_enabled, c.created_at
         FROM cp_companies c
         JOIN cp_memberships m ON m.company_id = c.id
         WHERE m.user_id = $1 ORDER BY c.name`,
        [user.id],
      );
    }
    return NextResponse.json({ companies: result.rows });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Error" }, { status: 401 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    if (user.platform_role !== "platform_admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const parsed = companySchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid company configuration", issues: parsed.error.issues }, { status: 400 });
    }

    const d = parsed.data;
    const result = await pool.query(
      `INSERT INTO cp_companies
       (name, slug, db_host, db_port, db_name, db_user, db_password_ciphertext,
        db_ssl, llm_model, llm_api_key_ciphertext, memory_enabled, catalog_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id, name, slug, active, memory_enabled, catalog_enabled, created_at`,
      [d.name, d.slug, d.dbHost, d.dbPort, d.dbName, d.dbUser,
       d.dbPassword ? encryptSecret(d.dbPassword) : null, d.dbSsl, d.llmModel,
       d.llmApiKey ? encryptSecret(d.llmApiKey) : null, d.memoryEnabled, d.catalogEnabled],
    );
    const company = result.rows[0];
    await pool.query(
      `INSERT INTO cp_memberships (company_id, user_id, role) VALUES ($1,$2,'company_admin')
       ON CONFLICT (company_id, user_id) DO UPDATE SET role = 'company_admin'`,
      [company.id, user.id],
    );
    await audit({ companyId: company.id, actorUserId: user.id, action: "company.create", targetType: "company", targetId: company.id, metadata: { slug: company.slug } });
    return NextResponse.json({ company }, { status: 201 });
  } catch (error) {
    const status = error instanceof Error && error.message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ error: status === 500 ? "Failed to create company" : "Unauthorized" }, { status });
  }
}
