import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSession, hashPassword, SESSION_COOKIE } from "@/lib/auth";
import { audit, pool } from "@/lib/control-plane";

const signupSchema = z.object({
  name: z.string().trim().min(2).max(80),
  companyName: z.string().trim().min(2).max(120),
  companySlug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,79}$/),
  email: z.string().trim().email().max(254),
  password: z.string().min(10).max(128),
  confirmPassword: z.string(),
}).refine((value) => value.password === value.confirmPassword, {
  message: "Passwords do not match",
  path: ["confirmPassword"],
});

export async function POST(request: NextRequest) {
  if (process.env.PUBLIC_SIGNUP_ENABLED === "false") {
    return NextResponse.json({ error: "Public signup is disabled" }, { status: 403 });
  }

  const parsed = signupSchema.safeParse(await request.json());
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json({ error: issue?.message ?? "Invalid signup details" }, { status: 400 });
  }

  const data = parsed.data;
  const email = data.email.toLowerCase();
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const existingUser = await client.query(`SELECT id FROM cp_users WHERE email=$1`, [email]);
    if (existingUser.rowCount) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "An account already exists for this email" }, { status: 409 });
    }

    const existingCompany = await client.query(`SELECT id FROM cp_companies WHERE slug=$1`, [data.companySlug]);
    if (existingCompany.rowCount) {
      await client.query("ROLLBACK");
      return NextResponse.json({ error: "This company URL is already in use" }, { status: 409 });
    }

    const passwordHash = await hashPassword(data.password);
    const userResult = await client.query(
      `INSERT INTO cp_users (email, password_hash, name, platform_role, active)
       VALUES ($1,$2,$3,'admin',true)
       RETURNING id, email, name, platform_role, active`,
      [email, passwordHash, data.name],
    );
    const user = userResult.rows[0];

    const companyResult = await client.query(
      `INSERT INTO cp_companies (name, slug, active)
       VALUES ($1,$2,true)
       RETURNING id, name, slug, active`,
      [data.companyName, data.companySlug],
    );
    const company = companyResult.rows[0];

    await client.query(
      `INSERT INTO cp_memberships (company_id, user_id, role)
       VALUES ($1,$2,'company_admin')`,
      [company.id, user.id],
    );

    await client.query("COMMIT");

    try {
      await audit({
        companyId: company.id,
        actorUserId: user.id,
        action: "auth.signup",
        targetType: "company",
        targetId: company.id,
        metadata: { email, companySlug: company.slug },
      });
    } catch {
      // Signup succeeds even if optional audit logging is unavailable.
    }

    const token = await createSession(user.id);
    const response = NextResponse.json({ ok: true, company: { id: company.id, name: company.name, slug: company.slug } });
    response.cookies.set(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 8 * 60 * 60,
    });
    return response;
  } catch (error) {
    await client.query("ROLLBACK");
    return NextResponse.json({ error: "Could not create your account" }, { status: 500 });
  } finally {
    client.release();
  }
}
