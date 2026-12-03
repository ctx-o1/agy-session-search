import type { DocumentRole, SearchRoleFilter } from "../types.js";

export interface ParsedQuery {
  raw: string;
  phrases: string[];
  terms: string[];
  prefixTerms: string[];
  ftsQuery: string;
  groups: QueryClause[][];
}

export interface QueryClause {
  tokens: string[];
  prefix: boolean;
}

const TOKEN_SPLIT_RE = /[\p{L}\p{N}]+/gu;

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
  const groups: QueryClause[][] = [[]];

  if (!raw) {
    return { raw, phrases, terms, prefixTerms, ftsQuery: "", groups: [] };
  }

  // Keep phrases in place so OR has the same meaning in both engines.
  let pendingOr = false;
  for (const match of raw.matchAll(/"([^"]*)"|([^\s"]+)/g)) {
    const quoted = match[1] !== undefined;
    const part = (match[1] ?? match[2] ?? "").trim();
    if (!quoted && part === "OR") {
      pendingOr = ftsParts.length > 0;
      continue;
    }
    const prefix = !quoted && part.endsWith("*");
    const tokens = tokenize(prefix ? part.slice(0, -1) : part);
    if (!tokens.length) continue;
    if (pendingOr) {
      ftsParts.push("OR");
      groups.push([]);
      pendingOr = false;
    }
    const currentGroup = groups[groups.length - 1];
    if (currentGroup) {
      currentGroup.push({ tokens, prefix });
    }
    ftsParts.push(`"${tokens.join(" ")}"${prefix ? "*" : ""}`);
    if (quoted) phrases.push(part.toLowerCase());
    else if (prefix) prefixTerms.push(...tokens);
    else terms.push(...tokens);
  }

  return {
    raw,
    phrases,
    terms,
    prefixTerms,
    ftsQuery: ftsParts.join(" "),
    groups: groups.filter((g) => g.length > 0),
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
