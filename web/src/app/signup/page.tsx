"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

function slugify(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

export default function SignupPage() {
  const router = useRouter();
  const [companyName, setCompanyName] = useState("");
  const [companySlug, setCompanySlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    const form = new FormData(event.currentTarget);
    const response = await fetch("/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: form.get("name"),
        companyName: form.get("companyName"),
        companySlug: form.get("companySlug"),
        email: form.get("email"),
        password: form.get("password"),
        confirmPassword: form.get("confirmPassword"),
      }),
    });
    if (response.ok) {
      router.push("/dashboard");
      router.refresh();
    } else {
      setError((await response.json()).error ?? "Could not create account");
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gradient-to-br from-[#f0f4f2] to-[#e8f0ec] px-4 py-12">
      <div className="w-full max-w-lg">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#174b35] shadow-lg">
            <span className="text-2xl font-bold text-[#ddf36a]">N</span>
          </div>
          <p className="text-xs font-bold uppercase tracking-[0.3em] text-[#78847e]">NLSQL Control</p>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-gray-900">Create your workspace</h1>
          <p className="mt-1.5 text-sm text-gray-500">Set up an account and company in minutes.</p>
        </div>

        <div className="rounded-2xl border border-gray-200 bg-white p-8 shadow-sm">
          <form onSubmit={submit} className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <Input label="Your name" name="name" required suppressHydrationWarning minLength={2} maxLength={80} autoComplete="name" placeholder="Jane Smith" />
              <Input label="Work email" name="email" type="email" required suppressHydrationWarning maxLength={254} autoComplete="email" placeholder="jane@company.com" />
              <div>
                <Input
                  label="Company name"
                  name="companyName"
                  suppressHydrationWarning
                  required
                  minLength={2}
                  maxLength={120}
                  value={companyName}
                  placeholder="Acme Corp"
                  onChange={(e) => {
                    setCompanyName(e.target.value);
                    if (!slugEdited) setCompanySlug(slugify(e.target.value));
                  }}
                />
              </div>
              <div>
                <Input
                  label="Company URL slug"
                  name="companySlug"
                  suppressHydrationWarning
                  required
                  minLength={2}
                  maxLength={80}
                  pattern="[a-z0-9][a-z0-9-]{1,79}"
                  value={companySlug}
                  placeholder="acme-corp"
                  onChange={(e) => { setSlugEdited(true); setCompanySlug(slugify(e.target.value)); }}
                />
              </div>
              <Input label="Password" name="password" type="password" required suppressHydrationWarning minLength={10} maxLength={128} autoComplete="new-password" placeholder="At least 10 characters" />
              <Input label="Confirm password" name="confirmPassword" type="password" required suppressHydrationWarning minLength={10} maxLength={128} autoComplete="new-password" placeholder="Repeat password" />
            </div>

            {error && (
              <div className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-red-200">
                {error}
              </div>
            )}

            <Button type="submit" disabled={loading} className="w-full" size="lg">
              {loading ? "Creating workspace…" : "Create workspace"}
            </Button>
          </form>

          <p className="mt-5 text-center text-sm text-gray-500">
            Already have an account?{" "}
            <Link href="/login" className="font-semibold text-[#174b35] hover:underline">Sign in</Link>
          </p>
        </div>
      </div>
    </main>
  );
}
