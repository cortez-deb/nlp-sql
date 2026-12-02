"use client";

import { FormEvent, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

export default function LoginPage() {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    const form = new FormData(event.currentTarget);
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: form.get("email"), password: form.get("password") }),
    });
    if (response.ok) {
      router.push("/dashboard");
      router.refresh();
    } else {
      setError((await response.json()).error ?? "Login failed");
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gradient-to-br from-[#f0f4f2] to-[#e8f0ec] px-4">
      <div className="w-full max-w-sm">
        {/* Logo mark */}
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#174b35] shadow-lg">
            <span className="text-2xl font-bold text-[#ddf36a]">N</span>
          </div>
          <p className="text-xs font-bold uppercase tracking-[0.3em] text-[#78847e]">NLSQL Control</p>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-gray-900">Welcome back</h1>
          <p className="mt-1.5 text-sm text-gray-500">Sign in to your workspace</p>
        </div>

        <div className="rounded-2xl border border-gray-200 bg-white p-8 shadow-sm">
          <form onSubmit={submit} className="space-y-5">
            <Input
              label="Email address"
              name="email"
              type="email"
              required
              suppressHydrationWarning
              placeholder="you@company.com"
              autoComplete="email"
            />
            <Input
              label="Password"
              name="password"
              type="password"
              minLength={8}
              required
              suppressHydrationWarning
              placeholder="••••••••"
              autoComplete="current-password"
            />

            {error && (
              <div className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-red-200">
                {error}
              </div>
            )}

            <Button type="submit" disabled={loading} className="w-full" size="lg">
              {loading ? "Signing in…" : "Sign in"}
            </Button>
          </form>

          <p className="mt-5 text-center text-sm text-gray-500">
            Don&apos;t have an account?{" "}
            <Link href="/signup" className="font-semibold text-[#174b35] hover:underline">
              Create workspace
            </Link>
          </p>
        </div>
      </div>
    </main>
  );
}
