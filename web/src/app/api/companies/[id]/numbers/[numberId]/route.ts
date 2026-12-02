import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { audit, pool } from "@/lib/control-plane";

export async function DELETE(_request: NextRequest, context: { params: Promise<{ id: string; numberId: string }> }) {
  try {
    const user = await requireUser();
    const { id, numberId } = await context.params;
    const result = await pool.query(
      `UPDATE cp_allowed_numbers SET active=false
       WHERE id=$1 AND company_id=$2
       RETURNING id`,
      [numberId, id],
    );
    if (!result.rowCount) return NextResponse.json({ error: "Not found" }, { status: 404 });

    await audit({ companyId: id, actorUserId: user.id, action: "allowed_number.remove", targetType: "allowed_number", targetId: numberId });
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}
