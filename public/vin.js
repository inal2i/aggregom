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

// Известные WMI — первые три символа VIN (код производителя). Список неполный,
// он используется только для ранжирования кандидатов: неизвестный WMI не считается
// ошибкой, просто кандидату не добавляется бонус. Случайные окна из мусорного
// OCR-текста («URDBY4JD4MALLE708») почти никогда не начинаются с реального WMI.
const KNOWN_WMIS = new Set([
  // Toyota / Lexus
  "JTD", "JTE", "JTJ", "JTM", "JTK", "JTH", "SB1", "MR0", "4T1", "2T1", "5TD", "5TF",
  // Nissan
  "JN1", "JN6", "JN8", "JNK", "1N4", "5N1", "3N1",
  // Honda
  "JH4", "JHM", "JHL", "SHH", "SHS", "1HG", "2HK", "5FN", "5J6",
  // Mazda, Suzuki, Subaru, Mitsubishi, Isuzu
  "JM1", "JM3", "JMZ", "JS2", "JS3", "JF1", "JF2", "JMB", "JA3", "JA4", "4A3", "JAA",
  // Mercedes-Benz
  "WDB", "WDC", "WDD", "W1K", "W1N", "4JG",
  // BMW, Audi, Porsche, VW, Opel, Smart
  "WBA", "WBS", "4US", "5UX", "WAU", "WP0", "WP1", "WVW", "3VW", "W0L", "W0V", "WME",
  // Renault, Peugeot, Citroën, Dacia
  "VF1", "VF3", "VF6", "VF7", "UU1",
  // Fiat, Alfa Romeo, Maserati, Ferrari, Lancia
  "ZFA", "ZAR", "ZAM", "ZFF", "ZLA",
  // Jaguar, Land Rover, Bentley
  "SAJ", "SAL", "SCB",
  // Volvo, Saab
  "YV1", "YV3", "YV4", "YS3",
  // Škoda, Seat
  "TMB", "VSS",
  // Hyundai, Kia
  "KMH", "KM8", "KNA", "KND", "5NP", "TMA", "U5Y",
  // Ford, GM, Chrysler / Jeep, Tesla
  "1FA", "1FB", "1FC", "1FD", "1FM", "1FT", "2FM", "2FT",
  "1G1", "1G2", "1G3", "1G4", "1G6", "1GC", "1GD", "1GT", "2G1",
  "1C4", "1C6", "3C4", "3C6", "2C3", "1J4", "5YJ",
  // Прочие распространённые
  "LFV", "LSG", "LGB", "9BW",
]);

// Пары символов, которые OCR стабильно путает (A/4, S/5, B/8, Z/2, G/6, D/0, L/1, T/7).
// Обе стороны допустимы в VIN, поэтому исправление принимается только когда
// контрольная сумма VIN после замены становится валидной. У части символов
// несколько «двойников» (E читается как F или 6, S — как 5 или 8, 8 — как B или S).
const OCR_CONFUSABLES = {
  A: ["4"],
  4: ["A"],
  B: ["8"],
  8: ["B", "S"],
  S: ["5", "8"],
  5: ["S"],
  Z: ["2"],
  2: ["Z"],
  G: ["6"],
  6: ["G", "E"],
  D: ["0"],
  0: ["D"],
  L: ["1"],
  1: ["L"],
  T: ["7"],
  7: ["T"],
  E: ["F", "6"],
  F: ["E"],
};

const VIN_LABEL_RE = /VIN|ИДЕНТИФИКАЦ|НОМЕР\s+КУЗОВА|КУЗОВНОЙ/i;
const FRAME_LABEL_RE = /FRAME|КУЗОВ|ШАССИ|РАМА|НОМЕР\s+КУЗОВА/i;
// Заголовки бланков («СВИДЕТЕЛЬСТВО О РЕГИСТРАЦИИ ТС», «CERTIFICAT D'IMMATRICULATION»,
// «РОССИЙСКАЯ ФЕДЕРАЦИЯ») порождают окна, похожие на VIN, у которых замена двух
// «путаных» символов случайно проходит контрольную сумму. Такие строки не считаем
// носителями номера.
const DOC_TITLE_RE =
  /CERTIFICAT|IMMATRIC|REGISTRATION|СВИДЕТЕЛЬСТВ|РЕГИСТРАЦ|РОССИЙСК|ФЕДЕРАЦ/;

