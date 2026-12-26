import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_MARGIN_PERCENT = 40;
const DEFAULT_PRICE_ROUNDING = 10;
const DEFAULT_CART_TTL_DAYS = 30;
const DEFAULT_MODEL = "GigaChat-2-Max";
const DEFAULT_SCOPE = "GIGACHAT_API_PERS";
const DEFAULT_BASE_URL = "https://api.giga.chat/v1/";
const DEFAULT_AUTH_URL = "https://ngw.devices.sberbank.ru:9443/api/v2/oauth";

function fail(message) {
  throw new Error(`Конфигурация: ${message}`);
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max, fallback) {
  const n = numberOr(value, fallback);
  return Math.min(max, Math.max(min, n));
}

function readEnvFile(file) {
  const env = {};
  if (!existsSync(file)) return env;
  try {
    for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const i = line.indexOf("=");
      const key = line.slice(0, i).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let value = line.slice(i + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      env[key] = value;
    }
  } catch {
    return env;
  }
  return env;
}

/**
 * Загружает настройки из config.json (или CONFIG_FILE).
 * Переменные окружения SHOP_URL / SHOP_LOGIN / SHOP_PASSWORD имеют приоритет.
 *
 * Учётные данные ИИ-ассистента (GIGACHAT_CLIENT_ID / GIGACHAT_CLIENT_SECRET)
 * берутся из окружения, затем из ./.env, затем из ../resume/.env — тем самым
 * используется тот же провайдер и та же учётная запись, что и в ../resume.
 */
export function loadConfig(root) {
  const file = resolve(process.env.CONFIG_FILE || join(root, "config.json"));
  if (!existsSync(file)) {
    fail(`файл не найден: ${file}. Скопируйте config.json.example в config.json.`);
  }

  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    fail(`не удалось прочитать ${file}: ${err.message}`);
  }

  const localEnv = readEnvFile(join(root, ".env"));
  const resumeEnv = readEnvFile(resolve(root, "..", "resume", ".env"));
  const env = (key) => {
    for (const value of [process.env[key], localEnv[key], resumeEnv[key]]) {
      const text = String(value ?? "").trim();
      if (text) return text;
    }
    return "";
  };

  const shopRaw = raw?.shop || {};
  const shop = {
    url: String(process.env.SHOP_URL || shopRaw.url || "").trim().replace(/\/+$/, ""),
    login: String(process.env.SHOP_LOGIN || shopRaw.login || "").trim(),
    password: String(process.env.SHOP_PASSWORD ?? shopRaw.password ?? ""),
    name: String(shopRaw.name || "").trim(),
  };

  if (!/^https?:\/\//i.test(shop.url)) {
    fail("shop.url должен начинаться с http:// или https://");
  }
  if (!shop.login) fail("не задан shop.login (или переменная SHOP_LOGIN)");
  if (!shop.password) fail("не задан shop.password (или переменная SHOP_PASSWORD)");

  const marginRaw = process.env.MARGIN_PERCENT ?? raw?.storefront?.marginPercent;
  const marginPercent = numberOr(marginRaw, DEFAULT_MARGIN_PERCENT);
  if (marginPercent < 0 || marginPercent > 1000) {
    fail("storefront.marginPercent должен быть от 0 до 1000");
  }

  const roundingPercent = numberOr(raw?.storefront?.priceRounding, DEFAULT_PRICE_ROUNDING);
  const priceRounding = Math.max(1, Math.round(roundingPercent));

  const cartTtlRaw = numberOr(raw?.server?.cartTtlDays, DEFAULT_CART_TTL_DAYS);
  const cartTtlDays = Math.max(1, Math.round(cartTtlRaw));

  const assistantRaw = raw?.assistant && typeof raw.assistant === "object" ? raw.assistant : {};
  const clientId = env("GIGACHAT_CLIENT_ID");
  const clientSecret = env("GIGACHAT_CLIENT_SECRET");
  const assistantWanted = assistantRaw.enabled !== false;
  const assistantReason = !assistantWanted
    ? "отключён в config.json"
    : !clientId || !clientSecret
    ? "не заданы GIGACHAT_CLIENT_ID / GIGACHAT_CLIENT_SECRET (env, ./.env или ../resume/.env)"
    : "";

  const assistant = {
    enabled: assistantWanted && Boolean(clientId && clientSecret),
    reason: assistantReason,
    model: env("GIGACHAT_MODEL") || String(assistantRaw.model || DEFAULT_MODEL),
    temperature: clamp(process.env.GIGACHAT_TEMPERATURE ?? assistantRaw.temperature, 0, 2, 0.2),
    maxToolRounds: Math.round(clamp(assistantRaw.maxToolRounds, 1, 15, 15)),
    maxHistoryMessages: Math.round(clamp(assistantRaw.maxHistoryMessages, 2, 30, 12)),
    timeoutMs: Math.round(clamp(assistantRaw.timeoutMs, 10000, 180000, 60000)),
    rateLimitPerMinute: Math.round(clamp(assistantRaw.rateLimitPerMinute, 1, 120, 12)),
    allowInsecureTls: assistantRaw.allowInsecureTls !== false && process.env.GIGACHAT_STRICT_SSL !== "1",
    gigachat: {
      clientId,
      clientSecret,
      scope: env("GIGACHAT_SCOPE") || String(assistantRaw.scope || DEFAULT_SCOPE),
      baseUrl: env("GIGACHAT_BASE_URL") || String(assistantRaw.baseUrl || DEFAULT_BASE_URL),
      authUrl: env("GIGACHAT_AUTH_URL") || String(assistantRaw.authUrl || DEFAULT_AUTH_URL),
    },
  };

  const mcpToken = String(process.env.MCP_TOKEN ?? localEnv.MCP_TOKEN ?? raw?.mcp?.token ?? "").trim();

  const tadamRaw = raw?.tadam && typeof raw.tadam === "object" ? raw.tadam : {};
  const tadamBaseUrl = String(env("TADAM_BASE_URL") || tadamRaw.baseUrl || "https://back.tadam.ai")
    .trim()
    .replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(tadamBaseUrl)) {
    fail("tadam.baseUrl должен начинаться с http:// или https://");
  }
  const tadamToken = String(env("TADAM_TOKEN") || tadamRaw.token || "").trim();
  const tadamWorkerId = String(env("TADAM_WORKER_ID") || tadamRaw.workerId || "").trim();
  const tadamReason = !tadamToken
    ? "не задан TADAM_TOKEN (или tadam.token)"
    : !tadamWorkerId
    ? "не задан TADAM_WORKER_ID (или tadam.workerId)"
    : "";
  const tadam = {
    enabled: !tadamReason,
    reason: tadamReason,
    baseUrl: tadamBaseUrl,
    token: tadamToken,
    workerId: tadamWorkerId,
    timeoutMs: Math.round(clamp(env("TADAM_TIMEOUT_MS") ?? tadamRaw.timeoutMs, 5000, 120000, 60000)),
  };

  return {
    file,
    shop,
    storefront: { marginPercent, priceRounding },
    server: { cartTtlDays },
    assistant,
    mcp: { token: mcpToken },
    tadam,
  };
}
