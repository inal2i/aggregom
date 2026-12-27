// Общие маленькие хелперы: нормализация текста, числа, целые. Используются
// и сервером, и клиентскими модулями — одно определение вместо пяти копий
// с незаметно разъехавшимися лимитами.

export function cleanText(value, max = 400) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function normText(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .trim();
}

export function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 2_000_000_000 ? n : null;
}

export function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}