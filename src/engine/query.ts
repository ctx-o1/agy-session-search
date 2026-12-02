import type { DocumentRole, SearchRoleFilter } from "../types.js";

export interface ParsedQuery {
  raw: string;
  phrases: string[];
  terms: string[];
  prefixTerms: string[];
  ftsQuery: string;
}

const TOKEN_SPLIT_RE = /[\p{L}\p{N}_]+/gu;

export function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(TOKEN_SPLIT_RE);
  return matches ?? [];
}

/**
 * Resolve which roles should be searched given explicit `role` filter
 * and `includeTools` / `includeThinking` toggles.
 */
export function resolveAllowedRoles(
  role: SearchRoleFilter | undefined,
  includeTools: boolean | undefined,
  includeThinking: boolean | undefined,
): DocumentRole[] {
  if (role && role !== "all") {
    return [role];
  }

  const roles: DocumentRole[] = ["user", "assistant", "artifact"];
  if (includeTools) roles.push("tool");
  if (includeThinking) roles.push("thinking");
  return roles;
}

/**
 * Parse a user search string into safe FTS5 MATCH syntax and structured terms.
 * Preserves quoted phrases ("exact match") and trailing wildcard prefixes (auth*),
 * while safely escaping punctuation so FTS5 never throws syntax errors.
 */
export function parseSearchQuery(rawQuery: string): ParsedQuery {
  const raw = rawQuery.trim();
  const phrases: string[] = [];
  const terms: string[] = [];
  const prefixTerms: string[] = [];
  const ftsParts: string[] = [];

  if (!raw) {
    return { raw, phrases, terms, prefixTerms, ftsQuery: "" };
  }

  // Extract quoted phrases first
  const remainder = raw.replace(/"([^"]+)"/g, (_match, inner: string) => {
    const cleaned = inner.trim();
    if (cleaned) {
      phrases.push(cleaned.toLowerCase());
      const escaped = cleaned.replace(/"/g, '""');
      ftsParts.push(`"${escaped}"`);
    }
    return " ";
  });

  // Extract remaining whitespace-separated tokens
  for (const part of remainder.split(/\s+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    // Allow explicit uppercase OR operator between terms
    if (trimmed === "OR" && ftsParts.length > 0) {
      ftsParts.push("OR");
      continue;
    }

    // Prefix search like `auth*`
    if (trimmed.endsWith("*") && trimmed.length > 1) {
      const stem = trimmed.slice(0, -1).replace(/[^\p{L}\p{N}_]/gu, "");
      if (stem) {
        prefixTerms.push(stem.toLowerCase());
        ftsParts.push(`"${stem}"*`);
      }
      continue;
    }

    // Split punctuation-heavy tokens (e.g. `src/embed.py`, `ECONNREFUSED`, `foo-bar`)
    // into clean FTS5 phrase/term chunks so special chars never break MATCH syntax.
    const subtokens = trimmed.match(TOKEN_SPLIT_RE);
    if (!subtokens || subtokens.length === 0) continue;

    for (const tok of subtokens) {
      terms.push(tok.toLowerCase());
    }

    if (subtokens.length === 1) {
      ftsParts.push(`"${subtokens[0]}"`);
    } else {
      // Multi-part identifier like `foo-bar` or `src/embed.py` -> phrase match
      ftsParts.push(`"${subtokens.join(" ")}"`);
    }
  }

  // Drop trailing dangling OR
  while (ftsParts[ftsParts.length - 1] === "OR") {
    ftsParts.pop();
  }

  return {
    raw,
    phrases,
    terms,
    prefixTerms,
    ftsQuery: ftsParts.join(" "),
  };
}

/**
 * Extract a concise highlighted snippet around the best matching term/phrase.
 */
export function buildSnippet(
  text: string,
  parsed: ParsedQuery,
  maxLength = 220,
): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";

  const lower = flat.toLowerCase();
  const needles = [
    ...parsed.phrases,
    ...parsed.terms,
    ...parsed.prefixTerms,
  ].filter(Boolean);

  let matchIndex = -1;
  for (const needle of needles) {
    const idx = lower.indexOf(needle);
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }

  let start = 0;
  if (matchIndex > 60) {
    start = Math.max(0, matchIndex - 60);
    // Snap forward to word boundary
    const nextSpace = flat.indexOf(" ", start);
    if (nextSpace !== -1 && nextSpace < matchIndex) {
      start = nextSpace + 1;
    }
  }

  let end = Math.min(flat.length, start + maxLength);
  if (end < flat.length) {
    const prevSpace = flat.lastIndexOf(" ", end);
    if (prevSpace > start + 40) {
      end = prevSpace;
    }
  }

  let slice = flat.slice(start, end);

  // Highlight matched terms with «...»
  const uniqueNeedles = [...new Set(needles)].sort((a, b) => b.length - a.length);
  if (uniqueNeedles.length > 0) {
    const escaped = uniqueNeedles.map((n) =>
      n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    const hlRe = new RegExp(`(${escaped.join("|")})`, "gi");
    slice = slice.replace(hlRe, "«$1»");
  }

  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${slice}${suffix}`;
}
