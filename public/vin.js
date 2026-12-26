const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const VIN_ALNUM_RE = /^[A-Z0-9]{17}$/;
const FRAME_RE = /^[A-Z0-9-]{5,20}$/;

const CYRILLIC_LOOKALIKES = {
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  У: "Y",
  Х: "X",
};

const VIN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
const VIN_TRANSLITERATION = {
  A: 1,
  B: 2,
  C: 3,
  D: 4,
  E: 5,
  F: 6,
  G: 7,
  H: 8,
  J: 1,
  K: 2,
  L: 3,
  M: 4,
  N: 5,
  P: 7,
  R: 9,
  S: 2,
  T: 3,
  U: 4,
  V: 5,
  W: 6,
  X: 7,
  Y: 8,
  Z: 9,
};

const OCR_FORCE = { I: "1", O: "0", Q: "0" };

// Пары символов, которые OCR стабильно путает (A/4, S/5, B/8, Z/2 и т.п.).
// Обе стороны допустимы в VIN, поэтому исправление принимается только когда
// контрольная сумма VIN после замены становится валидной.
const OCR_CONFUSABLES = {
  A: "4",
  4: "A",
  S: "5",
  5: "S",
  B: "8",
  8: "B",
  Z: "2",
  2: "Z",
};

export function normalizeVin(value) {
  let text = String(value ?? "").trim().toUpperCase();
  text = text.replace(/[АВЕКМНОРСТУХ]/g, (ch) => CYRILLIC_LOOKALIKES[ch] || ch);
  text = text.replace(/[‐‑‒–—―]/g, "-");
  return text.replace(/\s+/g, "").slice(0, 40);
}

export function vinKey(value) {
  return normalizeVin(value).replace(/[^A-Z0-9]/g, "");
}

export function vinChecksum(value) {
  const vin = normalizeVin(value);
  if (!VIN_RE.test(vin)) return { valid: false, expected: null, actual: vin[8] || null };
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    const ch = vin[i];
    const n = ch >= "0" && ch <= "9" ? Number(ch) : VIN_TRANSLITERATION[ch];
    if (!Number.isFinite(n)) return { valid: false, expected: null, actual: vin[8] || null };
    sum += n * VIN_WEIGHTS[i];
  }
  const rest = sum % 11;
  const expected = rest === 10 ? "X" : String(rest);
  return { valid: vin[8] === expected, expected, actual: vin[8] };
}

export function validateVehicleId(value) {
  const normalized = normalizeVin(value);
  if (!normalized) {
    return { ok: false, error: "Укажите VIN или Frame-номер" };
  }
  if (normalized.length > 20) {
    return { ok: false, error: "VIN или Frame-номер слишком длинный" };
  }
  if (!/^[A-Z0-9-]+$/.test(normalized)) {
    return { ok: false, error: "Допустимы латинские буквы, цифры и дефис" };
  }
  if (normalized.length === 17 && VIN_ALNUM_RE.test(normalized)) {
    if (/[IOQ]/.test(normalized)) {
      return {
        ok: false,
        error: "VIN не может содержать буквы I, O и Q — проверьте номер",
      };
    }
    if (VIN_RE.test(normalized)) {
      const checksum = vinChecksum(normalized);
      return {
        ok: true,
        value: normalized,
        kind: "vin",
        checksumValid: checksum.valid,
        warning: checksum.valid
          ? ""
          : "Контрольный символ VIN не совпадает — проверьте номер перед сохранением",
      };
    }
  }
  if (FRAME_RE.test(normalized)) {
    return {
      ok: true,
      value: normalized,
      kind: "frame",
      checksumValid: null,
      warning: "",
    };
  }
  if (normalized.length === 17 && /^[A-Z0-9]+$/.test(normalized)) {
    return { ok: false, error: "VIN должен содержать 17 символов без I, O и Q" };
  }
  return {
    ok: false,
    error: "VIN должен содержать 17 символов, Frame-номер — от 5 до 20",
  };
}

function mapOcrChars(text) {
  return String(text ?? "")
    .toUpperCase()
    .replace(/[АВЕКМНОРСТУХ]/g, (ch) => CYRILLIC_LOOKALIKES[ch] || ch);
}

function segmentCandidates(text) {
  const rawSegments = [];
  for (const line of mapOcrChars(text).split(/\r?\n+/)) {
    const re = /[A-Z0-9][A-Z0-9\s-]{13,}[A-Z0-9]/g;
    let match;
    while ((match = re.exec(line))) {
      const compact = match[0].replace(/[^A-Z0-9]/g, "");
      if (compact.length >= 17) rawSegments.push(compact);
    }
  }
  const bases = new Set();
  for (const compact of rawSegments) {
    if (compact.length === 17) bases.add(compact);
    else {
      const limit = Math.min(compact.length - 17, 240);
      for (let i = 0; i <= limit; i += 1) {
        bases.add(compact.slice(i, i + 17));
      }
    }
    if (bases.size >= 420) break;
  }
  return [...bases];
}

