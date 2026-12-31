import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { GoogleGenAI } from "@google/genai";

// =====================================================================
// 1. REGLAGES GENERAUX (modifiables à tout moment directement sur GitHub)
// =====================================================================

// "FR_ONLY"       = recherche uniquement sur vinted.fr (rapide ; inclut souvent déjà
//                   les vendeurs étrangers reliés à la France, prix affichés en EUR)
// "EUR_CONNECTES" = cœur de la zone euro relié à la France (fr, be, nl, es, it, pt, de, at, lu)
// "EUR_TOUS"      = tous les pays européens en zone euro listés ci-dessous
// "EUROPE_PLUS"   = ajoute aussi les pays européens hors euro (pl, cz, hu, ro, se, dk)
const COUNTRY_MODE = "EUR_CONNECTES";

// Limite de requêtes par exécution GitHub Actions pour limiter les blocages IP.
// Le script reprend automatiquement là où il s'est arrêté à l'exécution suivante.
const MAX_PAIRS_PER_RUN = 6;
const PAUSE_MS_BETWEEN_CALLS = 3500; // pause entre 2 requêtes (en millisecondes)
const MAX_ALERTS_PER_PAIR = 2;       // plafond d'alertes pour une même recherche/pays
const MAX_ALERTS_PER_RUN = 5;        // plafond global d'alertes Telegram par exécution

// =====================================================================
// 2. CATALOGUE DE RECHERCHES TRENDY (mots-clés internationaux)
// maxPriceEur    : plafond d'achat estimé en EUR (null = filtre uniquement par médiane)
// minDiscountPct : écart mini sous la médiane du lot (ex: 30 = -30 % minimum)
// Ces seuils sont des points de départ indicatifs à ajuster selon tes cibles.
// =====================================================================
const SEARCHES = [
  { query: "carhartt wip", maxPriceEur: 45, minDiscountPct: 30 },
  { query: "carhartt detroit", maxPriceEur: 95, minDiscountPct: 30 },
  { query: "ralph lauren zip", maxPriceEur: 35, minDiscountPct: 30 },
  { query: "patagonia fleece", maxPriceEur: 45, minDiscountPct: 30 },
  { query: "the north face nuptse", maxPriceEur: 110, minDiscountPct: 30 },
  { query: "salomon xt 6", maxPriceEur: 75, minDiscountPct: 30 },
  { query: "new balance 2002r", maxPriceEur: 55, minDiscountPct: 30 },
  { query: "adidas samba", maxPriceEur: 45, minDiscountPct: 25 },
  { query: "sezane", maxPriceEur: 55, minDiscountPct: 30 },
  { query: "sandro", maxPriceEur: 60, minDiscountPct: 30 },
  { query: "longchamp pliage", maxPriceEur: 45, minDiscountPct: 30 },
  { query: "ami paris", maxPriceEur: 85, minDiscountPct: 30 },
  { query: "levis 501 vintage", maxPriceEur: 30, minDiscountPct: 30 },
  { query: "nintendo 3ds", maxPriceEur: 85, minDiscountPct: 30 },
];

