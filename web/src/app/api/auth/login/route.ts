import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { pool } from "@/lib/control-plane";
import { createSession, SESSION_COOKIE, verifyPassword } from "@/lib/auth";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

export async function POST(request: NextRequest) {
  const parsed = loginSchema.safeParse(await request.json());
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 400 });
  }

  const result = await pool.query(
    `SELECT id, password_hash, active FROM cp_users WHERE email = $1`,
    [parsed.data.email.toLowerCase()],
  );
  const user = result.rows[0];

  if (!user?.active || !(await verifyPassword(parsed.data.password, user.password_hash))) {
    return NextResponse.json({ error: "Invalid credentials" }, { status: 401 });
  }

  const token = await createSession(user.id);
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 8 * 60 * 60,
  });
  return response;
}
