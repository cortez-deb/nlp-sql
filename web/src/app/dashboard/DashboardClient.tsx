"use client";

import { FormEvent, useEffect, useCallback } from "react";
import {
  LayoutDashboard, Smartphone, BookOpen, Brain, FileText,
  Settings, LogOut, Menu, X, ChevronRight, Database,
  Cpu, CheckCircle2, XCircle, Download, Upload, Plus,
  RefreshCw, Shield
} from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardContent, CardHeader } from "@/components/ui/Card";
import { StatCard } from "@/components/ui/StatCard";
import { Input } from "@/components/ui/Input";
import { Table, Thead, Tbody, Th, Td } from "@/components/ui/Table";
import { formatBytes, formatDate } from "@/lib/utils";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import {
  toggleSidebar, setSidebarOpen, setActiveTab, setNotice, clearNotice,
} from "@/store/uiSlice";
import {
  setCompanies, setSelected, setDetails, setNumbers,
  setDocuments, setReports, setMemory, setLoading, type Company,
} from "@/store/companiesSlice";

type Props = {
  user: { id: string; name: string; email: string; role: string };
  initialCompanies: Company[];
};

const tabs = [
  { id: "Overview", label: "Overview", icon: LayoutDashboard },
  { id: "Mobile access", label: "Mobile access", icon: Smartphone },
  { id: "Data dictionary", label: "Data dictionary", icon: BookOpen },
  { id: "Memories", label: "Memories", icon: Brain },
  { id: "Reports", label: "Reports", icon: FileText },
  { id: "Settings", label: "Settings", icon: Settings },
];

