import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth";
import AdminDashboardClient from "./AdminDashboardClient";

export default async function AdminPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (user.platform_role !== "platform_admin") redirect("/dashboard");

  return (
    <AdminDashboardClient
      user={{ id: user.id, name: user.name, email: user.email, role: user.platform_role }}
    />
  );
}
