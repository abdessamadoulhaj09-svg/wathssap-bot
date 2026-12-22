import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0952621085";
const DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID ||
  "ai-studio-android-youssrat-cfe182ec-fde7-4598-8108-2945381d98d7";
const PRIMARY_ADMIN_EMAIL = (
  process.env.PRIMARY_ADMIN_EMAIL || "abdessamadoulhaj09@gmail.com"
)
  .trim()
  .toLowerCase();

const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
  ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
  : undefined;

const app =
  getApps().length > 0
    ? getApps()[0]
    : serviceAccount
    ? initializeApp({ credential: cert(serviceAccount), projectId: PROJECT_ID })
    : initializeApp({ projectId: PROJECT_ID });
export const db = getFirestore(app, DATABASE_ID);
function sanitizeDocId(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}
let cachedAgencyUid = null;

function userDoc(uid) {
  return db.collection("users").document(uid);
}

/**
 * Resolves the agency owner's UID under /users/{uid}.
 * Uses AGENCY_UID env var when set, otherwise looks up the primary admin profile document.
 */
export async function resolveAgencyUid() {
  if (process.env.AGENCY_UID && process.env.AGENCY_UID.trim()) {
    return sanitizeDocId(process.env.AGENCY_UID.trim(), "agency");
  }
  if (cachedAgencyUid) return cachedAgencyUid;

  const snap = await db
    .collection("users")
    .where("email", "==", PRIMARY_ADMIN_EMAIL)
    .limit(1)
    .get();

  if (!snap.empty) {
    cachedAgencyUid = snap.docs[0].id;
    return cachedAgencyUid;
  }

  // Case-insensitive fallback if email was stored with uppercase letters
  const allUsers = await db.collection("users").limit(20).get();
  const match = allUsers.docs.find(
    (d) => String(d.get("email") || "").trim().toLowerCase() === PRIMARY_ADMIN_EMAIL
  );
  if (!match) {
    throw new Error(
      "Aucun espace agence /users/{uid} trouvé. Connectez-vous une fois dans l'app Android ou définissez AGENCY_UID."
    );
  }
  cachedAgencyUid = match.id;
  return cachedAgencyUid;
}

/**
 * Atomically marks a Meta message ID (wamid) as processed to block duplicate retries.
 * Returns true if this is the first time seeing the message; false if duplicate.
 */
