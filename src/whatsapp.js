const GRAPH_VERSION = process.env.META_GRAPH_VERSION || "v21.0";

function getGraphConfig() {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    throw new Error("WHATSAPP_TOKEN ou PHONE_NUMBER_ID manquant côté serveur.");
  }
  return {
    token,
    endpoint: `https://graph.facebook.com/${encodeURIComponent(
      GRAPH_VERSION
    )}/${encodeURIComponent(phoneNumberId)}/messages`,
  };
}

function localizedButtons(lang) {
  if (lang === "ar") {
    return [
      { id: "btn_program", title: "عرض البرنامج" },
      { id: "btn_reserve", title: "احجز الآن" },
      { id: "btn_agent", title: "تحدث مع موظف" },
    ];
  }
  if (lang === "darija") {
    return [
      { id: "btn_program", title: "Chouf programme" },
      { id: "btn_reserve", title: "Réserver" },
      { id: "btn_agent", title: "Hder m3a agent" },
    ];
  }
  return [
    { id: "btn_program", title: "Voir le programme" },
    { id: "btn_reserve", title: "Réserver" },
    { id: "btn_agent", title: "Parler à un agent" },
  ];
}

async function postGraphMessage(payload) {
  const { token, endpoint } = getGraphConfig();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Meta Graph API HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
  return res.json();
}

/**
 * Sends a plain text message via the official WhatsApp Business Cloud API.
 */
export async function sendTextMessage(toDigits, bodyText) {
  return postGraphMessage({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: toDigits,
    type: "text",
    text: {
      preview_url: false,
      body: String(bodyText ?? "").slice(0, 4096),
    },
  });
}

/**
 * Sends an interactive 3-button reply matching the Android simulator buttons:
 * Voir le programme / Réserver / Parler à un agent.
 * Falls back to plain text if body exceeds Meta's 1024-char interactive limit.
 */
export async function sendInteractiveButtons(toDigits, bodyText, lang = "fr") {
  const cleanBody = String(bodyText ?? "").trim();
  if (cleanBody.length > 1024) {
    return sendTextMessage(toDigits, cleanBody);
  }
  const buttons = localizedButtons(lang).map((btn) => ({
    type: "reply",
    reply: {
      id: btn.id,
      title: btn.title.slice(0, 20),
    },
  }));

  return postGraphMessage({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: toDigits,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: cleanBody },
      action: { buttons },
    },
  });
}

/**
 * Sends a read receipt for an incoming WhatsApp message (best-effort).
 */
export async function markAsRead(waMessageId) {
  if (!waMessageId) return;
  try {
    await postGraphMessage({
      messaging_product: "whatsapp",
      status: "read",
      message_id: waMessageId,
    });
  } catch (err) {
    console.warn("[WhatsApp] markAsRead skipped:", err.message);
  }
}
