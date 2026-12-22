const PRIMARY_TIMEOUT_MS = 10_000;
const FALLBACK_TIMEOUT_MS = 7_000;

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    reply: {
      type: "STRING",
      description:
        "Réponse courte, polie et naturelle dans la langue exacte du client (darija arabe/latine, arabe ou français).",
    },
    detectedLang: {
      type: "STRING",
      enum: ["fr", "ar", "darija"],
      description: "Langue détectée du message client.",
    },
    handoffRequested: {
      type: "BOOLEAN",
      description:
        "true si le client demande un humain, fait une réclamation, ou pose une question dont l'information n'est PAS dans le catalogue.",
    },
    handoffReason: {
      type: "STRING",
      description: "Raison courte du transfert si handoffRequested=true, sinon chaîne vide.",
    },
    optOutStop: {
      type: "BOOLEAN",
      description: "true si le client écrit STOP ou demande d'arrêter les messages.",
    },
    bookingReady: {
      type: "BOOLEAN",
      description:
        "true UNIQUEMENT si le client a fourni son nom complet, son téléphone, le nombre de personnes ET le voyage choisi.",
    },
    bookingName: {
      type: "STRING",
      description: "Nom complet du client si fourni.",
    },
    bookingPhone: {
      type: "STRING",
      description: "Numéro de téléphone si fourni.",
    },
    bookingSeats: {
      type: "INTEGER",
      description: "Nombre de personnes si fourni (sinon 0).",
    },
    bookingTripId: {
      type: "STRING",
      description: "ID exact du voyage choisi depuis le catalogue (sinon chaîne vide).",
    },
  },
  required: [
    "reply",
    "detectedLang",
    "handoffRequested",
    "handoffReason",
    "optOutStop",
    "bookingReady",
    "bookingName",
    "bookingPhone",
    "bookingSeats",
    "bookingTripId",
  ],
};

/**
 * Mirrors WhatsAppAiEngine.kt buildCatalogContext() verbatim.
 */
function buildCatalogContext(trips) {
  const activeTrips = (trips ?? []).filter((t) => t.active !== false);
  if (activeTrips.length === 0) return "AUCUN VOYAGE ENREGISTRÉ.";
  return activeTrips
    .map((t) =>
      [
        `- ID: ${t.id}`,
        `- Titre FR: ${t.title ?? ""}`,
        `- Titre AR: ${t.titleAr ?? ""}`,
        `- Destination: ${t.destination ?? ""}`,
        `- Départ: ${t.departureCity ?? "Oujda"}`,
        `- Dates: du ${t.startDate ?? ""} au ${t.endDate ?? ""}`,
        `- Prix: ${t.priceDh ?? 0} DH / personne`,
        `- Acompte: ${
          Number(t.depositDh) > 0
            ? `${t.depositDh} DH`
            : "NON RENSEIGNÉ (à confirmer par un agent)"
        }`,
        `- Places restantes: ${t.remainingSeats ?? 0} / ${t.totalSeats ?? 0}`,
        `- Inclus: ${t.included ?? ""}`,
        `- Non inclus: ${t.excluded ?? ""}`,
        `- Programme: ${t.program ?? ""}`,
        `- Conditions d'annulation: ${t.conditions ?? ""}`,
      ].join("\n")
    )
    .join("\n\n");
}

function buildSystemPrompt(catalog) {
  return [
    'Tu es l\'assistant WhatsApp officiel de l\'agence de voyages organisés "Youssra Travel" située à Oujda, Maroc.',
    "RÈGLES STRICTES :",
    "1. Réponds UNIQUEMENT avec les informations présentes dans le CATALOGUE ci-dessous.",
    '2. N\'INVENTE JAMAIS un prix, une date, un hôtel, un acompte ou une disponibilité. Si une info manque ou est marquée "NON RENSEIGNÉ", dis-le poliment et mets handoffRequested=true.',
    "3. Réponds dans la LANGUE EXACTE du client : darija marocaine (en lettres arabes ou latines selon le client), arabe standard, ou français. Ton poli, chaleureux et COURT (maximum 4 lignes).",
    "4. Si le client fait une réclamation, veut parler à une personne, ou demande quelque chose hors catalogue : mets handoffRequested=true et handoffReason avec le motif.",
    "5. Pour réserver, collecte progressivement : nom complet, numéro de téléphone, nombre de personnes, et voyage choisi. NE CONFIRME JAMAIS le paiement : précise qu'un agent humain confirmera après vérification du paiement.",
    "6. Si le client écrit STOP / arrêter / توقف, mets optOutStop=true.",
    "",
    "CATALOGUE OFFICIEL :",
    catalog,
  ].join("\n");
}

