import express from "express";
import { verifyWebhookToken, verifyMetaSignature, normalizePhone } from "./security.js";
import { generateReply } from "./ai.js";
import {
  resolveAgencyUid,
  claimMessageId,
  getActiveTrips,
  getOrCreateConversationByPhone,
  getRecentMessages,
  appendMessageAndUpdateConv,
  upsertClient,
  createPendingBooking,
  logAction,
} from "./firestore.js";
import { sendTextMessage, sendInteractiveButtons, markAsRead } from "./whatsapp.js";

const app = express();
const PORT = Number(process.env.PORT || 8080);

// Capture raw bytes strictly for Meta HMAC-SHA256 signature verification.
app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, service: "youssra-travel-whatsapp-webhook" });
});

/**
 * Meta Webhook Verification Handshake (GET /webhook)
 */
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && verifyWebhookToken(token, process.env.VERIFY_TOKEN)) {
    return res.status(200).type("text/plain").send(String(challenge ?? ""));
  }
  return res.sendStatus(403);
});

function extractIncomingText(msg) {
  if (msg?.type === "text" && typeof msg?.text?.body === "string") {
    return msg.text.body.trim();
  }
  if (msg?.type === "interactive") {
    const title = msg?.interactive?.button_reply?.title || msg?.interactive?.list_reply?.title;
    if (typeof title === "string") return title.trim();
  }
  if (msg?.type === "button" && typeof msg?.button?.text === "string") {
    return msg.button.text.trim();
  }
  return "";
}

