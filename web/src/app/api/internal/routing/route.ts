import { NextRequest, NextResponse } from "next/server";
import { pool, decryptSecret } from "@/lib/control-plane";

export async function POST(request: NextRequest) {
  const given = request.headers.get("x-control-api-key");
  if (!process.env.CONTROL_INTERNAL_API_KEY || given !== process.env.CONTROL_INTERNAL_API_KEY) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json();
  const phoneId = typeof body.phoneId === "string" ? body.phoneId.trim() : "";
  if (!phoneId) return NextResponse.json({ error: "phoneId is required" }, { status: 400 });

  const result = await pool.query(
    `SELECT c.id,c.slug,c.db_host,c.db_port,c.db_name,c.db_user,c.db_password_ciphertext,
            c.db_ssl,c.llm_provider,c.llm_model,c.llm_api_key_ciphertext,
            c.memory_enabled,c.catalog_enabled,n.owner_id
     FROM cp_allowed_numbers n
     JOIN cp_companies c ON c.id=n.company_id
     WHERE n.phone_id=$1 AND n.active=true AND c.active=true
     LIMIT 1`,
    [phoneId],
  );
  const company = result.rows[0];
  if (!company) return NextResponse.json({ ok: false, reason: "not_found" }, { status: 404 });

  return NextResponse.json({
    ok: true,
    companyId: company.id,
    slug: company.slug,
    ownerId: company.owner_id,
    db: {
      host: company.db_host,
      port: company.db_port,
      name: company.db_name,
      user: company.db_user,
      password: company.db_password_ciphertext ? decryptSecret(company.db_password_ciphertext) : null,
      ssl: company.db_ssl,
    },
    llm: {
      provider: company.llm_provider,
      model: company.llm_model,
      apiKey: company.llm_api_key_ciphertext ? decryptSecret(company.llm_api_key_ciphertext) : null,
    },
    memoryEnabled: company.memory_enabled,
    catalogEnabled: company.catalog_enabled,
  });
}
