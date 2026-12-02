import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth";
import { pool } from "@/lib/control-plane";
import DashboardClient from "./DashboardClient";

export default async function DashboardPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  let result;
  if (user.platform_role === "platform_admin") {
    result = await pool.query(`SELECT id,name,slug,active,memory_enabled,catalog_enabled,created_at
                               FROM cp_companies ORDER BY name`);
  } else {
    result = await pool.query(
      `SELECT c.id,c.name,c.slug,c.active,c.memory_enabled,c.catalog_enabled,c.created_at
       FROM cp_companies c JOIN cp_memberships m ON m.company_id=c.id
       WHERE m.user_id=$1 ORDER BY c.name`,
      [user.id],
    );
  }

  // Serialize Date objects to strings so Redux's serializability check passes
  const companies = result.rows.map((row) => ({
    ...row,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));

  return (
    <DashboardClient
      user={{ id: user.id, name: user.name, email: user.email, role: user.platform_role }}
      initialCompanies={companies}
    />
  );
}
