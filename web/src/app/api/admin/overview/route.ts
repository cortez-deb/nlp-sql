import { NextResponse } from "next/server";
import { pool } from "@/lib/control-plane";
import { requireUser } from "@/lib/auth";

export async function GET() {
  try {
    const user = await requireUser();
    if (user.platform_role !== "platform_admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const [companiesResult, usersResult, membershipsResult] = await Promise.all([
      pool.query(`
        SELECT
          c.id, c.name, c.slug, c.active, c.memory_enabled, c.catalog_enabled, c.created_at,
          COUNT(DISTINCT m.user_id) AS user_count
        FROM cp_companies c
        LEFT JOIN cp_memberships m ON m.company_id = c.id
        GROUP BY c.id ORDER BY c.created_at DESC
      `),
      pool.query(`
        SELECT id, name, email, platform_role, active, created_at
        FROM cp_users ORDER BY created_at DESC
      `),
      pool.query(`
        SELECT m.company_id, m.user_id, m.role, u.name AS user_name, u.email,
               c.name AS company_name
        FROM cp_memberships m
        JOIN cp_users u ON u.id = m.user_id
        JOIN cp_companies c ON c.id = m.company_id
        ORDER BY m.company_id
      `),
    ]);

    // compute monthly signup trends (last 6 months)
    const monthlyResult = await pool.query(`
      SELECT
        to_char(date_trunc('month', created_at), 'Mon') AS month,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '6 months') AS companies_new
      FROM cp_companies
      WHERE created_at >= NOW() - INTERVAL '6 months'
      GROUP BY date_trunc('month', created_at)
      ORDER BY date_trunc('month', created_at)
    `).catch(() => ({ rows: [] }));

    const userMonthlyResult = await pool.query(`
      SELECT
        to_char(date_trunc('month', created_at), 'Mon') AS month,
        COUNT(*) AS users_new
      FROM cp_users
      WHERE created_at >= NOW() - INTERVAL '6 months'
      GROUP BY date_trunc('month', created_at)
      ORDER BY date_trunc('month', created_at)
    `).catch(() => ({ rows: [] }));

    const auditResult = await pool.query(`
      SELECT al.action, al.created_at, al.target_type, al.target_id,
             u.name AS actor_name, c.name AS company_name
      FROM cp_audit_log al
      LEFT JOIN cp_users u ON u.id = al.actor_user_id
      LEFT JOIN cp_companies c ON c.id = al.company_id
      ORDER BY al.created_at DESC
      LIMIT 50
    `).catch(() => ({ rows: [] }));

    return NextResponse.json({
      companies: companiesResult.rows,
      users: usersResult.rows,
      memberships: membershipsResult.rows,
      monthlyCompanies: monthlyResult.rows,
      monthlyUsers: userMonthlyResult.rows,
      auditLog: auditResult.rows,
      stats: {
        totalCompanies: companiesResult.rows.length,
        activeCompanies: companiesResult.rows.filter((c: { active: boolean }) => c.active).length,
        totalUsers: usersResult.rows.length,
        activeUsers: usersResult.rows.filter((u: { active: boolean }) => u.active).length,
        adminUsers: usersResult.rows.filter((u: { platform_role: string }) => u.platform_role === "platform_admin").length,
      },
    });
  } catch (err) {
    const status = err instanceof Error && err.message === "UNAUTHORIZED" ? 401 : 500;
    return NextResponse.json({ error: status === 401 ? "Unauthorized" : "Failed to load admin data" }, { status });
  }
}