export default function DashboardClient({ user, initialCompanies }: Props) {
  const dispatch = useAppDispatch();
  const { sidebarOpen, activeTab, notice } = useAppSelector((s) => s.ui);
  const { list: companies, selected, details, numbers, documents, reports, memory, loading } = useAppSelector((s) => s.companies);

  useEffect(() => {
    dispatch(setCompanies(initialCompanies));
    if (initialCompanies[0] && !selected) dispatch(setSelected(initialCompanies[0]));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const loadCompanyData = useCallback(async (companyId: string) => {
    dispatch(setLoading(true));
    const [detail, numberData, documentData, memoryData, reportData] = await Promise.all([
      fetch(`/api/companies/${companyId}`).then((r) => r.json()),
      fetch(`/api/companies/${companyId}/numbers`).then((r) => r.json()),
      fetch(`/api/companies/${companyId}/documents`).then((r) => r.json()),
      fetch(`/api/companies/${companyId}/memory`).then((r) => r.json()),
      fetch(`/api/companies/${companyId}/reports`).then((r) => r.json()),
    ]);
    dispatch(setDetails(detail.company ?? null));
    dispatch(setNumbers(numberData.numbers ?? []));
    dispatch(setDocuments(documentData.documents ?? []));
    dispatch(setMemory(memoryData));
    dispatch(setReports(reportData.reports ?? []));
    dispatch(setLoading(false));
  }, [dispatch]);

  useEffect(() => {
    if (!selected) return;
    void loadCompanyData(selected.id);
  }, [selected, loadCompanyData]);

  async function testDatabase() {
    if (!selected) return;
    dispatch(setLoading(true));
    const response = await fetch(`/api/companies/${selected.id}`, { method: "POST" });
    const data = await response.json();
    dispatch(setNotice({ message: data.ok ? "Database connection successful" : data.error, type: data.ok ? "success" : "error" }));
    dispatch(setLoading(false));
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    window.location.href = "/login";
  }

  async function addNumber(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const response = await fetch(`/api/companies/${selected.id}/numbers`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phoneId: data.get("phoneId"), ownerId: data.get("ownerId"), label: data.get("label") || undefined }),
    });
    const result = await response.json();
    dispatch(setNotice({ message: response.ok ? "Mobile number added" : result.error, type: response.ok ? "success" : "error" }));
    if (response.ok) { form.reset(); await loadCompanyData(selected.id); }
  }

  async function uploadDocument(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const form = event.currentTarget;
    const file = (form.elements.namedItem("file") as HTMLInputElement).files?.[0];
    if (!file) return;
    const body = new FormData();
    body.set("file", file);
    const response = await fetch(`/api/companies/${selected.id}/documents`, { method: "POST", body });
    const result = await response.json();
    dispatch(setNotice({ message: response.ok ? "Document queued for processing" : result.error, type: response.ok ? "success" : "error" }));
    if (response.ok) { form.reset(); await loadCompanyData(selected.id); }
  }

  async function downloadReport(reportId: string) {
    if (!selected) return;
    const response = await fetch(`/api/companies/${selected.id}/reports`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reportId }),
    });
    if (!response.ok) { dispatch(setNotice({ message: (await response.json()).error, type: "error" })); return; }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = reports.find((r) => r.id === reportId)?.file_name ?? "report.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const data = new FormData(event.currentTarget);
    const body = {
      name: data.get("name"),
      dbHost: data.get("dbHost") || null,
      dbPort: Number(data.get("dbPort") || 3306),
      dbName: data.get("dbName") || null,
      dbUser: data.get("dbUser") || null,
      dbPassword: data.get("dbPassword") || undefined,
      dbSsl: data.get("dbSsl") === "on",
      llmModel: data.get("llmModel") || undefined,
      llmApiKey: data.get("llmApiKey") || undefined,
      memoryEnabled: data.get("memoryEnabled") === "on",
      catalogEnabled: data.get("catalogEnabled") === "on",
    };
    const response = await fetch(`/api/companies/${selected.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    dispatch(setNotice({ message: response.ok ? "Settings saved" : result.error, type: response.ok ? "success" : "error" }));
    if (response.ok) await loadCompanyData(selected.id);
  }

  return (
    <div className="flex min-h-screen bg-gray-50">
      {/* Mobile overlay */}
      {sidebarOpen && (
        <button
          aria-label="Close navigation"
          className="fixed inset-0 z-40 bg-black/40 backdrop-blur-sm lg:hidden"
          onClick={() => dispatch(setSidebarOpen(false))}
        />
      )}

      {/* Sidebar */}
      <aside className={`fixed inset-y-0 left-0 z-50 flex w-64 flex-col bg-[#0f1f17] transition-transform duration-200 lg:static lg:z-auto lg:translate-x-0 ${sidebarOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="flex items-center gap-3 border-b border-white/10 px-5 py-5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#ddf36a]">
            <span className="text-sm font-bold text-[#0f1f17]">N</span>
          </div>
          <div>
            <p className="text-sm font-semibold text-white">NLSQL Control</p>
            <p className="text-xs text-white/40">Company workspace</p>
          </div>
          <button onClick={() => dispatch(setSidebarOpen(false))} className="ml-auto text-white/40 hover:text-white lg:hidden">
            <X size={18} />
          </button>
        </div>

        {/* Company selector */}
        {companies.length > 1 && (
          <div className="border-b border-white/10 px-3 py-3">
            <p className="mb-1.5 px-2 text-xs font-semibold uppercase tracking-wider text-white/30">Workspace</p>
            <div className="space-y-0.5">
              {companies.map((c) => (
                <button
                  key={c.id}
                  onClick={() => { dispatch(setSelected(c)); dispatch(setSidebarOpen(false)); }}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-colors ${selected?.id === c.id ? "bg-white/15 text-white" : "text-white/50 hover:bg-white/5 hover:text-white"}`}
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-white/10 text-xs font-bold">
                    {c.name[0]}
                  </span>
                  <span className="truncate">{c.name}</span>
                  {!c.active && <Badge variant="error" className="ml-auto text-[10px]">Off</Badge>}
                </button>
              ))}
            </div>
          </div>
        )}

        <nav className="flex-1 space-y-0.5 px-3 py-4">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              onClick={() => dispatch(setActiveTab(id))}
              aria-current={activeTab === id ? "page" : undefined}
              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${activeTab === id ? "bg-white/10 text-white" : "text-white/50 hover:bg-white/5 hover:text-white"}`}
            >
              <Icon size={15} />
              {label}
              {activeTab === id && <ChevronRight size={13} className="ml-auto opacity-50" />}
            </button>
          ))}
        </nav>

        <div className="border-t border-white/10 px-3 py-4">
          <div className="mb-2 flex items-center gap-3 px-3 py-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#ddf36a] to-[#b8d94e] text-xs font-bold text-[#0f1f17]">
              {user.name[0]}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold text-white">{user.name}</p>
              <p className="flex items-center gap-1 text-xs text-white/40">
                <Shield size={9} /> {user.role}
              </p>
            </div>
          </div>
          {user.role === "platform_admin" && (
            <a href="/admin" className="mb-1 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-sm text-white/50 hover:bg-white/5 hover:text-white">
              <Shield size={14} /> Admin panel
            </a>
          )}
          <button onClick={logout} className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-sm text-white/50 hover:bg-white/5 hover:text-white">
            <LogOut size={14} /> Sign out
          </button>
        </div>
      </aside>

      {/* Main */}
      <div className="flex flex-1 flex-col min-w-0">
        {/* Top bar */}
        <header className="flex h-16 items-center justify-between border-b border-gray-200 bg-white px-6 shadow-sm">
          <div className="flex items-center gap-3">
            <button
              onClick={() => dispatch(toggleSidebar())}
              className="rounded-lg p-2 hover:bg-gray-100 lg:hidden"
            >
              <Menu size={18} />
            </button>
            <div>
              <p className="text-xs font-semibold uppercase tracking-widest text-gray-400">Workspace</p>
              <h1 className="text-lg font-bold text-gray-900">{selected?.name ?? "No company"}</h1>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {selected && !selected.active && <Badge variant="error">Inactive</Badge>}
            {loading && <RefreshCw size={15} className="animate-spin text-gray-400" />}
            <div className="hidden text-right sm:block">
              <p className="text-sm font-semibold text-gray-800">{user.name}</p>
              <p className="text-xs text-gray-400">{user.email}</p>
            </div>
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-[#174b35] to-[#2d7a56] text-sm font-bold text-white">
              {user.name[0]}
            </div>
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
              <button onClick={() => dispatch(clearNotice())} className="opacity-60 hover:opacity-100">×</button>
            </div>
          )}

          {/* OVERVIEW */}
          {activeTab === "Overview" && (
            <div className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-3">
                <StatCard
                  label="Mobile users"
                  value={numbers.filter((n) => n.active).length}
                  icon={<Smartphone size={18} />}
                  color="bg-emerald-50 text-emerald-600"
                />
                <StatCard
                  label="Documents"
                  value={documents.length}
                  icon={<BookOpen size={18} />}
                  color="bg-blue-50 text-blue-600"
                />
                <StatCard
                  label="Memories"
                  value={memory?.memoryEnabled ? (memory.facts.length + memory.preferences.length + memory.episodes.length) : 0}
                  icon={<Brain size={18} />}
                  color="bg-violet-50 text-violet-600"
                />
              </div>

              <div className="grid gap-5 xl:grid-cols-[1.4fr_.6fr]">
                <Card>
                  <CardHeader>
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">Database</p>
                        <h2 className="text-base font-bold text-gray-900">Connection</h2>
                      </div>
                      <Button variant="secondary" size="sm" onClick={() => void testDatabase()} disabled={loading}>
                        <Database size={14} />
                        {loading ? "Testing…" : "Test connection"}
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {([
                        ["Host", details?.db_host],
                        ["Port", details?.db_port],
                        ["Database", details?.db_name],
                        ["SSL", details?.db_ssl ? "Enabled" : "Disabled"],
                      ] as [string, unknown][]).map(([label, value]) => (
                        <div key={label} className="rounded-xl bg-gray-50 p-4">
                          <p className="text-xs text-gray-400">{label}</p>
                          <p className="mt-1 truncate text-sm font-semibold text-gray-800">{String(value ?? "Not configured")}</p>
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <p className="text-xs font-semibold uppercase tracking-wider text-gray-400">LLM</p>
                    <h2 className="text-base font-bold text-gray-900">Model</h2>
                  </CardHeader>
                  <CardContent>
                    <div className="flex items-start gap-3 rounded-xl bg-gray-50 p-4">
                      <Cpu size={20} className="mt-0.5 shrink-0 text-[#174b35]" />
                      <div>
                        <p className="text-xs text-gray-400">Active model</p>
                        <p className="mt-0.5 text-sm font-semibold text-gray-800">{String(details?.llm_model ?? "Gemini default")}</p>
                        <p className="mt-2 text-xs text-gray-400">
                          API key: <span className={details?.llmApiKeyConfigured ? "text-emerald-600" : "text-red-500"}>
                            {details?.llmApiKeyConfigured ? "Configured ✓" : "Not configured"}
                          </span>
                        </p>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              </div>
            </div>
          )}

          {/* MOBILE ACCESS */}
          {activeTab === "Mobile access" && (
            <Card>
              <CardHeader>
                <h2 className="text-base font-bold text-gray-900">Mobile access</h2>
                <p className="text-sm text-gray-500">Allow phone numbers and owners to use this workspace.</p>
              </CardHeader>
              <CardContent>
                <form onSubmit={(e) => void addNumber(e)} className="mb-6 grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
                  <Input name="phoneId" required placeholder="Phone ID" />
                  <Input name="ownerId" required placeholder="Owner ID" />
                  <Input name="label" placeholder="Label (optional)" />
                  <Button type="submit" size="md">
                    <Plus size={15} />
                    Add number
                  </Button>
                </form>
                <Table>
                  <Thead>
                    <tr>
                      <Th>Phone ID</Th>
                      <Th>Owner</Th>
                      <Th>Label</Th>
                      <Th>Status</Th>
                    </tr>
                  </Thead>
                  <Tbody>
                    {numbers.length === 0 ? (
                      <tr><td colSpan={4} className="py-10 text-center text-sm text-gray-400">No mobile numbers configured yet</td></tr>
                    ) : (
                      numbers.map((n) => (
                        <tr key={n.id} className="hover:bg-gray-50">
                          <Td><p className="font-medium">{n.phone_id}</p></Td>
                          <Td>{n.owner_id}</Td>
                          <Td>{n.label ?? <span className="text-gray-400">—</span>}</Td>
                          <Td><Badge variant={n.active ? "success" : "neutral"}>{n.active ? "Active" : "Inactive"}</Badge></Td>
                        </tr>
                      ))
                    )}
                  </Tbody>
                </Table>
              </CardContent>
            </Card>
          )}

          {/* DATA DICTIONARY */}
          {activeTab === "Data dictionary" && (
            <Card>
              <CardHeader>
                <h2 className="text-base font-bold text-gray-900">Data dictionary documents</h2>
                <p className="text-sm text-gray-500">Upload documents used to enrich SQL questions.</p>
              </CardHeader>
              <CardContent>
                <form onSubmit={(e) => void uploadDocument(e)} className="mb-6 flex flex-wrap items-end gap-3">
                  <div className="flex-1">
                    <Input
                      name="file"
                      type="file"
                      accept=".pdf,.docx,.txt,.md,.csv,.json,application/json,text/plain,text/csv,text/markdown"
                      className="file:mr-3 file:rounded-lg file:border-0 file:bg-[#174b35] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-white"
                    />
                  </div>
                  <Button type="submit">
                    <Upload size={15} />
                    Upload document
                  </Button>
                </form>
                <Table>
                  <Thead>
                    <tr>
                      <Th>Name</Th>
                      <Th>Size</Th>
                      <Th>Status</Th>
                    </tr>
                  </Thead>
                  <Tbody>
                    {documents.length === 0 ? (
                      <tr><td colSpan={3} className="py-10 text-center text-sm text-gray-400">No documents uploaded yet</td></tr>
                    ) : (
                      documents.map((d) => (
                        <tr key={d.id} className="hover:bg-gray-50">
                          <Td><p className="font-medium">{d.name}</p></Td>
                          <Td>{formatBytes(d.byte_size)}</Td>
                          <Td>
                            <Badge variant={d.status === "indexed" || d.status === "ready" ? "success" : d.status === "failed" || d.status === "error" ? "error" : "warning"}>
                              {d.status}
                            </Badge>
                          </Td>
                        </tr>
                      ))
                    )}
                  </Tbody>
                </Table>
              </CardContent>
            </Card>
          )}

          {/* MEMORIES */}
          {activeTab === "Memories" && (
            <Card>
              <CardHeader>
                <h2 className="text-base font-bold text-gray-900">Memories</h2>
              </CardHeader>
              <CardContent>
                {memory?.memoryEnabled ? (
                  <div className="grid gap-4 sm:grid-cols-3">
                    {[
                      { label: "Facts", value: memory.facts.length, color: "bg-blue-50 text-blue-600", icon: <Brain size={18} /> },
                      { label: "Preferences", value: memory.preferences.length, color: "bg-violet-50 text-violet-600", icon: <Brain size={18} /> },
                      { label: "Episodes", value: memory.episodes.length, color: "bg-amber-50 text-amber-600", icon: <Brain size={18} /> },
                    ].map((item) => (
                      <StatCard key={item.label} label={item.label} value={item.value} icon={item.icon} color={item.color} />
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border-2 border-dashed border-gray-200 py-16 text-center">
                    <Brain size={32} className="mx-auto mb-3 text-gray-300" />
                    <p className="text-sm font-medium text-gray-500">Memory is disabled for this workspace</p>
                    <p className="mt-1 text-xs text-gray-400">Enable it in Settings to start collecting insights</p>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

          {/* REPORTS */}
          {activeTab === "Reports" && (
            <Card>
              <CardHeader>
                <h2 className="text-base font-bold text-gray-900">Reports</h2>
                <p className="text-sm text-gray-500">{reports.length} report{reports.length !== 1 ? "s" : ""} available</p>
              </CardHeader>
              <CardContent className="p-0">
                <Table>
                  <Thead>
                    <tr>
                      <Th>File name</Th>
                      <Th>Question</Th>
                      <Th>Rows</Th>
                      <Th>Size</Th>
                      <Th>Created</Th>
                      <Th></Th>
                    </tr>
                  </Thead>
                  <Tbody>
                    {reports.length === 0 ? (
                      <tr><td colSpan={6} className="py-10 text-center text-sm text-gray-400">No reports available yet</td></tr>
                    ) : (
                      reports.map((r) => (
                        <tr key={r.id} className="hover:bg-gray-50">
                          <Td><p className="font-medium">{r.file_name}</p></Td>
                          <Td><p className="max-w-xs truncate text-gray-500">{r.question ?? "Export"}</p></Td>
                          <Td>{r.row_count ?? 0}</Td>
                          <Td>{r.byte_size ? formatBytes(r.byte_size) : "—"}</Td>
                          <Td>{formatDate(r.created_at)}</Td>
                          <Td>
                            <Button variant="secondary" size="sm" onClick={() => void downloadReport(r.id)}>
                              <Download size={13} />
                              Download
                            </Button>
                          </Td>
                        </tr>
                      ))
                    )}
                  </Tbody>
                </Table>
              </CardContent>
            </Card>
          )}

          {/* SETTINGS */}
          {activeTab === "Settings" && (
            <form onSubmit={(e) => void saveSettings(e)}>
              <Card>
                <CardHeader>
                  <h2 className="text-base font-bold text-gray-900">Workspace settings</h2>
                  <p className="text-sm text-gray-500">Configure your database connection and AI model.</p>
                </CardHeader>
                <CardContent className="space-y-6">
                  <div>
                    <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-400">General</h3>
                    <Input label="Company name" name="name" defaultValue={selected?.name ?? ""} />
                  </div>

                  <div>
                    <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-400">Database</h3>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Input label="Host" name="dbHost" defaultValue={String(details?.db_host ?? "")} placeholder="localhost" />
                      <Input label="Port" name="dbPort" type="number" defaultValue={String(details?.db_port ?? 3306)} />
                      <Input label="Database name" name="dbName" defaultValue={String(details?.db_name ?? "")} />
                      <Input label="Username" name="dbUser" defaultValue={String(details?.db_user ?? "")} />
                      <Input
                        label="Password"
                        name="dbPassword"
                        type="password"
                        placeholder={details?.dbPasswordConfigured ? "Configured — enter to replace" : "Enter password"}
                      />
                    </div>
                  </div>

                  <div>
                    <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-400">LLM</h3>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Input label="Model" name="llmModel" defaultValue={String(details?.llm_model ?? "gemini-3.5-flash-lite")} />
                      <Input
                        label="API key"
                        name="llmApiKey"
                        type="password"
                        placeholder={details?.llmApiKeyConfigured ? "Configured — enter to replace" : "Enter API key"}
                      />
                    </div>
                  </div>

                  <div>
                    <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-gray-400">Features</h3>
                    <div className="flex flex-wrap gap-6">
                      {[
                        { name: "dbSsl", label: "Use SSL", checked: Boolean(details?.db_ssl) },
                        { name: "memoryEnabled", label: "Enable memories", checked: Boolean(details?.memory_enabled) },
                        { name: "catalogEnabled", label: "Enable data dictionary", checked: details?.catalog_enabled !== false },
                      ].map((f) => (
                        <label key={f.name} className="flex cursor-pointer items-center gap-2.5 text-sm font-medium text-gray-700">
                          <input
                            name={f.name}
                            type="checkbox"
                            defaultChecked={f.checked}
                            className="h-4 w-4 rounded border-gray-300 accent-[#174b35]"
                          />
                          {f.label}
                        </label>
                      ))}
                    </div>
                  </div>

                  <Button type="submit" size="lg">
                    Save settings
                  </Button>
                </CardContent>
              </Card>
            </form>
          )}
        </main>
      </div>
    </div>
  );
}