// =====================================================================
// 3. PAYS VINTED EUROPEENS (Royaume-Uni et États-Unis exclus)
// La disponibilité exacte de livraison vers la France dépend des liaisons
// actives sur Vinted : vérifie toujours le pays du vendeur avant d'acheter.
// =====================================================================
const COUNTRIES_META = {
  // Cœur zone euro généralement relié à la France
  fr: { label: "France", flag: "🇫🇷", domain: "fr", currency: "EUR", group: "EUR_CONNECTES" },
  be: { label: "Belgique", flag: "🇧🇪", domain: "be", currency: "EUR", group: "EUR_CONNECTES" },
  nl: { label: "Pays-Bas", flag: "🇳🇱", domain: "nl", currency: "EUR", group: "EUR_CONNECTES" },
  es: { label: "Espagne", flag: "🇪🇸", domain: "es", currency: "EUR", group: "EUR_CONNECTES" },
  it: { label: "Italie", flag: "🇮🇹", domain: "it", currency: "EUR", group: "EUR_CONNECTES" },
  pt: { label: "Portugal", flag: "🇵🇹", domain: "pt", currency: "EUR", group: "EUR_CONNECTES" },
  de: { label: "Allemagne", flag: "🇩🇪", domain: "de", currency: "EUR", group: "EUR_CONNECTES" },
  at: { label: "Autriche", flag: "🇦🇹", domain: "at", currency: "EUR", group: "EUR_CONNECTES" },
  lu: { label: "Luxembourg", flag: "🇱🇺", domain: "lu", currency: "EUR", group: "EUR_CONNECTES" },

  // Autres pays européens en zone euro (liaison vers la France à vérifier selon la période)
  ie: { label: "Irlande", flag: "🇮🇪", domain: "ie", currency: "EUR", group: "AUTRE_EUR" },
  fi: { label: "Finlande", flag: "🇫🇮", domain: "fi", currency: "EUR", group: "AUTRE_EUR" },
  lt: { label: "Lituanie", flag: "🇱🇹", domain: "lt", currency: "EUR", group: "AUTRE_EUR" },
  sk: { label: "Slovaquie", flag: "🇸🇰", domain: "sk", currency: "EUR", group: "AUTRE_EUR" },
  hr: { label: "Croatie", flag: "🇭🇷", domain: "hr", currency: "EUR", group: "AUTRE_EUR" },
  gr: { label: "Grèce", flag: "🇬🇷", domain: "gr", currency: "EUR", group: "AUTRE_EUR" },

  // Pays européens hors euro (utilisés uniquement si COUNTRY_MODE = "EUROPE_PLUS")
  pl: { label: "Pologne", flag: "🇵🇱", domain: "pl", currency: "PLN", group: "HORS_EUR" },
  cz: { label: "Tchéquie", flag: "🇨🇿", domain: "cz", currency: "CZK", group: "HORS_EUR" },
  hu: { label: "Hongrie", flag: "🇭🇺", domain: "hu", currency: "HUF", group: "HORS_EUR" },
  ro: { label: "Roumanie", flag: "🇷🇴", domain: "ro", currency: "RON", group: "HORS_EUR" },
  se: { label: "Suède", flag: "🇸🇪", domain: "se", currency: "SEK", group: "HORS_EUR" },
  dk: { label: "Danemark", flag: "🇩🇰", domain: "dk", currency: "DKK", group: "HORS_EUR" },
};

// Taux approximatifs vers EUR (utilisés uniquement si un pays hors euro est activé)
const APPROX_RATES_TO_EUR = {
  EUR: 1,
  PLN: 0.23,
  CZK: 0.04,
  HUF: 0.0025,
  RON: 0.2,
  SEK: 0.09,
  DKK: 0.13,
};

// =====================================================================
// 4. LOGIQUE DU ROBOT (inutile de modifier ci-dessous)
// =====================================================================
const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const SEEN_FILE = "seen.json";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadState() {
  if (!existsSync(SEEN_FILE)) return { seen: new Set(), cursor: 0 };
  try {
    const parsed = JSON.parse(readFileSync(SEEN_FILE, "utf8"));
    if (Array.isArray(parsed)) {
      return { seen: new Set(parsed.map(String)), cursor: 0 };
    }
    return {
      seen: new Set((parsed.seen ?? []).map(String)),
      cursor: Number.isInteger(parsed.cursor) && parsed.cursor >= 0 ? parsed.cursor : 0,
    };
  } catch {
    return { seen: new Set(), cursor: 0 };
  }
}

function saveState(seenSet, cursor) {
  const payload = {
    seen: [...seenSet].slice(-2000),
    cursor,
  };
  writeFileSync(SEEN_FILE, JSON.stringify(payload, null, 2));
}

function getActiveCountries() {
  return Object.entries(COUNTRIES_META)
    .filter(([code, meta]) => {
      if (COUNTRY_MODE === "FR_ONLY") return code === "fr";
      if (COUNTRY_MODE === "EUR_CONNECTES") return meta.group === "EUR_CONNECTES";
      if (COUNTRY_MODE === "EUR_TOUS") return meta.currency === "EUR";
      return true; // EUROPE_PLUS
    })
    .map(([code]) => code);
}

function buildPairs(searches, countries) {
  const pairs = [];
  for (const search of searches) {
    const list = search.countries ?? countries;
    for (const country of list) {
      if (!COUNTRIES_META[country]) continue;
      pairs.push({ search, country });
    }
  }
  return pairs;
}

