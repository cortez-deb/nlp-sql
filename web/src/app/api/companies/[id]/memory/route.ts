import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { pool } from "@/lib/control-plane";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const { id } = await context.params;
    const company = await pool.query(`SELECT memory_enabled FROM cp_companies WHERE id=$1`, [id]);
    if (!company.rowCount) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const membership = user.platform_role === "platform_admin"
      ? { role: "company_admin" }
      : (await pool.query(`SELECT role FROM cp_memberships WHERE company_id=$1 AND user_id=$2`, [id, user.id])).rows[0];
    if (!membership) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    if (!company.rows[0].memory_enabled) {
      return NextResponse.json({ memoryEnabled: false, facts: [], preferences: [], episodes: [] });
    }

    const memoryUrl = process.env.MEMORY_DATABASE_URL;
    if (!memoryUrl) return NextResponse.json({ error: "Memory database is not configured" }, { status: 503 });

    const { Pool } = await import("pg");
    const memoryPool = new Pool({ connectionString: memoryUrl, max: 2 });
    const ownerId = request.nextUrl.searchParams.get("ownerId")?.trim() || null;
    try {
      const client = await memoryPool.connect();
      try {
        await client.query("BEGIN");
        if (ownerId) await client.query("SELECT set_config('app.owner_id', $1, true)", [`${id}:${ownerId}`]);
        else await client.query("SELECT set_config('app.owner_id', $1, true)", [id]);

        const factQuery = ownerId
          ? `SELECT key, value_jsonb, source, updated_at FROM bot_memory_facts WHERE owner_id=$1 ORDER BY updated_at DESC LIMIT 200`
          : `SELECT key, value_jsonb, source, updated_at FROM bot_memory_facts WHERE owner_id LIKE $1 ORDER BY updated_at DESC LIMIT 200`;
        const facts = await client.query(factQuery, ownerId ? [`${id}:${ownerId}`] : [`${id}:%`]);

        const preferenceQuery = ownerId
          ? `SELECT scope, value_jsonb, updated_at FROM bot_memory_preferences WHERE owner_id=$1 ORDER BY updated_at DESC LIMIT 200`
          : `SELECT scope, value_jsonb, updated_at FROM bot_memory_preferences WHERE owner_id LIKE $1 ORDER BY updated_at DESC LIMIT 200`;
        const preferences = await client.query(preferenceQuery, ownerId ? [`${id}:${ownerId}`] : [`${id}:%`]);

        const episodeQuery = ownerId
          ? `SELECT id, ts, question, topic_summary FROM bot_memory_episodes WHERE owner_id=$1 ORDER BY ts DESC LIMIT 200`
          : `SELECT id, ts, question, topic_summary FROM bot_memory_episodes WHERE owner_id LIKE $1 ORDER BY ts DESC LIMIT 200`;
        const episodes = await client.query(episodeQuery, ownerId ? [`${id}:${ownerId}`] : [`${id}:%`]);
        await client.query("COMMIT");
        return NextResponse.json({ memoryEnabled: true, facts: facts.rows, preferences: preferences.rows, episodes: episodes.rows });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await memoryPool.end();
    }
  } catch {
    return NextResponse.json({ error: "Failed to load memory" }, { status: 500 });
  }
}
