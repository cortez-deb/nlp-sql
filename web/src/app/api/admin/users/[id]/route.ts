import { NextRequest, NextResponse } from "next/server";
import { pool } from "@/lib/control-plane";
import { requireUser } from "@/lib/auth";
import { audit } from "@/lib/control-plane";

// PATCH /api/admin/users/[id] - toggle active, change role
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireUser();
    if (actor.platform_role !== "platform_admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const { id } = await params;
    const body = await request.json();
    const fields: string[] = [];
    const values: unknown[] = [];

    if (typeof body.active === "boolean") { fields.push(`active = $${fields.length + 1}`); values.push(body.active); }
    if (body.platform_role) { fields.push(`platform_role = $${fields.length + 1}`); values.push(body.platform_role); }
    if (fields.length === 0) return NextResponse.json({ error: "Nothing to update" }, { status: 400 });

    values.push(id);
    const result = await pool.query(`UPDATE cp_users SET ${fields.join(", ")} WHERE id = $${values.length} RETURNING *`, values);
    if (!result.rows[0]) return NextResponse.json({ error: "User not found" }, { status: 404 });

    await audit({ actorUserId: actor.id, action: "admin.user.update", targetType: "user", targetId: id, metadata: body });
    return NextResponse.json({ user: result.rows[0] });
  } catch (err) {
    const status = err instanceof Error && err.message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ error: status === 401 ? "Unauthorized" : "Failed" }, { status });
  }
}