export async function claimMessageId(uid, waMessageId) {
  const safeId = sanitizeDocId(waMessageId, "");
  if (!safeId) return true;
  const ref = userDoc(uid).collection("webhook_dedupe").document(safeId);
  try {
    await ref.create({
      waMessageId: safeId,
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  } catch (err) {
    // ALREADY_EXISTS (code 6 in gRPC)
    if (err?.code === 6 || /ALREADY_EXISTS/i.test(String(err?.message ?? ""))) {
      return false;
    }
    throw err;
  }
}

export async function getActiveTrips(uid) {
  const snap = await userDoc(uid).collection("trips").get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((t) => t.active !== false);
}

export async function getOrCreateConversationByPhone(uid, { phoneDisplay, phoneDocKey, profileName }) {
  const convId = `wa_${phoneDocKey}`;
  const ref = userDoc(uid).collection("conversations").document(convId);
  const snap = await ref.get();
  if (snap.exists) {
    return { id: snap.id, ref, ...snap.data() };
  }

  const initialName = String(profileName || "Client WhatsApp").trim().slice(0, 120) || "Client WhatsApp";
  const payload = {
    userId: uid,
    clientName: initialName,
    clientPhone: String(phoneDisplay).slice(0, 40),
    preferredLang: "fr",
    botActive: true,
    handoffRequested: false,
    handoffReason: "",
    optedOut: false,
    unreadCount: 0,
    lastMessagePreview: "Nouvelle conversation WhatsApp Cloud",
    lastClientMessageAt: FieldValue.serverTimestamp(),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  await ref.set(payload);
  return { id: convId, ref, ...payload };
}

export async function getRecentMessages(uid, conversationId, limitCount = 8) {
  const snap = await userDoc(uid)
    .collection("conversations")
    .document(conversationId)
    .collection("messages")
    .orderBy("createdAt", "desc")
    .limit(limitCount)
    .get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .reverse();
}

export async function appendMessageAndUpdateConv(
  uid,
  conversationId,
  {
    sender,
    body,
    kind = "TEXT",
    language = "fr",
    updateLastClientTime = false,
    handoffRequested = null,
    handoffReason = null,
    optedOut = null,
    botActive = null,
    preferredLang = null,
    incrementUnread = false,
  }
) {
  const convRef = userDoc(uid).collection("conversations").document(conversationId);
  const msgRef = convRef.collection("messages").document();
  const safeBody = String(body ?? "").slice(0, 4000);

  await msgRef.set({
    userId: uid,
    conversationId,
    sender,
    body: safeBody,
    kind,
    language: String(language ?? "fr").slice(0, 20),
    createdAt: FieldValue.serverTimestamp(),
  });

  const updates = {
    lastMessagePreview: safeBody.replace(/\n/g, " ").slice(0, 120),
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (updateLastClientTime) updates.lastClientMessageAt = FieldValue.serverTimestamp();
  if (handoffRequested !== null) updates.handoffRequested = Boolean(handoffRequested);
  if (handoffReason !== null) updates.handoffReason = String(handoffReason).slice(0, 400);
  if (optedOut !== null) updates.optedOut = Boolean(optedOut);
  if (botActive !== null) updates.botActive = Boolean(botActive);
  if (preferredLang !== null) updates.preferredLang = String(preferredLang).slice(0, 20);
  if (incrementUnread) updates.unreadCount = FieldValue.increment(1);

  await convRef.update(updates);
}

export async function upsertClient(uid, { fullName, phone, preferredLang = "fr", optedOut = false }) {
  const cleanName = String(fullName ?? "Client WhatsApp").trim().slice(0, 120) || "Client WhatsApp";
  const cleanPhone = String(phone ?? "").trim().slice(0, 40);
  if (cleanPhone.length < 6) return;

  const safeId = sanitizeDocId(cleanPhone.replace(/[^a-zA-Z0-9]/g, "_"), `client_${Date.now()}`);
  const ref = userDoc(uid).collection("clients").document(safeId);
  const snap = await ref.get();
  if (snap.exists) {
    await ref.update({
      fullName: cleanName,
      phone: cleanPhone,
      preferredLang,
      optedOut: Boolean(optedOut),
      consentLoi0908: true,
      updatedAt: FieldValue.serverTimestamp(),
    });
  } else {
    await ref.set({
      userId: uid,
      fullName: cleanName,
      phone: cleanPhone,
      email: "",
      preferredLang,
      optedOut: Boolean(optedOut),
      notes: "Contact WhatsApp Cloud API",
      consentLoi0908: true,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
}

/**
 * Always creates bookings in PENDING status; only a human confirms after verifying payment.
 */
export async function createPendingBooking(uid, { trip, clientName, clientPhone, seats, notes }) {
  const safeSeats = Math.max(1, Math.min(50, Math.floor(Number(seats) || 1)));
  if (Number(trip.remainingSeats ?? 0) < safeSeats) {
    return { ok: false, reason: "NO_SEATS" };
  }
  const unitPrice = Number(trip.priceDh ?? 0);
  const total = safeSeats * unitPrice;
  const cleanName = String(clientName).trim().slice(0, 120);
  const cleanPhone = String(clientPhone).trim().slice(0, 40);

  const ref = userDoc(uid).collection("bookings").document();
  await ref.set({
    userId: uid,
    tripId: trip.id,
    tripTitle: String(trip.title ?? "").slice(0, 160),
    clientName: cleanName,
    clientPhone: cleanPhone,
    seats: safeSeats,
    unitPriceDh: unitPrice,
    totalDh: total,
    depositPaidDh: 0,
    status: "PENDING",
    paymentRef: "",
    source: "WHATSAPP_CLOUD",
    notes: String(notes ?? "").slice(0, 1000),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  await upsertClient(uid, { fullName: cleanName, phone: cleanPhone, preferredLang: "fr", optedOut: false });
  await logAction(
    uid,
    "BOOKING_CREATED",
    `${cleanName} • ${trip.title ?? ""}`,
    `${safeSeats} place(s) • ${total} DH • Statut: EN ATTENTE (WHATSAPP_CLOUD)`
  );
  return { ok: true, id: ref.id };
}

export async function logAction(uid, action, target, details) {
  await userDoc(uid).collection("audit_logs").document().set({
    userId: uid,
    actorEmail: "whatsapp-webhook@youssratravel",
    actorRole: "SYSTEM",
    action: String(action).slice(0, 120),
    target: String(target).slice(0, 200),
    details: String(details).slice(0, 1000),
    createdAt: FieldValue.serverTimestamp(),
  });
}

export function isWithin24Hours(firestoreTimestamp) {
  if (!firestoreTimestamp) return true;
  const ms =
    typeof firestoreTimestamp.toMillis === "function"
      ? firestoreTimestamp.toMillis()
      : Number(firestoreTimestamp._seconds ?? 0) * 1000;
  if (!ms) return true;
  return Date.now() - ms <= 24 * 3600 * 1000;
}