export function isDocTitleLine(text) {
  return DOC_TITLE_RE.test(String(text ?? ""));
}
const VIN_TOKEN_WINDOW_LIMIT = 80;

export function normalizeVin(value) {
  let text = String(value ?? "").trim().toUpperCase();
  text = text.replace(/[АВЕКМНОРСТУХ]/g, (ch) => CYRILLIC_LOOKALIKES[ch] || ch);
  text = text.replace(/[‐‑‒–—―]/g, "-");
  return text.replace(/\s+/g, "").slice(0, 40);
}

export function vinKey(value) {
  return normalizeVin(value).replace(/[^A-Z0-9]/g, "");
}

export function isKnownWmi(value) {
  return KNOWN_WMIS.has(vinKey(value).slice(0, 3));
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
    .replace(/[АВЕКМНОРСТУХ]/g, (ch) => CYRILLIC_LOOKALIKES[ch] || ch)
    .replace(/[‐‑‒–—―]/g, "-");
}

function forceOcrChars(windowText) {
  let out = "";
  for (const ch of windowText) out += OCR_FORCE[ch] || ch;
  return out;
}

// Цифровые «двойники» букв — для структурной нормализации серийной части:
// у легковых VIN позиции 12–17 почти всегда цифровые, поэтому буква там —
// почти наверняка ошибка OCR.
function digitAlternates(ch) {
  return (OCR_CONFUSABLES[ch] || []).filter((a) => a >= "0" && a <= "9");
}

// Перебирает одно- и двухсимвольные замены «похожих» символов в окне (у символа
// может быть несколько двойников) и оставляет только те варианты, которые
// проходят формат VIN и контрольную сумму.
function confusableVariants(rawWindow, deletions = 0) {
  const base = forceOcrChars(rawWindow);
  const out = [{ vin: base, corrected: false, distance: deletions }];
  if (!VIN_RE.test(base)) return out;
  // Если оригинал уже проходит контрольную сумму — не переписываем его «похожими» символами.
  if (vinChecksum(base).valid) return out;

  const positions = [];
  for (let i = 0; i < base.length; i += 1) {
    if (OCR_CONFUSABLES[base[i]] !== undefined) positions.push(i);
  }
  const seen = new Set([base]);
  const tryChanges = (changes) => {
    const chars = base.split("");
    for (const [index, alternate] of changes) chars[index] = alternate;
    const variant = chars.join("");
    if (seen.has(variant) || !VIN_RE.test(variant) || !vinChecksum(variant).valid) return;
    seen.add(variant);
    out.push({ vin: variant, corrected: true, distance: changes.length + deletions });
  };

  for (const i of positions) {
    for (const alternate of OCR_CONFUSABLES[base[i]]) {
      tryChanges([[i, alternate]]);
    }
  }
  // Две путаницы подряд встречаются достаточно часто (например, 1/L и 0/D),
  // но полный перебор троек уже даёт слишком много ложных checksum-кандидатов.
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = i + 1; j < positions.length; j += 1) {
      for (const a of OCR_CONFUSABLES[base[positions[i]]]) {
        for (const b of OCR_CONFUSABLES[base[positions[j]]]) {
          tryChanges([[positions[i], a], [positions[j], b]]);
        }
      }
    }
  }
  return out;
}