function parseNumeric(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const cleaned = value.replace(/[^\d.,]/g, "");
    if (!cleaned) return null;
    const normalized =
      cleaned.includes(",") && cleaned.includes(".")
        ? cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")
          ? cleaned.replace(/\./g, "").replace(",", ".")
          : cleaned.replace(/,/g, "")
        : cleaned.replace(",", ".");
    const n = Number(normalized);
    return Number.isFinite(n) ? n : null;
  }
  if (value && typeof value === "object") {
    return parseNumeric(value.amount ?? value.value ?? value.total);
  }
  return null;
}

function extractPriceInfo(item, countryMeta) {
  const rawPrice = item.price ?? item.total_item_price;
  const amount = parseNumeric(rawPrice);
  if (amount === null || amount <= 0) {
    return { amount: null, currency: countryMeta.currency, eur: null };
  }
  const detectedCurrency = String(
    (rawPrice && typeof rawPrice === "object" && (rawPrice.currency_code ?? rawPrice.currency)) ||
      item.currency ||
      countryMeta.currency
  ).toUpperCase();
  const rate = APPROX_RATES_TO_EUR[detectedCurrency];
  const eur = rate ? Math.round(amount * rate * 100) / 100 : null;
  return { amount, currency: detectedCurrency, eur };
}

function calcMedian(values) {
  if (values.length < 5) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100
    : Math.round(sorted[mid] * 100) / 100;
}

async function sendTelegram(text) {
  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        disable_web_page_preview: false,
      }),
    }
  );
  if (!res.ok) {
    throw new Error(`Erreur Telegram ${res.status}: ${await res.text()}`);
  }
}

async function askGemini(itemText) {
  if (!GEMINI_API_KEY) return "";
  try {
    const ai = new GoogleGenAI({});
    const interaction = await ai.interactions.create({
      model: "gemini-3.5-flash-lite",
      input:
        "Tu es un assistant d'achat-revente Vinted Europe. En 2 à 3 phrases courtes en français : " +
        "(1) estime si la plus-value nette reste plausible après frais de port et protection acheteur, avec une fourchette de revente indicative en EUR ; " +
        "(2) signale les pièges probables à vérifier (contrefaçon, taille enfant, accessoire seul, défaut ou article non testable).\n" +
        itemText,
      store: false,
    });
    return interaction.output_text
      ? `\nAvis Gemini : ${interaction.output_text.trim()}`
      : "";
  } catch (err) {
    console.warn("Gemini ignoré:", err.message);
    return "";
  }
}

function fetchListings(query, country) {
  const raw = execFileSync(
    "npx",
    ["-y", "-p", "@googlarz/vinted-client", "vinted", "search", query, "--country", country],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30000,
    }
  );
  const trimmed = raw.trim();
  const starts = [trimmed.indexOf("{"), trimmed.indexOf("[")].filter((i) => i >= 0);
  if (starts.length === 0) {
    throw new Error(`Réponse non-JSON reçue pour ${country}: ${trimmed.slice(0, 120)}`);
  }
  const parsed = JSON.parse(trimmed.slice(Math.min(...starts)));
  return Array.isArray(parsed)
    ? parsed
    : parsed.items ?? parsed.results ?? parsed.listings ?? [];
}

