"use client";

import { useEffect, useState, useCallback } from "react";
import {
  LayoutDashboard, Building2, Users, Activity, LogOut,
  RefreshCw, TrendingUp, CheckCircle2, XCircle, Menu, X,
  Shield, ChevronRight
} from "lucide-react";
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, BarChart, Bar
} from "recharts";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardContent, CardHeader } from "@/components/ui/Card";
import { StatCard } from "@/components/ui/StatCard";
import { Table, Thead, Tbody, Th, Td } from "@/components/ui/Table";
import { formatDate } from "@/lib/utils";

type AdminData = {
  companies: Array<{ id: string; name: string; slug: string; active: boolean; memory_enabled: boolean; catalog_enabled: boolean; created_at: string; user_count: string }>;
  users: Array<{ id: string; name: string; email: string; platform_role: string; active: boolean; created_at: string }>;
  memberships: Array<{ company_id: string; user_id: string; role: string; user_name: string; email: string; company_name: string }>;
  monthlyCompanies: Array<{ month: string; companies_new: string }>;
  monthlyUsers: Array<{ month: string; users_new: string }>;
  auditLog: Array<{ action: string; created_at: string; target_type: string; actor_name: string; company_name: string }>;
  stats: { totalCompanies: number; activeCompanies: number; totalUsers: number; activeUsers: number; adminUsers: number };
};

const navItems = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "companies", label: "Companies", icon: Building2 },
  { id: "users", label: "Users", icon: Users },
  { id: "analytics", label: "Analytics", icon: TrendingUp },
  { id: "audit", label: "Audit Log", icon: Activity },
];

type Props = { user: { id: string; name: string; email: string; role: string } };

