import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { pool } from "@/lib/control-plane";
import { hybridSearchDocuments } from "@/lib/document-processor";

const searchSchema = z.object({
  query: z.string().trim().min(1).max(2000),
  topN: z.coerce.number().int().min(1).max(50).optional(),
});

async function authorizedMember(user: { id: string; platform_role: string }, companyId: string) {
  if (user.platform_role === "platform_admin") {
    return (await pool.query(`SELECT id FROM cp_companies WHERE id=$1`, [companyId])).rowCount === 1;
  }
  return (
    await pool.query(
      `SELECT 1 FROM cp_memberships WHERE company_id=$1 AND user_id=$2`,
      [companyId, user.id],
    )
  ).rowCount === 1;
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    if (!(await authorizedMember(user, id))) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const parsed = searchSchema.safeParse(await request.json());
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid search query" }, { status: 400 });
    }

    const hits = await hybridSearchDocuments(
      id,
      parsed.data.query,
      parsed.data.topN ?? 10,
    );
    return NextResponse.json({ hits });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Search failed";
    return NextResponse.json(
      { error: message },
      { status: message === "UNAUTHORIZED" ? 401 : 500 },
    );
  }
}