async function callGeminiModel({ apiKey, modelName, systemPrompt, prompt, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    modelName
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
          maxOutputTokens: 1024,
        },
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const err = new Error(`Gemini HTTP ${res.status}`);
      err.status = res.status;
      err.details = errText.slice(0, 300);
      throw err;
    }

    const data = await res.json();
    const text =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join("") ?? "";
    if (!text.trim()) throw new Error("Empty Gemini response");
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function isTransientFailure(err) {
  if (err?.name === "AbortError") return true;
  const s = Number(err?.status ?? 0);
  return s === 429 || s === 503 || s === 504 || s >= 500;
}

/**
 * Generates a structured reply identical in behavior to Android's WhatsAppAiEngine.kt.
 */
export async function generateReply({ clientMessage, trips, history, defaultLang = "fr" }) {
  const normalized = String(clientMessage ?? "").trim().toUpperCase();
  if (normalized === "STOP" || normalized === "ARRETER" || normalized === "ARRÊTER" || normalized === "توقف") {
    const replyText =
      defaultLang === "ar"
        ? "تم تسجيل طلبكم. لن تتلقوا بعد الآن رسائل آلية من يسرى ترافل. مرحباً بكم في أي وقت."
        : defaultLang === "darija"
        ? "Safi, 7besna les messages automatiques men Youssra Travel. Marhba bik f ay waqt."
        : "C'est noté. Vous êtes désinscrit des messages automatiques de Youssra Travel. À bientôt !";
    return {
      replyText,
      detectedLang: defaultLang,
      handoffRequested: false,
      handoffReason: "",
      optOutStop: true,
      bookingDraft: null,
    };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY manquant côté serveur.");
  }

  const primaryModel = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const fallbackModel = process.env.GEMINI_FALLBACK_MODEL || "gemini-2.5-flash-lite";
  const catalog = buildCatalogContext(trips);
  const systemPrompt = buildSystemPrompt(catalog);
  const historySummary = (history ?? [])
    .slice(-8)
    .map((m) => `${m.sender}: ${m.body}`)
    .join("\n");

  const prompt = [
    "Historique récent :",
    historySummary || "(début de conversation)",
    "",
    "Nouveau message du client :",
    String(clientMessage ?? "").slice(0, 2000),
  ].join("\n");

  let rawJson;
  try {
    rawJson = await callGeminiModel({
      apiKey,
      modelName: primaryModel,
      systemPrompt,
      prompt,
      timeoutMs: PRIMARY_TIMEOUT_MS,
    });
  } catch (err) {
    if (!isTransientFailure(err)) throw err;
    console.warn(`[AI] Primary ${primaryModel} failed (${err.status ?? err.name}), falling back to ${fallbackModel}`);
    rawJson = await callGeminiModel({
      apiKey,
      modelName: fallbackModel,
      systemPrompt,
      prompt,
      timeoutMs: FALLBACK_TIMEOUT_MS,
    });
  }

  const parsed = JSON.parse(rawJson);
  const detectedLang = ["fr", "ar", "darija"].includes(parsed.detectedLang)
    ? parsed.detectedLang
    : defaultLang;
  const bookingReady = parsed.bookingReady === true;
  const bookingName = typeof parsed.bookingName === "string" ? parsed.bookingName.trim() : "";
  const bookingPhone = typeof parsed.bookingPhone === "string" ? parsed.bookingPhone.trim() : "";
  const bookingSeats = Number.isFinite(Number(parsed.bookingSeats)) ? Math.floor(Number(parsed.bookingSeats)) : 0;
  const bookingTripId = typeof parsed.bookingTripId === "string" ? parsed.bookingTripId.trim() : "";

  const matchedTrip = (trips ?? []).find((t) => t.id === bookingTripId && t.active !== false);
  const bookingDraft =
    bookingReady &&
    bookingName.length >= 2 &&
    bookingPhone.length >= 6 &&
    bookingSeats >= 1 &&
    matchedTrip
      ? {
          clientName: bookingName,
          clientPhone: bookingPhone,
          seats: Math.min(bookingSeats, 50),
          tripId: matchedTrip.id,
        }
      : null;

  return {
    replyText:
      (typeof parsed.reply === "string" && parsed.reply.trim()) ||
      "Un agent Youssra Travel va vous répondre.",
    detectedLang,
    handoffRequested: parsed.handoffRequested === true,
    handoffReason:
      typeof parsed.handoffReason === "string" ? parsed.handoffReason.trim().slice(0, 400) : "",
    optOutStop: parsed.optOutStop === true,
    bookingDraft,
  };
}