async function main() {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) {
    throw new Error("Secrets TELEGRAM_BOT_TOKEN ou TELEGRAM_CHAT_ID manquants.");
  }

  const state = loadState();
  const countries = getActiveCountries();
  const allPairs = buildPairs(SEARCHES, countries);

  if (allPairs.length === 0) {
    throw new Error("Aucune combinaison recherche/pays active.");
  }

  const startIndex = state.cursor % allPairs.length;
  const batchSize = Math.min(MAX_PAIRS_PER_RUN, allPairs.length);
  const batch = Array.from(
    { length: batchSize },
    (_, offset) => allPairs[(startIndex + offset) % allPairs.length]
  );
  const nextCursor = (startIndex + batchSize) % allPairs.length;

  console.log(
    `Mode ${COUNTRY_MODE} : ${countries.length} pays, ${SEARCHES.length} recherches (${allPairs.length} paires). Lot ${startIndex + 1}..${startIndex + batchSize}.`
  );

  let totalSent = 0;
  let failedPairs = 0;
  let lastError = "";
  const skippedCountries = [];

  for (let i = 0; i < batch.length; i++) {
    const { search, country } = batch[i];
    const meta = COUNTRIES_META[country];

    if (i > 0) await sleep(PAUSE_MS_BETWEEN_CALLS);

    let items;
    try {
      items = fetchListings(search.query, country);
    } catch (err) {
      failedPairs++;
      lastError = `${country}/${search.query}: ${err.message}`;
      skippedCountries.push(`${country} (${search.query})`);
      console.error(`Échec [${country}] "${search.query}" :`, err.message);
      continue;
    }

    const eurPrices = items
      .map((item) => extractPriceInfo(item, meta).eur)
      .filter((p) => p !== null && p > 0);
    const medianEur = calcMedian(eurPrices);

    console.log(
      `[${country}] "${search.query}" : ${items.length} annonces, médiane ≈ ${
        medianEur !== null ? `${medianEur} €` : "indisponible"
      }`
    );

    let sentForPair = 0;

    for (const item of items) {
      const rawId = String(item.id ?? item.item_id ?? item.url ?? "");
      if (!rawId) continue;

      // Déduplication par identifiant d'annonce (évite les doublons entre pays reliés)
      const seenKey = rawId;
      if (state.seen.has(seenKey)) continue;

      const priceInfo = extractPriceInfo(item, meta);
      const discountPct =
        medianEur && medianEur > 0 && priceInfo.eur !== null
          ? Math.round(((medianEur - priceInfo.eur) / medianEur) * 100)
          : null;

      if (
        search.maxPriceEur !== null &&
        priceInfo.eur !== null &&
        priceInfo.eur > search.maxPriceEur
      ) {
        state.seen.add(seenKey);
        continue;
      }

      if (
        search.minDiscountPct !== null &&
        discountPct !== null &&
        discountPct < search.minDiscountPct
      ) {
        state.seen.add(seenKey);
        continue;
      }

      if (sentForPair >= MAX_ALERTS_PER_PAIR || totalSent >= MAX_ALERTS_PER_RUN) {
        state.seen.add(seenKey);
        continue;
      }

      const title = item.title ?? item.name ?? "Annonce Vinted";
      const url =
        item.url ?? (item.id ? `https://www.vinted.${meta.domain}/items/${item.id}` : "");
      const size = item.size_title ?? item.size ?? "";
      const brand = item.brand_title ?? item.brand ?? "";
      const status = item.status ?? item.condition ?? "";

      const priceLine =
        priceInfo.amount !== null
          ? priceInfo.currency === "EUR"
            ? `Prix affiché : ${priceInfo.amount} €`
            : `Prix affiché : ${priceInfo.amount} ${priceInfo.currency}${
                priceInfo.eur !== null ? ` (~${priceInfo.eur} € estimé)` : ""
              }`
          : null;

      const shippingNote =
        meta.group === "HORS_EUR"
          ? "Note : pays hors zone euro — vérifier la livraison vers la France et le taux réel."
          : meta.group === "AUTRE_EUR"
            ? "Note : vérifier que la livraison Vinted vers la France est active pour ce pays."
            : null;

      const summary = [
        `${meta.flag} ${meta.label} (${country.toUpperCase()}) · [${search.query}]`,
        title,
        priceLine,
        medianEur !== null
          ? `Médiane locale : ~${medianEur} €${
              discountPct !== null
                ? ` (${discountPct >= 0 ? "-" : "+"}${Math.abs(discountPct)} %)`
                : ""
            }`
          : null,
        brand ? `Marque : ${brand}` : null,
        size ? `Taille : ${size}` : null,
        status ? `État : ${status}` : null,
        shippingNote,
        url ? `Lien : ${url}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      const aiNote = await askGemini(summary);
      try {
        await sendTelegram(summary + aiNote);
        state.seen.add(seenKey);
        sentForPair++;
        totalSent++;
      } catch (err) {
        console.error("Erreur d'envoi Telegram :", err.message);
      }
    }
  }

  if (failedPairs === batch.length) {
    try {
      await sendTelegram(
        `Test Vinted Radar : les ${batch.length} requêtes ont échoué.\nDernière erreur : ${lastError.slice(0, 220)}`
      );
    } catch (err) {
      console.error("Impossible d'envoyer l'alerte d'erreur Telegram :", err.message);
    }
    return;
  }

  saveState(state.seen, nextCursor);
  console.log(
    `Terminé : ${totalSent} alerte(s) envoyée(s). ${
      skippedCountries.length ? `Pays/recherches ignorés : ${skippedCountries.join(", ")}` : ""
    }`
  );
}

main();
