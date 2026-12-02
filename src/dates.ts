// Canonical UTC timestamps keep SQL and in-memory date comparisons equivalent.
export function normalizeTimestamp(value: string): string {
  const datePart = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return "";
  const day = Date.parse(`${datePart}T00:00:00.000Z`);
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== datePart) return "";
  if (value.length !== 10 && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return "";
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : "";
}

export function dateBound(value: string | undefined, endOfDay = false): string {
  if (!value?.trim()) return "";
  const trimmed = value.trim();
  const timestamp = normalizeTimestamp(trimmed);
  if (!timestamp) throw new Error(`Invalid ISO date or timestamp: ${value}`);
  return endOfDay && trimmed.length === 10
    ? timestamp.replace("00:00:00.000Z", "23:59:59.999Z") : timestamp;
}
