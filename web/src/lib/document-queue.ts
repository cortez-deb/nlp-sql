import { audit, pool } from "@/lib/control-plane";
import { ingestDocument } from "@/lib/document-processor";
import { sendWhatsAppText } from "@/lib/whatsapp";

const globalForQueue = globalThis as unknown as {
  docQueueRunning?: boolean;
  docQueueRequested?: boolean;
};

/**
 * Claims the next pending document from `cp_documents` using
 * `FOR UPDATE SKIP LOCKED` so concurrent workers never double-process.
 */
async function claimNextPendingDocument(): Promise<{
  id: string;
  company_id: string;
  name: string;
  notify_phone_id: string | null;
} | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query<{
      id: string;
      company_id: string;
      name: string;
      notify_phone_id: string | null;
    }>(
      `SELECT id, company_id, name, notify_phone_id
         FROM cp_documents
        WHERE status = 'pending'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
    );
    const row = res.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return null;
    }

    await client.query(
      `UPDATE cp_documents SET status = 'processing', status_detail = NULL WHERE id = $1`,
      [row.id],
    );
    await client.query("COMMIT");
    return row;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function notifyDocumentProcessed(doc: {
  id: string;
  company_id: string;
  name: string;
  notify_phone_id: string | null;
}, status: "indexed" | "failed", chunkCount: number, error?: string): Promise<void> {
  let recipients: string[] = [];

  if (doc.notify_phone_id) {
    recipients = [doc.notify_phone_id];
  } else {
    const res = await pool.query<{ phone_id: string }>(
      `SELECT phone_id FROM cp_allowed_numbers WHERE company_id = $1 AND active = true`,
      [doc.company_id],
    );
    recipients = res.rows.map((r) => r.phone_id);
  }

  if (recipients.length === 0) return;

  const message =
    status === "indexed"
      ? `Document "${doc.name}" has been processed and indexed (${chunkCount} chunks).`
      : `Document "${doc.name}" failed to process: ${error ?? "unknown error"}`;

  let sentCount = 0;
  for (const phoneId of recipients) {
    try {
      const sent = await sendWhatsAppText(phoneId, message);
      if (sent) sentCount++;
    } catch (err) {
      console.error(
        `[document-queue] Failed to notify ${phoneId} for document ${doc.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  if (sentCount > 0) {
    await audit({
      companyId: doc.company_id,
      action: "document.notify",
      targetType: "document",
      targetId: doc.id,
      metadata: { status, chunkCount, sentCount },
    }).catch(() => undefined);
  }
}

/**
 * Drains all pending documents in `cp_documents` sequentially.
 */
export async function drainDocumentQueue(): Promise<number> {
  if (globalForQueue.docQueueRunning) {
    globalForQueue.docQueueRequested = true;
    return 0;
  }

  globalForQueue.docQueueRunning = true;
  let processed = 0;

  try {
    do {
      globalForQueue.docQueueRequested = false;

      while (true) {
        const doc = await claimNextPendingDocument();
        if (!doc) break;

        const result = await ingestDocument(doc.id);
        processed++;

        await audit({
          companyId: doc.company_id,
          action: "document.processed",
          targetType: "document",
          targetId: doc.id,
          metadata: { status: result.status, chunkCount: result.chunkCount },
        }).catch(() => undefined);

        await notifyDocumentProcessed(doc, result.status, result.chunkCount, result.error);
      }
    } while (globalForQueue.docQueueRequested);
  } finally {
    globalForQueue.docQueueRunning = false;
  }

  return processed;
}

/**
 * Schedules background processing of the Postgres document queue without
 * blocking the HTTP upload response.
 */
export function triggerDocumentQueue(): void {
  setImmediate(() => {
    void drainDocumentQueue().catch((err) => {
      console.error(
        "[document-queue] Worker error:",
        err instanceof Error ? err.message : err,
      );
    });
  });
}
