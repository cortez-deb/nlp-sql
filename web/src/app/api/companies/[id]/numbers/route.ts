import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { audit, pool } from "@/lib/control-plane";

const numberSchema = z.object({
  phoneId: z.string().trim().regex(/^\d{8,20}(@c\.us|@lid)?$/),
  ownerId: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  label: z.string().trim().max(80).optional(),
});

async function isCompanyAdmin(user: { id: string; platform_role: string }, companyId: string) {
  if (user.platform_role === "platform_admin") {
    return (await pool.query(`SELECT 1 FROM cp_companies WHERE id=$1`, [companyId])).rowCount === 1;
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
    if (!(await isCompanyAdmin(user, id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const result = await pool.query(
      `SELECT id, owner_id, phone_id, label, active, created_at
       FROM cp_allowed_numbers WHERE company_id=$1 ORDER BY created_at DESC`,
      [id],
    );
    return NextResponse.json({ numbers: result.rows });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await isCompanyAdmin(user, id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const parsed = numberSchema.safeParse(await request.json());
    if (!parsed.success) return NextResponse.json({ error: "Invalid mobile number", issues: parsed.error.issues }, { status: 400 });

    const d = parsed.data;
    const result = await pool.query(
      `INSERT INTO cp_allowed_numbers (company_id, owner_id, phone_id, label)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (company_id, phone_id) DO UPDATE SET owner_id=EXCLUDED.owner_id, label=EXCLUDED.label, active=true
       RETURNING id, owner_id, phone_id, label, active, created_at`,
      [id, d.ownerId, d.phoneId, d.label ?? null],
    );
    await audit({ companyId: id, actorUserId: user.id, action: "allowed_number.add", targetType: "allowed_number", targetId: result.rows[0].id });
    return NextResponse.json({ number: result.rows[0] }, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Failed to add number" }, { status: 500 });
  }
}