export default function AdminDashboardClient({ user }: Props) {
  const [data, setData] = useState<AdminData | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("overview");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [notice, setNotice] = useState<{ message: string; type: "success" | "error" } | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/admin/overview");
      if (res.ok) setData(await res.json());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadData(); }, [loadData]);

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  async function toggleCompany(id: string, active: boolean) {
    const res = await fetch(`/api/admin/companies/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active }),
    });
    if (res.ok) {
      setNotice({ message: `Company ${active ? "activated" : "deactivated"}`, type: "success" });
      await loadData();
    } else {
      setNotice({ message: "Failed to update company", type: "error" });
    }
  }

  async function toggleUser(id: string, active: boolean) {
    const res = await fetch(`/api/admin/users/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active }),
    });
    if (res.ok) {
      setNotice({ message: `User ${active ? "activated" : "deactivated"}`, type: "success" });
      await loadData();
    } else {
      setNotice({ message: "Failed to update user", type: "error" });
    }
  }

  const chartData = data?.monthlyCompanies.map((m, i) => ({
    month: m.month,
    companies: Number(m.companies_new),
    users: Number(data.monthlyUsers[i]?.users_new ?? 0),
  })) ?? [];

  return (
    <div className="flex min-h-screen bg-gray-50">
      {/* Mobile overlay */}
      {sidebarOpen && (
        <button
          aria-label="Close navigation"
          className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside className={`fixed inset-y-0 left-0 z-50 flex w-64 flex-col bg-[#0f1f17] transition-transform duration-200 lg:static lg:z-auto lg:translate-x-0 ${sidebarOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="flex items-center gap-3 px-5 py-5 border-b border-white/10">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#ddf36a]">
            <span className="text-sm font-bold text-[#0f1f17]">N</span>
          </div>
          <div>
            <p className="text-sm font-semibold text-white">NLSQL Control</p>
            <p className="text-xs text-white/40">Admin Panel</p>
          </div>
          <button onClick={() => setSidebarOpen(false)} className="ml-auto text-white/40 hover:text-white lg:hidden">
            <X size={18} />
          </button>
        </div>

        <nav className="flex-1 space-y-0.5 px-3 py-4">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              onClick={() => { setActiveTab(id); setSidebarOpen(false); }}
              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${activeTab === id ? "bg-white/10 text-white" : "text-white/50 hover:bg-white/5 hover:text-white"}`}
            >
              <Icon size={16} />
              {label}
              {activeTab === id && <ChevronRight size={14} className="ml-auto opacity-60" />}
            </button>
          ))}
        </nav>

        <div className="border-t border-white/10 px-3 py-4">
          <div className="mb-3 flex items-center gap-3 rounded-xl px-3 py-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#ddf36a] text-xs font-bold text-[#0f1f17]">
              {user.name[0]}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-white">{user.name}</p>
              <p className="flex items-center gap-1 text-xs text-white/40">
                <Shield size={10} /> Admin
              </p>
            </div>
          </div>
          <button
            onClick={logout}
            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-sm text-white/50 hover:bg-white/5 hover:text-white"
          >
            <LogOut size={15} /> Sign out
          </button>
          <a
            href="/dashboard"
            className="mt-1 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-sm text-white/50 hover:bg-white/5 hover:text-white"
          >
            <LayoutDashboard size={15} /> Company view
          </a>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex flex-1 flex-col min-w-0">
        {/* Top bar */}
        <header className="flex h-16 items-center justify-between border-b border-gray-200 bg-white px-6 shadow-sm">
          <div className="flex items-center gap-3">
            <button onClick={() => setSidebarOpen(true)} className="rounded-lg p-2 hover:bg-gray-100 lg:hidden">
              <Menu size={18} />
            </button>
            <div>
              <p className="text-xs font-semibold uppercase tracking-widest text-gray-400">Platform Admin</p>
              <h1 className="text-lg font-bold text-gray-900 capitalize">{activeTab}</h1>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void loadData()} disabled={loading}>
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
              Refresh
            </Button>
          </div>
        </header>

        <main className="flex-1 overflow-auto p-6">
          {/* Notice */}
          {notice && (
            <div className={`mb-5 flex items-center justify-between rounded-xl px-4 py-3 text-sm ${notice.type === "success" ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200" : "bg-red-50 text-red-700 ring-1 ring-red-200"}`}>
              <span className="flex items-center gap-2">
                {notice.type === "success" ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                {notice.message}
              </span>
              <button onClick={() => setNotice(null)} className="opacity-60 hover:opacity-100">×</button>
            </div>
          )}

          {/* OVERVIEW */}
          {activeTab === "overview" && data && (
            <div className="space-y-6">
              <div className="grid gap-5 sm:grid-cols-2 xl:grid-cols-4">
                <StatCard label="Total Companies" value={data.stats.totalCompanies} icon={<Building2 size={20} />} color="bg-blue-50 text-blue-600" trend={{ value: 12, label: "vs last month" }} />
                <StatCard label="Active Companies" value={data.stats.activeCompanies} icon={<CheckCircle2 size={20} />} color="bg-emerald-50 text-emerald-600" />
                <StatCard label="Total Users" value={data.stats.totalUsers} icon={<Users size={20} />} color="bg-violet-50 text-violet-600" trend={{ value: 8, label: "vs last month" }} />
                <StatCard label="Admin Users" value={data.stats.adminUsers} icon={<Shield size={20} />} color="bg-amber-50 text-amber-600" />
              </div>

              <div className="grid gap-5 xl:grid-cols-2">
                <Card>
                  <CardHeader>
                    <h2 className="text-sm font-semibold text-gray-900">Company & User Growth</h2>
                    <p className="text-xs text-gray-500">Last 6 months</p>
                  </CardHeader>
                  <CardContent className="pt-0">
                    {chartData.length > 0 ? (
                      <ResponsiveContainer width="100%" height={220}>
                        <AreaChart data={chartData} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                          <defs>
                            <linearGradient id="gComp" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#174b35" stopOpacity={0.15} />
                              <stop offset="95%" stopColor="#174b35" stopOpacity={0} />
                            </linearGradient>
                            <linearGradient id="gUser" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#6366f1" stopOpacity={0.15} />
                              <stop offset="95%" stopColor="#6366f1" stopOpacity={0} />
                            </linearGradient>
                          </defs>
                          <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                          <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                          <YAxis tick={{ fontSize: 12 }} />
                          <Tooltip contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                          <Area type="monotone" dataKey="companies" stroke="#174b35" fill="url(#gComp)" strokeWidth={2} name="Companies" />
                          <Area type="monotone" dataKey="users" stroke="#6366f1" fill="url(#gUser)" strokeWidth={2} name="Users" />
                        </AreaChart>
                      </ResponsiveContainer>
                    ) : (
                      <div className="flex h-[220px] items-center justify-center text-sm text-gray-400">
                        No monthly data yet
                      </div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <h2 className="text-sm font-semibold text-gray-900">Recent Activity</h2>
                    <p className="text-xs text-gray-500">Last 10 audit events</p>
                  </CardHeader>
                  <CardContent className="pt-0">
                    <div className="space-y-3">
                      {data.auditLog.slice(0, 10).map((entry, i) => (
                        <div key={i} className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-gray-800">{entry.action}</p>
                            <p className="text-xs text-gray-400">{entry.actor_name ?? "System"}{entry.company_name ? ` · ${entry.company_name}` : ""}</p>
                          </div>
                          <p className="shrink-0 text-xs text-gray-400">{formatDate(entry.created_at)}</p>
                        </div>
                      ))}
                      {data.auditLog.length === 0 && (
                        <p className="py-8 text-center text-sm text-gray-400">No audit events</p>
                      )}
                    </div>
                  </CardContent>
                </Card>
              </div>

              {/* Quick companies list */}
              <Card>
                <CardHeader>
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold text-gray-900">Recent Companies</h2>
                    <Button variant="ghost" size="sm" onClick={() => setActiveTab("companies")}>View all</Button>
                  </div>
                </CardHeader>
                <CardContent className="p-0">
                  <Table>
                    <Thead>
                      <tr>
                        <Th>Company</Th>
                        <Th>Slug</Th>
                        <Th>Members</Th>
                        <Th>Created</Th>
                        <Th>Status</Th>
                      </tr>
                    </Thead>
                    <Tbody>
                      {data.companies.slice(0, 5).map((c) => (
                        <tr key={c.id} className="hover:bg-gray-50">
                          <Td><p className="font-medium text-gray-900">{c.name}</p></Td>
                          <Td><code className="rounded bg-gray-100 px-1.5 py-0.5 text-xs">{c.slug}</code></Td>
                          <Td>{c.user_count}</Td>
                          <Td>{formatDate(c.created_at)}</Td>
                          <Td><Badge variant={c.active ? "success" : "neutral"}>{c.active ? "Active" : "Inactive"}</Badge></Td>
                        </tr>
                      ))}
                    </Tbody>
                  </Table>
                </CardContent>
              </Card>
            </div>
          )}

          {/* COMPANIES TAB */}
          {activeTab === "companies" && data && (
            <div className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <StatCard label="Total" value={data.stats.totalCompanies} icon={<Building2 size={18} />} color="bg-blue-50 text-blue-600" />
                <StatCard label="Active" value={data.stats.activeCompanies} icon={<CheckCircle2 size={18} />} color="bg-emerald-50 text-emerald-600" />
                <StatCard label="Inactive" value={data.stats.totalCompanies - data.stats.activeCompanies} icon={<XCircle size={18} />} color="bg-red-50 text-red-500" />
              </div>
              <Card>
                <CardHeader>
                  <h2 className="text-sm font-semibold text-gray-900">All Companies</h2>
                  <p className="text-xs text-gray-500">{data.companies.length} companies registered</p>
                </CardHeader>
                <CardContent className="p-0">
                  <Table>
                    <Thead>
                      <tr>
                        <Th>Company</Th>
                        <Th>Slug</Th>
                        <Th>Members</Th>
                        <Th>Memory</Th>
                        <Th>Dict</Th>
                        <Th>Created</Th>
                        <Th>Status</Th>
                        <Th>Actions</Th>
                      </tr>
                    </Thead>
                    <Tbody>
                      {data.companies.map((c) => (
                        <tr key={c.id} className="hover:bg-gray-50">
                          <Td><p className="font-semibold text-gray-900">{c.name}</p></Td>
                          <Td><code className="rounded bg-gray-100 px-1.5 py-0.5 text-xs">{c.slug}</code></Td>
                          <Td>{c.user_count}</Td>
                          <Td><Badge variant={c.memory_enabled ? "success" : "neutral"}>{c.memory_enabled ? "On" : "Off"}</Badge></Td>
                          <Td><Badge variant={c.catalog_enabled ? "info" : "neutral"}>{c.catalog_enabled ? "On" : "Off"}</Badge></Td>
                          <Td>{formatDate(c.created_at)}</Td>
                          <Td><Badge variant={c.active ? "success" : "error"}>{c.active ? "Active" : "Inactive"}</Badge></Td>
                          <Td>
                            <Button
                              variant={c.active ? "danger" : "secondary"}
                              size="sm"
                              onClick={() => toggleCompany(c.id, !c.active)}
                            >
                              {c.active ? "Deactivate" : "Activate"}
                            </Button>
                          </Td>
                        </tr>
                      ))}
                    </Tbody>
                  </Table>
                </CardContent>
              </Card>
            </div>
          )}

          {/* USERS TAB */}
          {activeTab === "users" && data && (
            <div className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <StatCard label="Total Users" value={data.stats.totalUsers} icon={<Users size={18} />} color="bg-violet-50 text-violet-600" />
                <StatCard label="Active" value={data.stats.activeUsers} icon={<CheckCircle2 size={18} />} color="bg-emerald-50 text-emerald-600" />
                <StatCard label="Admins" value={data.stats.adminUsers} icon={<Shield size={18} />} color="bg-amber-50 text-amber-600" />
              </div>
              <Card>
                <CardHeader>
                  <h2 className="text-sm font-semibold text-gray-900">All Users</h2>
                  <p className="text-xs text-gray-500">{data.users.length} users registered</p>
                </CardHeader>
                <CardContent className="p-0">
                  <Table>
                    <Thead>
                      <tr>
                        <Th>User</Th>
                        <Th>Email</Th>
                        <Th>Role</Th>
                        <Th>Companies</Th>
                        <Th>Joined</Th>
                        <Th>Status</Th>
                        <Th>Actions</Th>
                      </tr>
                    </Thead>
                    <Tbody>
                      {data.users.map((u) => {
                        const userCompanies = data.memberships.filter((m) => m.user_id === u.id).map((m) => m.company_name);
                        return (
                          <tr key={u.id} className="hover:bg-gray-50">
                            <Td>
                              <div className="flex items-center gap-2.5">
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#174b35] to-[#2d7a56] text-xs font-bold text-white">
                                  {u.name[0]?.toUpperCase()}
                                </div>
                                <p className="font-medium text-gray-900">{u.name}</p>
                              </div>
                            </Td>
                            <Td><span className="text-gray-500">{u.email}</span></Td>
                            <Td>
                              <Badge variant={u.platform_role === "platform_admin" ? "warning" : "neutral"}>
                                {u.platform_role === "platform_admin" ? "Admin" : "Member"}
                              </Badge>
                            </Td>
                            <Td>
                              <div className="flex flex-wrap gap-1">
                                {userCompanies.slice(0, 2).map((cn) => (
                                  <span key={cn} className="rounded-md bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600">{cn}</span>
                                ))}
                                {userCompanies.length > 2 && <span className="text-xs text-gray-400">+{userCompanies.length - 2}</span>}
                              </div>
                            </Td>
                            <Td>{formatDate(u.created_at)}</Td>
                            <Td><Badge variant={u.active ? "success" : "error"}>{u.active ? "Active" : "Inactive"}</Badge></Td>
                            <Td>
                              {u.id !== user.id && (
                                <Button
                                  variant={u.active ? "danger" : "secondary"}
                                  size="sm"
                                  onClick={() => toggleUser(u.id, !u.active)}
                                >
                                  {u.active ? "Deactivate" : "Activate"}
                                </Button>
                              )}
                            </Td>
                          </tr>
                        );
                      })}
                    </Tbody>
                  </Table>
                </CardContent>
              </Card>
            </div>
          )}

          {/* ANALYTICS TAB */}
          {activeTab === "analytics" && data && (
            <div className="space-y-5">
              <div className="grid gap-5 xl:grid-cols-2">
                <Card>
                  <CardHeader>
                    <h2 className="text-sm font-semibold text-gray-900">Company Registrations</h2>
                    <p className="text-xs text-gray-500">Monthly new companies</p>
                  </CardHeader>
                  <CardContent className="pt-0">
                    {chartData.length > 0 ? (
                      <ResponsiveContainer width="100%" height={260}>
                        <BarChart data={chartData} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                          <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                          <YAxis tick={{ fontSize: 12 }} allowDecimals={false} />
                          <Tooltip contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                          <Bar dataKey="companies" fill="#174b35" radius={[4, 4, 0, 0]} name="Companies" />
                        </BarChart>
                      </ResponsiveContainer>
                    ) : (
                      <div className="flex h-[260px] items-center justify-center text-sm text-gray-400">No data yet</div>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <h2 className="text-sm font-semibold text-gray-900">User Signups</h2>
                    <p className="text-xs text-gray-500">Monthly new users</p>
                  </CardHeader>
                  <CardContent className="pt-0">
                    {chartData.length > 0 ? (
                      <ResponsiveContainer width="100%" height={260}>
                        <AreaChart data={chartData} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                          <defs>
                            <linearGradient id="gUserAnalytics" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="5%" stopColor="#6366f1" stopOpacity={0.2} />
                              <stop offset="95%" stopColor="#6366f1" stopOpacity={0} />
                            </linearGradient>
                          </defs>
                          <CartesianGrid strokeDasharray="3 3" stroke="#f0f0f0" />
                          <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                          <YAxis tick={{ fontSize: 12 }} allowDecimals={false} />
                          <Tooltip contentStyle={{ fontSize: 12, borderRadius: 8 }} />
                          <Area type="monotone" dataKey="users" stroke="#6366f1" fill="url(#gUserAnalytics)" strokeWidth={2} name="Users" />
                        </AreaChart>
                      </ResponsiveContainer>
                    ) : (
                      <div className="flex h-[260px] items-center justify-center text-sm text-gray-400">No data yet</div>
                    )}
                  </CardContent>
                </Card>
              </div>

              {/* Feature adoption */}
              <Card>
                <CardHeader>
                  <h2 className="text-sm font-semibold text-gray-900">Feature Adoption</h2>
                </CardHeader>
                <CardContent>
                  <div className="grid gap-6 sm:grid-cols-3">
                    {[
                      { label: "Memory enabled", count: data.companies.filter(c => c.memory_enabled).length, total: data.companies.length, color: "bg-emerald-500" },
                      { label: "Data dictionary", count: data.companies.filter(c => c.catalog_enabled).length, total: data.companies.length, color: "bg-blue-500" },
                      { label: "Active companies", count: data.stats.activeCompanies, total: data.stats.totalCompanies, color: "bg-violet-500" },
                    ].map((item) => {
                      const pct = item.total > 0 ? Math.round((item.count / item.total) * 100) : 0;
                      return (
                        <div key={item.label}>
                          <div className="mb-2 flex items-center justify-between text-sm">
                            <span className="font-medium text-gray-700">{item.label}</span>
                            <span className="font-bold text-gray-900">{pct}%</span>
                          </div>
                          <div className="h-2 overflow-hidden rounded-full bg-gray-100">
                            <div className={`h-full rounded-full ${item.color} transition-all duration-500`} style={{ width: `${pct}%` }} />
                          </div>
                          <p className="mt-1 text-xs text-gray-400">{item.count} of {item.total}</p>
                        </div>
                      );
                    })}
                  </div>
                </CardContent>
              </Card>
            </div>
          )}

          {/* AUDIT LOG TAB */}
          {activeTab === "audit" && data && (
            <Card>
              <CardHeader>
                <h2 className="text-sm font-semibold text-gray-900">Audit Log</h2>
                <p className="text-xs text-gray-500">Last 50 platform events</p>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <Thead>
                    <tr>
                      <Th>Action</Th>
                      <Th>Actor</Th>
                      <Th>Company</Th>
                      <Th>Target</Th>
                      <Th>Date</Th>
                    </tr>
                  </Thead>
                  <Tbody>
                    {data.auditLog.map((entry, i) => (
                      <tr key={i} className="hover:bg-gray-50">
                        <Td>
                          <code className="rounded bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
                            {entry.action}
                          </code>
                        </Td>
                        <Td>{entry.actor_name ?? <span className="text-gray-400">System</span>}</Td>
                        <Td>{entry.company_name ?? <span className="text-gray-400">—</span>}</Td>
                        <Td>{entry.target_type ?? <span className="text-gray-400">—</span>}</Td>
                        <Td>{formatDate(entry.created_at)}</Td>
                      </tr>
                    ))}
                    {data.auditLog.length === 0 && (
                      <tr><td colSpan={5} className="py-10 text-center text-sm text-gray-400">No audit events found</td></tr>
                    )}
                  </Tbody>
                </Table>
              </CardContent>
            </Card>
          )}

          {loading && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-white/60 backdrop-blur-sm">
              <div className="flex items-center gap-3 rounded-2xl bg-white px-6 py-4 shadow-xl">
                <RefreshCw size={18} className="animate-spin text-[#174b35]" />
                <span className="text-sm font-medium text-gray-700">Loading admin data…</span>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
