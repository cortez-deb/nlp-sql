/**
 * Sends WhatsApp messages via the same OpenWA gateway / wa-automate HTTP API
 * used by bot/src/gateway/{openwa,waAutomate}.ts.
 */

function formatChatId(phoneId: string): string {
  if (phoneId.endsWith("@c.us") || phoneId.endsWith("@lid")) {
    return phoneId;
  }
  return `${phoneId}@c.us`;
}

export async function sendWhatsAppText(phoneId: string, text: string): Promise<boolean> {
  const baseUrl = process.env.OPENWA_BASE_URL?.replace(/\/+$/, "");
  if (!baseUrl) {
    console.warn("[whatsapp] OPENWA_BASE_URL is not configured; skipping notification.");
    return false;
  }

  const flavor = process.env.OPENWA_FLAVOR ?? "openwa-gateway";
  const apiKey = process.env.OPENWA_API_KEY ?? "";
  const apiKeyHeader =
    process.env.OPENWA_API_KEY_HEADER ||
    (flavor === "wa-automate" ? "x-api-key" : "X-Api-Key");

  const chatId = formatChatId(phoneId);

  let url: string;
  let body: string;

  if (flavor === "wa-automate") {
    const sendPath = process.env.OPENWA_SEND_TEXT_PATH || "/sendText";
    url = `${baseUrl}${sendPath}`;
    body = JSON.stringify({ args: { to: chatId, content: text } });
  } else {
    const sessionId = process.env.OPENWA_SESSION_ID ?? "";
    const sendPath = (
      process.env.OPENWA_SEND_TEXT_PATH || "/api/sessions/{sessionId}/messages/send-text"
    ).replace("{sessionId}", encodeURIComponent(sessionId));
    url = `${baseUrl}${sendPath}`;
    body = JSON.stringify({ chatId, text });
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (apiKey) {
    headers[apiKeyHeader] = apiKey;
  }

  const res = await fetch(url, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`WhatsApp gateway returned ${res.status}: ${detail.slice(0, 200)}`);
  }

  return true;
}
