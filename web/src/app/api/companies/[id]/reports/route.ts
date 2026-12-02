import fs from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { audit, pool } from "@/lib/control-plane";

async function authorizedViewer(user: { id: string; platform_role: string }, companyId: string) {
  if (user.platform_role === "platform_admin") {
    return (await pool.query(`SELECT id FROM cp_companies WHERE id=$1`, [companyId])).rowCount === 1;
  }
  return (await pool.query(
    `SELECT 1 FROM cp_memberships WHERE company_id=$1 AND user_id=$2`,
    [companyId, user.id],
  )).rowCount === 1;
}

export async function GET(_request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await authorizedViewer(user, id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const result = await pool.query(
      `SELECT id, owner_id, file_name, question, row_count, byte_size, expires_at, created_at
       FROM cp_reports WHERE company_id=$1 AND (expires_at IS NULL OR expires_at > now())
       ORDER BY created_at DESC`,
      [id],
    );
    return NextResponse.json({ reports: result.rows });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await authorizedViewer(user, id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const body = await request.json();
    const reportId = typeof body.reportId === "string" ? body.reportId : null;
    if (!reportId) return NextResponse.json({ error: "Report ID is required" }, { status: 400 });

    const result = await pool.query(
      `SELECT relative_path, file_name, expires_at FROM cp_reports
       WHERE id=$1 AND company_id=$2`,
      [reportId, id],
    );
    const report = result.rows[0];
    if (!report || (report.expires_at && new Date(report.expires_at).getTime() <= Date.now())) {
      return NextResponse.json({ error: "Report not found" }, { status: 404 });
    }

    const root = path.resolve(process.env.EXPORT_ROOT_DIR ?? "/var/www/downloads");
    const file = path.resolve(root, report.relative_path);
    if (!file.startsWith(path.resolve(root) + path.sep)) return NextResponse.json({ error: "Invalid report path" }, { status: 400 });

    let data: Buffer;
    try {
      data = await fs.readFile(file);
    } catch {
      return NextResponse.json({ error: "Report not found" }, { status: 404 });
    }

    await audit({ companyId: id, actorUserId: user.id, action: "report.download", targetType: "report", targetId: reportId });
    return new NextResponse(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${report.file_name}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}