// Структурная нормализация: в серийной части (позиции 12–17) буквы-двойники
// переводим в цифры и оставляем варианты, прошедшие контрольную сумму.
// Такой детерминированный проход находит номер, когда «свободный» перебор
// замен не дотягивается (например, вставка лишнего символа + две путаницы).
function serialVariants(rawWindow, deletions = 0) {
  const base = forceOcrChars(rawWindow);
  if (!VIN_RE.test(base) || vinChecksum(base).valid) return [];
  const seen = new Set([base]);
  const serialStart = 11;
  const options = [];
  for (let i = serialStart; i < base.length; i += 1) {
    const alts = digitAlternates(base[i]);
    options.push(alts.length ? alts : [base[i]]);
  }
  const out = [];
  const total = options.reduce((acc, list) => acc * list.length, 1);
  if (total > 64) return out;
  for (let mask = 1; mask < total; mask += 1) {
    let rest = mask;
    const chars = base.split("");
    let changed = 0;
    for (let i = options.length - 1; i >= 0; i -= 1) {
      const list = options[i];
      const pick = rest % list.length;
      rest = Math.floor(rest / list.length);
      if (list[pick] !== base[serialStart + i]) {
        chars[serialStart + i] = list[pick];
        changed += 1;
      }
    }
    const variant = chars.join("");
    if (seen.has(variant) || !changed || !vinChecksum(variant).valid) continue;
    seen.add(variant);
    out.push({ vin: variant, corrected: true, distance: changed + deletions });
  }
  return out;
}

function variantsOf(rawWindow, deletions) {
  const map = new Map();
  for (const entry of [...confusableVariants(rawWindow, deletions), ...serialVariants(rawWindow, deletions)]) {
    const prev = map.get(entry.vin);
    if (!prev || entry.distance < prev.distance) map.set(entry.vin, entry);
  }
  return [...map.values()];
}

function confidenceBonus(confidence) {
  const value = Number(confidence);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(Math.max(0, Math.min(100, value)) * 0.12);
}

function makeVinCandidates(rawWindow, { bonus = 0, confidence = 0, deletions = 0 } = {}) {
  const out = [];
  const original = String(rawWindow ?? "");
  for (const { vin, corrected, distance } of variantsOf(original, deletions)) {
    const letters = (vin.match(/[A-Z]/g) || []).length;
    const digits = (vin.match(/\d/g) || []).length;
    if (letters < 1 || digits < 2) continue;
    const checksum = vinChecksum(vin);
    let score = checksum.valid ? 100 : 0;
    score += 60 + bonus + confidenceBonus(confidence);
    // Вставленные OCR-ом лишние символы: чем больше удалений, тем менее
    // достоверно чтение (двойная вставка — почти всегда двойная ошибка).
    if (deletions === 1) score -= 8;
    else if (deletions >= 2) score -= 14;
    // Серийная часть настоящих VIN (12–17) почти всегда цифровая и без букв,
    // а WMI — зарегистрированный код производителя. Окна из переведённого
    // кириллического текста штрафуем и не поднимаем бонусом WMI.
    const tail = vin.slice(11);
    const tailDigits = (tail.match(/\d/g) || []).length;
    if (tailDigits < 4) score -= 45;
    if (/[A-Z]/.test(vin.slice(12))) score -= 35;
    // Первый символ серийной части (12-я позиция) — почти всегда цифра.
    if (/[A-Z]/.test(vin[11])) score -= 15;
    if (KNOWN_WMIS.has(vin.slice(0, 3))) score += 45;
    if (!/[IOQ]/.test(original)) score += 2;
    if (corrected) score += Math.max(2, 8 - (distance - 1) * 3);
    out.push({
      vin,
      kind: "vin",
      checksumValid: checksum.valid,
      // Кандидат прочитан «как есть», без замен путаных символов — сильный сигнал.
      exact: !corrected,
      score,
      distance,
      confidence: Number(confidence) || 0,
    });
  }
  return out;
}

