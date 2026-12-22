# Déploiement du serveur Webhook WhatsApp Cloud API — Youssra Travel

Ce dossier contient le serveur Node.js indépendant qui connecte le **numéro de test WhatsApp Business Cloud API (Meta)** à la **même base Firestore** et à la **même logique IA (Gemini)** que le mode simulation de l'application Android **Youssra Travel**.

> Aucun secret (`WHATSAPP_TOKEN`, `APP_SECRET`, `VERIFY_TOKEN`, `GEMINI_API_KEY`) ne doit être placé dans l'application Android ni écrit en dur dans ce code.

---

## Architecture

- `GET /health` — Vérification de disponibilité pour Cloud Run (n'expose aucun secret).
- `GET /webhook` — Validation initiale demandée par Meta (`hub.mode`, `hub.verify_token`, `hub.challenge`).
- `POST /webhook` — Réception des messages WhatsApp :
  - Vérifie la signature HMAC-SHA256 (`X-Hub-Signature-256`) avec `APP_SECRET` (comparaison en temps constant).
  - Ignore les doublons (`wamid`) via `users/{uid}/webhook_dedupe/{id}`.
  - Enregistre le message client dans `users/{uid}/conversations/wa_{telephone}/messages`.
  - Respecte la désinscription `STOP` (réactivation possible via `START`), le bouton de pause agent (`botActive = false`), et la fenêtre client de 24 h.
  - Appelle Gemini (`gemini-2.5-flash` avec repli automatique sur `gemini-2.5-flash-lite`) en utilisant **exclusivement** les voyages actifs de Firestore.
  - Crée les demandes de réservation en statut `PENDING` (source `WHATSAPP_CLOUD`) : seul un humain confirme après vérification du paiement.
  - Répond avec les 3 boutons interactifs WhatsApp (Programme / Réserver / Agent) en français, arabe ou darija.

---

## Où trouver vos 5 secrets ?

| Variable | Où la trouver |
|---|---|
| `WHATSAPP_TOKEN` | **Meta Developers** > Votre app > **WhatsApp** > **API Setup** > *Temporary access token* (valable 24 h pour les tests). Pour la production, créez un *System User* permanent dans Meta Business Manager. |
| `PHONE_NUMBER_ID` | **Meta Developers** > Votre app > **WhatsApp** > **API Setup** > *Phone number ID* (sous le numéro de test). |
| `APP_SECRET` | **Meta Developers** > Votre app > **Paramètres de l'app** > **Général** > **Clé secrète de l'app** (*App Secret*). |
| `VERIFY_TOKEN` | Une phrase secrète aléatoire que **vous choisissez** (ex. `openssl rand -hex 24`). Vous mettrez la même valeur dans Google Secret Manager et dans Meta Developers. |
| `GEMINI_API_KEY` | **Google AI Studio** (`aistudio.google.com`) > *Get API key* (liée à votre projet Google Cloud). |

---

## Déploiement étape par étape sur Google Cloud Run

### 1. Se connecter au bon projet Google Cloud

```bash
gcloud auth login
gcloud config set project gen-lang-client-0952621085
```

Activer les services nécessaires (une seule fois) :

```bash
gcloud services enable run.googleapis.com secretmanager.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
```

### 2. Enregistrer les secrets dans Google Secret Manager

Remplacez chaque `<VALEUR>` par votre vraie valeur :

```bash
printf '%s' '<VOTRE_WHATSAPP_TOKEN>'   | gcloud secrets create WHATSAPP_TOKEN --data-file=-
printf '%s' '<VOTRE_PHONE_NUMBER_ID>'  | gcloud secrets create PHONE_NUMBER_ID --data-file=-
printf '%s' '<VOTRE_APP_SECRET>'       | gcloud secrets create APP_SECRET --data-file=-
printf '%s' '<VOTRE_VERIFY_TOKEN>'     | gcloud secrets create VERIFY_TOKEN --data-file=-
printf '%s' '<VOTRE_GEMINI_API_KEY>'   | gcloud secrets create GEMINI_API_KEY --data-file=-
```

> Pour mettre à jour un secret plus tard (par exemple le jeton temporaire de test expiré après 24 h) :
> ```bash
> printf '%s' '<NOUVEAU_TOKEN>' | gcloud secrets versions add WHATSAPP_TOKEN --data-file=-
> ```

### 3. Autoriser Cloud Run à lire les secrets et Firestore

Récupérez le numéro du projet puis accordez les droits au compte de service Compute par défaut :

```bash
PROJECT_NUMBER=$(gcloud projects describe gen-lang-client-0952621085 --format='value(projectNumber)')
SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

for SECRET in WHATSAPP_TOKEN PHONE_NUMBER_ID APP_SECRET VERIFY_TOKEN GEMINI_API_KEY; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:${SA}" \
    --role="roles/secretmanager.secretAccessor"
done

gcloud projects add-iam-policy-binding gen-lang-client-0952621085 \
  --member="serviceAccount:${SA}" \
  --role="roles/datastore.user"
```

### 4. Déployer le serveur sur Cloud Run

Placez-vous dans le dossier `webhook-server`, puis lancez :

```bash
gcloud run deploy youssra-whatsapp-webhook \
  --source . \
  --region europe-west1 \
  --allow-unauthenticated \
  --set-env-vars FIREBASE_PROJECT_ID=gen-lang-client-0952621085,FIRESTORE_DATABASE_ID=ai-studio-android-youssrat-cfe182ec-fde7-4598-8108-2945381d98d7,PRIMARY_ADMIN_EMAIL=abdessamadoulhaj09@gmail.com \
  --set-secrets WHATSAPP_TOKEN=WHATSAPP_TOKEN:latest,PHONE_NUMBER_ID=PHONE_NUMBER_ID:latest,APP_SECRET=APP_SECRET:latest,VERIFY_TOKEN=VERIFY_TOKEN:latest,GEMINI_API_KEY=GEMINI_API_KEY:latest
```

*Note :* `--allow-unauthenticated` est obligatoire pour que Meta puisse appeler `POST /webhook`. La sécurité est assurée par la vérification stricte de `VERIFY_TOKEN` et de la signature HMAC-SHA256 (`APP_SECRET`).

À la fin, Cloud Run affiche une URL HTTPS de la forme :
```
https://youssra-whatsapp-webhook-xxxxx-ew.a.run.app
```

Testez la santé du serveur dans votre navigateur :
```
https://youssra-whatsapp-webhook-xxxxx-ew.a.run.app/health
```
Vous devez voir : `{"ok":true,"service":"youssra-travel-whatsapp-webhook"}`.

---

## Connecter Meta Developers (numéro de test)

1. Allez dans **Meta Developers** > Votre app > **WhatsApp** > **Configuration**.
2. Cliquez sur **Modifier** dans la section **Webhook** :
   - **URL de rappel** (*Callback URL*) : `https://<VOTRE_URL_CLOUD_RUN>/webhook`
   - **Jeton de vérification** (*Verify token*) : la valeur exacte de `VERIFY_TOKEN`.
3. Cliquez sur **Vérifier et enregistrer**.
4. Dans **Champs de webhook** (*Webhook fields*), cliquez sur **Gérer** puis abonnez-vous à **`messages`**.
5. Dans **API Setup** > *To* (*Manage phone number list*), ajoutez votre numéro de téléphone personnel (ex. `+2126...`) et validez le code SMS.
6. Envoyez un message WhatsApp vers le **numéro de test Meta** (en français, arabe ou darija).

---

## Vérifier dans l'application Android

- Ouvrez l'onglet **WhatsApp** : la conversation apparaît en direct (`wa_{numero}`).
- Vous pouvez couper l'IA sur une conversation (`botActive`) pour reprendre la main manuellement.
- Testez `STOP` (désinscription), `START` (réabonnement), `Parler à un agent` (transfert + alerte) et une demande de réservation (onglet **Réservations** > statut **En attente** + badge **WhatsApp IA**).

---

## Passage en production (rappel)

- Remplacez le jeton temporaire `WHATSAPP_TOKEN` par un **System User token permanent**.
- Ajoutez un **vrai numéro WhatsApp Business** vérifié (et un moyen de paiement Meta pour les conversations hors fenêtre de 24 h / modèles approuvés).
- Si vous ajoutez d'autres comptes admin, vous pouvez fixer explicitement `AGENCY_UID` dans les variables d'environnement Cloud Run pour verrouiller la cible Firestore.