function forceOcrChars(windowText) {
  let out = "";
  for (const ch of windowText) out += OCR_FORCE[ch] || ch;
  return out;
}

// Перебирает односимвольные замены «похожих» символов в окне и оставляет только
// те варианты, которые проходят формат VIN и контрольную сумму.
function confusableVariants(rawWindow) {
  const base = forceOcrChars(rawWindow);
  const out = [{ vin: base, corrected: false }];
  if (!VIN_RE.test(base)) return out;
  // Если оригинал уже проходит контрольную сумму — не переписываем его «похожими» символами.
  if (vinChecksum(base).valid) return out;
  const chars = base.split("");
  for (let i = 0; i < chars.length; i += 1) {
    const alt = OCR_CONFUSABLES[chars[i]];
    if (alt === undefined) continue;
    const copy = chars.slice();
    copy[i] = alt;
    const variant = copy.join("");
    if (VIN_RE.test(variant) && vinChecksum(variant).valid) {
      out.push({ vin: variant, corrected: true });
    }
  }
  return out;
}

function makeCandidates(rawWindow, { bonus = 0 } = {}) {
  const out = [];
  for (const { vin, corrected } of confusableVariants(rawWindow)) {
    const letters = (vin.match(/[A-Z]/g) || []).length;
    const digits = (vin.match(/\d/g) || []).length;
    if (letters < 1 || digits < 2) continue;
    const checksum = vinChecksum(vin);
    let score = checksum.valid ? 100 : 0;
    score += 12;
    if (!/[IOQ]/.test(rawWindow)) score += 4;
    if (rawWindow === vin) score += 2;
    if (corrected) score += 6; // исправленная путаница предпочтительнее невалидного оригинала
    score += bonus;
    out.push({
      vin,
      kind: "vin",
      checksumValid: checksum.valid,
      score,
      distance: corrected ? 1 : 0,
    });
  }
  return out;
}

function nearVinLabel(text, index) {
  const around = String(text ?? "")
    .slice(Math.max(0, index - 60), index + 40)
    .toUpperCase();
  return /VIN|ИДЕНТИФИКАЦИОНН|FRAME|КУЗОВ/.test(around);
}

export function findVinCandidates(text) {
  const mapped = mapOcrChars(text);
  const exactTokens = [];
  const subTokenWindows = [];
  const seenExact = new Set();
  const seenSub = new Set();
  const tokenRe = /[A-Z0-9]+/g;
  let match;
  while ((match = tokenRe.exec(mapped))) {
    const token = match[0];
    if (token.length === 17) {
      const bonus = nearVinLabel(text, match.index) ? 70 : 40;
      for (const entry of makeCandidates(token, { bonus })) {
        if (!seenExact.has(entry.vin)) {
          seenExact.add(entry.vin);
          exactTokens.push(entry);
        }
      }
    } else if (token.length > 17 && token.length <= 40) {
      for (let i = 0; i <= token.length - 17; i += 1) {
        for (const entry of makeCandidates(token.slice(i, i + 17), { bonus: 10 })) {
          if (!seenSub.has(entry.vin)) {
            seenSub.add(entry.vin);
            subTokenWindows.push(entry);
          }
        }
      }
    }
  }

  if (exactTokens.length) {
    const validExact = exactTokens
      .filter((item) => item.checksumValid)
      .sort((a, b) => b.score - a.score || a.vin.localeCompare(b.vin));
    const pool = validExact.length ? validExact : exactTokens;
    return pool
      .sort((a, b) => b.score - a.score || a.vin.localeCompare(b.vin))
      .slice(0, 5);
  }

  const windowEntries = [...subTokenWindows];
  const seenWindows = new Set(windowEntries.map((item) => item.vin));
  for (const rawWindow of segmentCandidates(text)) {
    for (const entry of makeCandidates(rawWindow)) {
      if (seenWindows.has(entry.vin)) continue;
      seenWindows.add(entry.vin);
      windowEntries.push(entry);
    }
  }

  const validWindows = windowEntries
    .filter((item) => item.checksumValid)
    .sort((a, b) => b.score - a.score || a.vin.localeCompare(b.vin));
  const pool = validWindows.length ? validWindows : windowEntries;
  return pool
    .sort((a, b) => b.score - a.score || a.vin.localeCompare(b.vin))
    .slice(0, 5);
}