function normalizeFrameValue(value) {
  return mapOcrChars(value)
    .replace(/\s+/g, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
}

function isLikelyFrame(value) {
  if (!FRAME_RE.test(value)) return false;
  const compact = value.replace(/-/g, "");
  if (compact.length < 5 || compact.length > 20) return false;
  // 17-символьный VIN не должен попадать в Frame-кандидаты.
  if (compact.length === 17 && /^[A-Z0-9]{17}$/.test(compact)) return false;
  const letters = (compact.match(/[A-Z]/g) || []).length;
  const digits = (compact.match(/\d/g) || []).length;
  return letters >= 1 && digits >= 3;
}

function makeFrameCandidate(value, { bonus = 0, confidence = 0, label = false, allowCompact = false } = {}) {
  const vin = normalizeFrameValue(value);
  if (!isLikelyFrame(vin)) return null;
  const hasHyphen = vin.includes("-");
  if (!hasHyphen && !label && !allowCompact) return null;
  let score = 25 + bonus + confidenceBonus(confidence);
  if (label) score += 50;
  if (hasHyphen) score += 8;
  return {
    vin,
    kind: "frame",
    checksumValid: null,
    score,
    distance: 0,
    confidence: Number(confidence) || 0,
  };
}

function contextHasLabel(lines, index, re) {
  const current = lines[index] || "";
  if (re.test(current)) return true;
  const prev = lines[index - 1] || "";
  const next = lines[index + 1] || "";
  return (prev.length <= 80 && re.test(prev)) || (next.length <= 80 && re.test(next));
}

function tokenizeLine(line) {
  const tokens = [];
  const re = /[A-Z0-9]+/g;
  let match;
  while ((match = re.exec(line))) {
    tokens.push({ text: match[0], index: match.index });
  }
  return tokens;
}

function gapBetween(line, first, second) {
  return line.slice(first.index + first.text.length, second.index);
}

function collectLineCandidates(line, index, lines, rawLines, options, addCandidate) {
  const rawLine = rawLines[index] || "";
  if (isDocTitleLine(rawLine)) return;
  const nearVinLabel = contextHasLabel(rawLines, index, VIN_LABEL_RE);
  const nearFrameLabel = contextHasLabel(rawLines, index, FRAME_LABEL_RE);
  const confidence = options.confidence || 0;
  const passBonus = options.bonus || 0;
  const tokens = tokenizeLine(line);
  const hasCyrillic = (start, end) => /[А-ЯЁ]/.test(rawLine.slice(start, end));

  // 1. VIN отдельным токеном, а также склеенные через пробел/дефис части VIN.
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.text.length === 17) {
      for (const entry of makeVinCandidates(token.text, {
        bonus: passBonus + (nearVinLabel ? 55 : 20),
        confidence,
      })) {
        addCandidate({ ...entry, score: entry.score + 8 });
      }
    } else if (token.text.length > 17 && token.text.length <= VIN_TOKEN_WINDOW_LIMIT) {
      const limit = Math.min(token.text.length - 17, 240);
      for (let start = 0; start <= limit; start += 1) {
        const atBoundary = start === 0 || start + 17 === token.text.length;
        for (const entry of makeVinCandidates(token.text.slice(start, start + 17), {
          bonus: passBonus + (nearVinLabel ? 40 : 8) - 12 + (atBoundary ? 6 : 0),
          confidence,
        })) {
          addCandidate(entry);
        }
      }
      // Двойной оттиск вставляет «лишние» символы внутрь номера — пробуем
      // подстроки длиной 18–19 с удалением одного-двух символов.
      for (let start = 0; start + 18 <= token.text.length; start += 1) {
        const maxLen = Math.min(19, token.text.length - start);
        for (let len = 18; len <= maxLen; len += 1) {
          const piece = token.text.slice(start, start + len);
          const deletions = len - 17;
          const reduced = piece.split("");
          if (deletions === 1) {
            for (let i = 0; i < reduced.length; i += 1) {
              const variant = reduced
                .slice(0, i)
                .concat(reduced.slice(i + 1))
                .join("");
              for (const entry of makeVinCandidates(variant, {
                bonus: passBonus + (nearVinLabel ? 40 : 8),
                confidence,
                deletions,
              })) {
                addCandidate(entry);
              }
            }
          } else if (deletions === 2) {
            for (let i = 0; i < reduced.length - 1; i += 1) {
              for (let j = i + 1; j < reduced.length; j += 1) {
                const variant = reduced
                  .slice(0, i)
                  .concat(reduced.slice(i + 1, j), reduced.slice(j + 1))
                  .join("");
                for (const entry of makeVinCandidates(variant, {
                  bonus: passBonus + (nearVinLabel ? 40 : 8),
                  confidence,
                  deletions,
                })) {
                  addCandidate(entry);
                }
              }
            }
          }
        }
      }
    }

    // Собираем последовательность токенов, разделённых только пробелами/дефисами
    let compact = token.text;
    let lastToken = token;
    for (let j = i + 1; j < tokens.length && compact.length < 17; j += 1) {
      const nextToken = tokens[j];
      const gap = gapBetween(line, lastToken, nextToken);
      if (!/^[\s-]*$/.test(gap)) break;
      compact += nextToken.text;
      lastToken = nextToken;
      if (compact.length === 17) {
        for (const entry of makeVinCandidates(compact, {
          bonus: passBonus + (nearVinLabel ? 55 : 18),
          confidence,
        })) {
          addCandidate(entry);
        }
        break;
      }
      if (compact.length > 17) break;
    }
  }

  const frameSpans = [];

  // 2. Frame-номер с дефисом: ZRE172-1234567, GP5-1234567.
  const hyphenFrameRe = /\b([A-Z0-9]{1,10})-([A-Z0-9]{3,10})\b/g;
  let match;
  while ((match = hyphenFrameRe.exec(line))) {
    if (hasCyrillic(match.index, match.index + match[0].length)) continue;
    frameSpans.push([match.index, match.index + match[0].length]);
    const frame = makeFrameCandidate(`${match[1]}-${match[2]}`, {
      bonus: passBonus,
      confidence,
      label: nearFrameLabel,
      allowCompact: Boolean(options.allowCompactFrame),
    });
    if (frame) addCandidate(frame);
  }

  // 3. Frame-номер, который OCR разбил пробелом: ZRE172 1234567.
  const spacedFrameRe = /\b([A-Z0-9]{1,8})\s+(\d{4,7})\b/g;
  while ((match = spacedFrameRe.exec(line))) {
    if (hasCyrillic(match.index, match.index + match[0].length)) continue;
    const prefix = match[1];
    if (!/[A-Z]/.test(prefix)) continue;
    if (!nearFrameLabel && !options.allowCompactFrame && !/\d/.test(prefix)) continue;
    frameSpans.push([match.index, match.index + match[0].length]);
    const frame = makeFrameCandidate(`${prefix}-${match[2]}`, {
      bonus: passBonus,
      confidence,
      label: nearFrameLabel,
      allowCompact: true,
    });
    if (frame) addCandidate(frame);
  }

  // 4. Frame-номер без дефиса — принимаем только рядом с подписью FRAME/КУЗОВ
  // или на кропе строки, чтобы не собирать случайные слова и числа.
  if (nearFrameLabel || options.allowCompactFrame) {
    for (const token of tokens) {
      if (token.text.length < 5 || token.text.length > 20) continue;
      if (!/[A-Z]/.test(token.text) || !/\d/.test(token.text)) continue;
      const tokenEnd = token.index + token.text.length;
      if (frameSpans.some(([start, end]) => token.index < end && tokenEnd > start)) continue;
      if (hasCyrillic(token.index, tokenEnd)) continue;
      const frame = makeFrameCandidate(token.text, {
        bonus: passBonus,
        confidence,
        label: nearFrameLabel,
        allowCompact: Boolean(options.allowCompactFrame),
      });
      if (frame) addCandidate(frame);
    }
  }
}

function addCandidate(map, entry) {
  const key = `${entry.kind}:${entry.vin}`;
  const prev = map.get(key);
  if (!prev || entry.score > prev.score) {
    map.set(key, entry);
    return;
  }
  // Если один и тот же VIN пришёл с разных проходов — сохраняем максимальную
  // уверенность и признак валидной контрольной суммы.
  if (entry.checksumValid && !prev.checksumValid) prev.checksumValid = true;
  prev.confidence = Math.max(prev.confidence || 0, entry.confidence || 0);
}

export function findVinCandidates(text, options = {}) {
  const raw = String(text ?? "").toUpperCase();
  const rawLines = raw.split(/\r?\n+/);
  const mapped = mapOcrChars(raw);
  const lines = mapped.split(/\r?\n+/);
  const candidates = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    collectLineCandidates(
      line,
      i,
      lines,
      rawLines,
      options,
      (entry) => addCandidate(candidates, entry)
    );
  }

  return [...candidates.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.kind !== b.kind) return a.kind === "vin" ? -1 : 1;
      return String(a.vin).localeCompare(String(b.vin));
    })
    .slice(0, 6);
}