async function handleIncomingMessage({ msg, contact }) {
  const waMessageId = String(msg?.id ?? "");
  const phone = normalizePhone(msg?.from);
  if (!phone.digits) return;

  const incomingText = extractIncomingText(msg);
  if (!incomingText) {
    console.log(`[Webhook] Ignored non-text message type=${String(msg?.type ?? "unknown")}`);
    return;
  }

  const uid = await resolveAgencyUid();
  const isNew = await claimMessageId(uid, waMessageId);
  if (!isNew) {
    console.log(`[Webhook] Duplicate message ignored: ${waMessageId}`);
    return;
  }

  const profileName = contact?.profile?.name || phone.display;
  const conv = await getOrCreateConversationByPhone(uid, {
    phoneDisplay: phone.display,
    phoneDocKey: phone.docKey,
    profileName,
  });

  // Save incoming client message and refresh the 24h customer care window timestamp
  await appendMessageAndUpdateConv(uid, conv.id, {
    sender: "CLIENT",
    body: incomingText,
    kind: "TEXT",
    language: conv.preferredLang || "fr",
    updateLastClientTime: true,
    incrementUnread: true,
  });

  await markAsRead(waMessageId);

  const upper = incomingText.toUpperCase();
  if (conv.optedOut && upper === "START") {
    await appendMessageAndUpdateConv(uid, conv.id, {
      sender: "BOT",
      body:
        conv.preferredLang === "ar"
          ? "مرحباً بعودتكم إلى يسرى ترافل! تم تفعيل الردود الآلية مجدداً."
          : "Re-bonjour ! Vous êtes de nouveau abonné aux réponses automatiques de Youssra Travel.",
      kind: "SYSTEM",
      language: conv.preferredLang || "fr",
      optedOut: false,
      botActive: true,
    });
    await upsertClient(uid, {
      fullName: conv.clientName || profileName,
      phone: phone.display,
      preferredLang: conv.preferredLang || "fr",
      optedOut: false,
    });
    await sendInteractiveButtons(
      phone.digits,
      conv.preferredLang === "ar"
        ? "مرحباً بعودتكم إلى يسرى ترافل! كيف يمكننا مساعدتكم؟"
        : "Re-bonjour chez Youssra Travel ! Comment puis-je vous aider ?",
      conv.preferredLang || "fr"
    );
    return;
  }

  if (conv.optedOut) {
    return;
  }

  if (conv.botActive === false) {
    console.log(`[Webhook] Bot paused for ${conv.id}; waiting for human agent reply.`);
    return;
  }

  const [trips, history] = await Promise.all([
    getActiveTrips(uid),
    getRecentMessages(uid, conv.id, 8),
  ]);

  let result;
  try {
    result = await generateReply({
      clientMessage: incomingText,
      trips,
      history,
      defaultLang: conv.preferredLang || "fr",
    });
  } catch (err) {
    console.error("[Webhook] Gemini error:", err.message);
    const fallbackText =
      conv.preferredLang === "ar"
        ? "عذراً، واجه المساعد الذكي مشكلاً مؤقتاً. سيتواصل معكم موظف من يسرى ترافل قريباً."
        : "Désolé, notre assistant rencontre un souci temporaire. Un agent Youssra Travel va vous répondre rapidement.";
    await appendMessageAndUpdateConv(uid, conv.id, {
      sender: "BOT",
      body: `⚠️ Erreur IA : ${err.message}`,
      kind: "SYSTEM",
      language: conv.preferredLang || "fr",
      handoffRequested: true,
      handoffReason: "Erreur temporaire Gemini côté webhook",
      botActive: false,
    });
    await sendTextMessage(phone.digits, fallbackText);
    return;
  }

  const msgKind = result.handoffRequested
    ? "HANDOFF"
    : result.optOutStop
    ? "SYSTEM"
    : "TEXT";

  await appendMessageAndUpdateConv(uid, conv.id, {
    sender: "BOT",
    body: result.replyText,
    kind: msgKind,
    language: result.detectedLang,
    preferredLang: result.detectedLang,
    handoffRequested: result.handoffRequested ? true : null,
    handoffReason: result.handoffRequested
      ? result.handoffReason || "Demande client / info manquante"
      : null,
    optedOut: result.optOutStop ? true : null,
    botActive: result.handoffRequested || result.optOutStop ? false : null,
  });

  if (result.handoffRequested) {
    await logAction(
      uid,
      "WHATSAPP_HANDOFF",
      conv.clientName || profileName,
      result.handoffReason || "Transfert vers un agent"
    );
  }

  if (result.optOutStop) {
    await upsertClient(uid, {
      fullName: conv.clientName || profileName,
      phone: phone.display,
      preferredLang: result.detectedLang,
      optedOut: true,
    });
    await logAction(
      uid,
      "WHATSAPP_STOP",
      conv.clientName || profileName,
      "Désinscription STOP enregistrée (WhatsApp Cloud)"
    );
  }

  if (result.bookingDraft) {
    const trip = trips.find((t) => t.id === result.bookingDraft.tripId);
    if (trip) {
      await createPendingBooking(uid, {
        trip,
        clientName: result.bookingDraft.clientName,
        clientPhone: result.bookingDraft.clientPhone || phone.display,
        seats: result.bookingDraft.seats,
        notes: "Collecté automatiquement via WhatsApp Cloud API (à vérifier par un humain)",
      });
    }
  }

  // Send real reply through Meta WhatsApp Business Cloud API
  if (result.optOutStop || result.handoffRequested) {
    await sendTextMessage(phone.digits, result.replyText);
  } else {
    await sendInteractiveButtons(phone.digits, result.replyText, result.detectedLang);
  }
}

/**
 * Meta Incoming Events Webhook (POST /webhook)
 */
app.post("/webhook", async (req, res) => {
  const sig = req.get("X-Hub-Signature-256");
  if (!verifyMetaSignature(req.rawBody, sig, process.env.APP_SECRET)) {
    console.warn("[Webhook] Invalid or missing X-Hub-Signature-256");
    return res.sendStatus(403);
  }

  if (req.body?.object !== "whatsapp_business_account") {
    return res.sendStatus(200);
  }

  try {
    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value;
        if (!value || !Array.isArray(value.messages)) continue;
        const contacts = Array.isArray(value.contacts) ? value.contacts : [];
        for (const msg of value.messages) {
          const contact = contacts.find((c) => c?.wa_id === msg?.from) || contacts[0];
          await handleIncomingMessage({ msg, contact });
        }
      }
    }
    return res.sendStatus(200);
  } catch (err) {
    console.error("[Webhook] Processing failed:", err);
    return res.sendStatus(500);
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Youssra Travel WhatsApp webhook listening on :${PORT}`);
});
