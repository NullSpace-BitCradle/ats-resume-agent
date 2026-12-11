#!/usr/bin/env bun
// Zero-fabrication validator: every number, date, employer, title, degree,
// certification, and skill in a generated resume must trace back to the
// Master Career Document. Deterministic string matching, no model calls.
//
// Usage: bun tools/validate.ts <resume.tex|resume.txt> <Master_Career_Document.md> [extra sources...]
// Extra sources (the job description) are for cover letters only.

import { readFileSync } from "node:fs";
import { findCommands, normalizeEol, stripComments, stripLatex } from "./latex";

export { stripLatex } from "./latex";

export type Kind = "number" | "date" | "heading" | "certification" | "skill" | "coverage" | "latex";

export interface Finding {
  kind: Kind;
  token: string;
  line: number;
  context: string;
}

export interface Result {
  findings: Finding[];
  checked: Record<"numbers" | "dates" | "headings" | "certifications" | "skills", number>;
}

export interface Options {
  format?: "tex" | "text";
  // Additional files that count as sources. For cover letters, which may name
  // the company, role, and facts from the job description. Never for resumes.
  extraSources?: string[];
}

// ---------------------------------------------------------------- text basics

function normalize(s: string): string {
  return s
    .replace(/[‒-―]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsTerm(corpus: string, term: string): boolean {
  const t = normalize(term);
  if (!t) return true;
  return new RegExp(`(?<![a-z0-9])${escapeRegex(t)}(?![a-z0-9])`).test(corpus);
}

// Fullwidth and spelled-out percent signs read the same as %.
function normalizeSymbols(s: string): string {
  return s
    .replace(/\uFF05/g, "%")
    .replace(/(\d)\u00A0(\d{3})(?!\d)/g, "$1,$2")
    .replace(/(\d)[\s-]*(?:percent(?:age[\s-]points?)?|per[\s-]cent|pct)\b/gi, "$1%");
}

// ---------------------------------------------------------------- the source

// "Legacy & Historical Platforms" as the career-doc-builder writes it, plus the
// titles people use for the same idea, ignoring a trailing note like
// "(do not use)", " - do not use", or a colon, and a leading emoji. "Skills
// (Legacy)" counts too. A project called "Legacy Platform Migration" does not
// match: the title has to end on what is being retired.
const RETIRED = /^(legacy|deprecated|outdated|retired|historical|old)$/i;
function isLegacyHeading(title: string): boolean {
  const raw = title.replace(/[*_`]/g, "").replace(/^[^A-Za-z]+/, "").trim();
  if (/\((legacy|deprecated|outdated|retired|historical)\)\s*:?\s*$/i.test(raw)) return true;
  const t = raw.replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+-\s+.*$/, "").replace(/[:.\s]+$/, "").trim();
  const words = t.split(/\s+/);
  if (!RETIRED.test(words[0] ?? "")) return false;
  if (words.every((w) => RETIRED.test(w) || /^(&|and|\/)$/i.test(w))) return true;
  return /\b(historical|platforms?|skills?|systems?|frameworks?|languages?|tech|technolog(?:y|ies)|tools?|stack)$/i.test(t);
}

// Sections that say what the candidate wants, or tell the resume agent what to
// do, rather than what happened: positioning and target titles, work
// preferences, and the notes for resume customization. A target title is not a
// title the candidate held, and "Role cutoff: 15 years" is not 15 years of
// experience.
function isGuidanceHeading(title: string): boolean {
  const t = title.replace(/[*_`]/g, "").replace(/^[^A-Za-z]+/, "").trim();
  return /^(?:notes?\s+(?:for|on)\s+resume\s+customi[sz]ation|resume\s+customi[sz]ation|customi[sz]ation\s+notes|professional\s+identity|positioning|work\s+preferences|(?:target|desired|primary)\s+(?:job\s+)?(?:titles?|roles?))\b/i.test(
    t,
  );
}

// The MCD minus what must never count as evidence: HTML comments, Agent Note
// instructions (a note saying "never list CISSP" is not a CISSP), the Legacy
// section and the guidance sections at any heading level. Ordered-list markers
// go too: a table of contents numbered 1 to 18 would otherwise back every small
// number in the resume, and in-page links (the table of contents) are dropped,
// so section names never become acronym sources. `guidance` is false for extra
// sources (a job description), whose headings mean something else.
function sourceText(mcd: string, guidance = true): string {
  const kept: string[] = [];
  let skipLevel = 0;
  let inNote: "" | "quote" | "bullet" = "";
  let noteIndent = 0;
  for (const line of mcd.replace(/<!--[\s\S]*?-->/g, " ").split("\n")) {
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h && skipLevel && h[1].length <= skipLevel) skipLevel = 0;
    if (h && !skipLevel && (isLegacyHeading(h[2]) || (guidance && isGuidanceHeading(h[2])))) skipLevel = h[1].length;
    if (skipLevel) continue;
    // A note is a quoted block or a bullet. A quoted note runs on through ">"
    // lines and any lazy continuation up to a blank line; a bulleted one through
    // every line indented deeper than its marker, sub-bullets included.
    if (/^\s*(?:>|[-*])\s*(?:[^\w\s*]+\s*)?\**\s*(?:\w+\s+){0,2}(?:agent notes?|note for (?:the )?agent)\b/i.test(line)) {
      inNote = /^\s*>/.test(line) ? "quote" : "bullet";
      noteIndent = line.search(/\S/);
      continue;
    }
    if (inNote === "quote" && line.trim() && !h) continue;
    if (inNote === "bullet" && line.trim() && line.search(/\S/) > noteIndent) continue;
    if (inNote === "bullet" && !line.trim()) continue;
    inNote = "";
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/^(\s*)\d+\.\s+/gm, "$1- ")
    .replace(/\[[^\]]*\]\(#[^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]/g, "");
}

// "AWS (EC2, Lambda)" in the MCD also backs "AWS Lambda" in the resume.
function expandParentheticals(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/([A-Za-z][\w.+#/-]*)\s*\(([^()]+)\)/g)) {
    for (const item of m[2].split(",")) if (item.trim()) out.push(`${m[1]} ${item.trim()}`);
  }
  return out.join("\n");
}

// Initials of runs of capitalized words inside one phrase, so "Test-Driven
// Development" backs "TDD". Markdown headings are left out: "Work Experience"
// is a section name, not a skill called WE.
function collectAcronyms(text: string): Set<string> {
  const acronyms = new Set<string>();
  const prose = text.replace(/^#{1,6}\s.*$/gm, "");
  for (const phrase of prose.split(/[,.;:()|\n&/]+/)) {
    const words = phrase.split(/[\s-]+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      let initials = "";
      for (let j = i; j < words.length && /^[A-Z]/.test(words[j]); j++) {
        initials += words[j][0];
        if (initials.length >= 2) acronyms.add(initials);
      }
    }
  }
  return acronyms;
}

// ---------------------------------------------------------------- numbers

// A number not glued to a word (S3, EC2, and IDs are the skills check's job),
// with an optional currency symbol, then a percent or a magnitude.
const NUMBER =
  /([$€£¥])?(?<![A-Za-z0-9.,])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:\s?(%)|(k|mm|mn|m|bn|b)(?![A-Za-z])|\s(thousand|million|billion)(?![A-Za-z]))?/gi;

const WORDS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
  twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80,
  ninety: 90, dozen: 12, one: 1, a: 1, "half a": 0.5,
};
// "one", "a", and "half a" only count before a magnitude ("one million"):
// on their own they are prose ("one of the first"), not metrics.
const PROSE_ONLY = new Set(["one", "a", "half a"]);
const WORD_NUMBER = new RegExp(
  `\\b(half a|${Object.keys(WORDS).filter((w) => w !== "half a").join("|")})(?:\\s(hundred|thousand|million|billion))?\\b`,
  "gi",
);

const MULTIPLIER: Record<string, number> = {
  hundred: 100, k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, mn: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9,
};

function valueKey(n: number): string {
  return String(Math.round(n * 1e6) / 1e6);
}

interface Parsed {
  token: string;
  core: string;
  value: string;
  money?: string;
  percent: boolean;
  scaled: boolean;
  index: number;
}

function parseNumbers(text: string): Parsed[] {
  const out: Parsed[] = [];
  const norm = normalizeSymbols(text);
  for (const m of norm.matchAll(NUMBER)) {
    const core = m[2].replace(/,/g, "");
    const mag = (m[4] ?? m[5])?.toLowerCase();
    const value = valueKey(Number(core) * (mag ? MULTIPLIER[mag] : 1));
    const suffix = m[4] ?? (m[5] ? ` ${m[5]}` : "");
    out.push({
      token: m[1] ? `${m[1]}${m[2]}${suffix}` : m[3] ? `${m[2]}%` : `${m[2]}${suffix}`,
      core,
      value,
      money: m[1],
      percent: Boolean(m[3]),
      scaled: Boolean(mag),
      index: m.index,
    });
  }
  for (const m of text.matchAll(WORD_NUMBER)) {
    const word = m[1].toLowerCase();
    if (PROSE_ONLY.has(word) && !m[2]) continue;
    const n = WORDS[word] * (m[2] ? MULTIPLIER[m[2].toLowerCase()] : 1);
    out.push({
      token: m[0],
      core: String(n),
      value: valueKey(n),
      percent: false,
      scaled: Boolean(m[2]),
      index: m.index,
    });
  }
  return out;
}

interface NumberSet {
  cores: Set<string>;
  values: Set<string>;
  percents: Set<string>;
  money: Set<string>;
}

function collectNumbers(text: string): NumberSet {
  const set: NumberSet = { cores: new Set(), values: new Set(), percents: new Set(), money: new Set() };
  for (const n of parseNumbers(text)) {
    set.cores.add(n.core);
    set.values.add(n.value);
    if (n.percent) set.percents.add(n.value);
    if (n.money) set.money.add(n.money + n.value);
  }
  return set;
}

// Money must match money in the same currency, percent a percent, and a scaled
// number (2.3M, 12 million, 10K) the same value. A bare number only has to exist.
function numberBacked(n: Parsed, source: NumberSet): boolean {
  if (n.money) return source.money.has(n.money + n.value);
  if (n.percent) return source.percents.has(n.value);
  if (n.scaled) return source.values.has(n.value);
  return source.cores.has(n.core) || source.values.has(n.value);
}

// ---------------------------------------------------------------- dates

const MONTH_NAME =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const MONTH = new RegExp(`\\b${MONTH_NAME}\\.?(?![a-z])`, "g");
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// A full, day-level date in the forms letters use: "March 10, 2026",
// "Sunday, September 27th, 2026", "27 September 2026", "09/27/2026", "2026-09-27".
const DAY_DATE =
  `(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?(?:${MONTH_NAME}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}` +
  `|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_NAME}\\.?,?\\s+\\d{4}|\\d{1,2}/\\d{1,2}/\\d{4}|\\d{4}-\\d{2}-\\d{2})`;
// The letter's own date: a line that is only a date, or a date after \hfill at
// the end of a line ("Austin, TX \hfill September 27, 2026"), optionally
// followed by a \\ line break.
const LETTER_DATE = new RegExp(`(^|\\\\hfill)\\s*${DAY_DATE}\\s*(?:\\\\\\\\)?\\s*$`, "i");

// "Mar 2022", "March 2022", and "03/2022" all compare equal; so do Present and Current.
function canonDates(s: string): string {
  return s
    .toLowerCase()
    .replace(MONTH, (m) => `mo${MONTHS.indexOf(m.slice(0, 3)) + 1}`)
    .replace(/\b(0?[1-9]|1[0-2])\/(\d{4})\b/g, (_, mm, y) => `mo${Number(mm)} ${y}`)
    .replace(/\b(present|current|now|today)\b/g, "present");
}

// ---------------------------------------------------------------- headings

const DEGREES: [RegExp, string][] = [
  [/^b\.?\s?sc?\.?$/i, "bachelor of science"],
  [/^b\.?\s?a\.?$/i, "bachelor of arts"],
  [/^b\.?\s?eng\.?$/i, "bachelor of engineering"],
  [/^m\.?\s?sc?\.?$/i, "master of science"],
  [/^m\.?\s?a\.?$/i, "master of arts"],
  [/^m\.?\s?eng\.?$/i, "master of engineering"],
  [/^m\.?\s?b\.?\s?a\.?$/i, "master of business administration"],
  [/^ph\.?\s?d\.?$/i, "doctor of philosophy"],
  [/^a\.?\s?s\.?$/i, "associate of science"],
];

function headingParts(text: string): string[] {
  return text
    .split(/\s*(?:[,;|:()]|\s-\s|\s+in\s+)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function partBacked(corpus: string, part: string): boolean {
  if (containsTerm(corpus, part)) return true;
  const degree = DEGREES.find(([re]) => re.test(part));
  return Boolean(degree && containsTerm(corpus, degree[1]));
}

// ---------------------------------------------------------------- skills

// Top-level comma split that also unpacks "AWS (ECS, Lambda)" into its parts.
function splitSkills(cell: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of cell) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(current);
      current = "";
    } else current += ch;
  }
  out.push(current);
  return out
    .flatMap((item) => {
      const m = item.match(/^([^(]*)\((.*)\)\s*$/);
      return m ? [m[1], ...m[2].split(",")] : [item];
    })
    .map((s) => s.trim())
    .filter(Boolean);
}

interface TableRow {
  text: string;
  from: number;
}

// The rows inside one \\-delimited chunk of a table. Normally that is one row,
// possibly wrapped across lines. When a \\ was lost, a second line that opens
// its own cells (an unescaped &, or a \multicolumn) starts a second row, so the
// merge can be reported and each row still checked on its own.
const OPENS_CELLS = /(?<!\\)&|\\multicolumn(?![A-Za-z])/;
function tableRows(chunk: string): TableRow[] {
  const rows: TableRow[] = [];
  let from = 0;
  for (const line of chunk.split("\n")) {
    const current = rows[rows.length - 1];
    const startsRow = !current || (stripLatex(current.text) && OPENS_CELLS.test(line) && OPENS_CELLS.test(current.text));
    if (startsRow) rows.push({ text: line, from });
    else current.text += `\n${line}`;
    from += line.length + 1;
  }
  return rows;
}

// ---------------------------------------------------------------- context

const STOPWORDS = new Set(
  "with that from this have your they their them into over than were been will also more most such each what when where which while about across both only very every here there these those".split(" "),
);

// Words of four or more letters in the sentence around text[index].
function sentenceWords(text: string, index: number): Set<string> {
  const before = text.slice(0, index);
  const startAt = Math.max(before.search(/[.!?;]\s+[^.!?;]*$/) + 1, 0);
  const endRel = text.slice(index).search(/[.!?;](?:\s|$)/);
  const sentence = text.slice(startAt, endRel < 0 ? text.length : index + endRel);
  return new Set((sentence.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => !STOPWORDS.has(w)));
}

interface Scope {
  start: number;
  end: number;
  // The scope's first line, and the lines that belong to the scope itself:
  // up to the next heading, bullet or table row, so sub-scopes are excluded.
  label: string;
  own: string;
  // `text` and `own` again, with " ¶ " between source lines: whether Present ends a
  // range depends on what is on its own line.
  datedText: string;
  datedOwn: string;
  text: string;
}

// Source scopes as nested ranges: every markdown heading with its sub-headings,
// and every bullet (at any indent) with the lines indented deeper than its
// marker, plus lazy continuation lines. Blank lines don't end a bullet. Table
// rows are one-line scopes of their own (`rows`), used for dates only.
function scopes(text: string): { sections: Scope[]; entries: Scope[]; rows: Scope[] } {
  const lines = text.split("\n");
  const indent = (l: string) => l.search(/\S/);
  const opensScope = (l: string) => /^(?:#{1,6}\s|\s*[-*+]\s|\s*\|)/.test(l);
  const make = (start: number, end: number): Scope => {
    let own = start + 1;
    while (own < end && !opensScope(lines[own])) own++;
    return {
      start, end,
      label: normalize(lines[start] ?? ""),
      own: normalize(lines.slice(start, own).join(" ")),
      text: normalize(lines.slice(start, end).join(" ")),
      datedOwn: lines.slice(start, own).map(normalize).filter(Boolean).join(" ¶ "),
      datedText: lines.slice(start, end).map(normalize).filter(Boolean).join(" ¶ "),
    };
  };
  const sections: Scope[] = [make(0, lines.length)];
  const entries: Scope[] = [];
  const rows: Scope[] = [];
  lines.forEach((line, i) => {
    if (/^\s*\|/.test(line)) rows.push(make(i, i + 1));
    const h = line.match(/^(#{1,6})\s/);
    if (h) {
      let j = i + 1;
      while (j < lines.length && !(lines[j].match(/^(#{1,6})\s/)?.[1].length! <= h[1].length)) j++;
      sections.push(make(i, j));
    }
    if (/^\s*[-*+]\s/.test(line)) {
      let j = i + 1;
      // Markdown's lazy continuation: an unindented line directly after a
      // non-blank line, and not itself a bullet, still belongs to the bullet.
      const lazy = (k: number) => lines[k - 1].trim() && !/^\s*[-*+]\s/.test(lines[k]);
      while (j < lines.length && !/^#{1,6}\s/.test(lines[j]) && (!lines[j].trim() || indent(lines[j]) > indent(line) || lazy(j))) j++;
      entries.push(make(i, j));
    }
  });
  return { sections, entries, rows };
}

// The scopes that contain `term` and hold no smaller scope that also does: a
// certification is judged by its own bullet, not the list around it.
function innermost(scopeList: Scope[], term: string): Scope[] {
  const hits = scopeList.filter((s) => containsTerm(s.text, term));
  return hits.filter((s) => !hits.some((o) => o !== s && o.start >= s.start && o.end <= s.end && o.end - o.start < s.end - s.start));
}

// ---------------------------------------------------------------- validate

const SKILLS_NAME = /skill|competenc|proficienc|technolog|tools|stack|expertise/i;
const CERTS_NAME = /certif|licens|credential/i;

export function validate(resume: string, mcd: string, options: Options = {}): Result {
  resume = normalizeEol(resume);
  mcd = normalizeEol(mcd);
  const format = options.format ?? "tex";
  const extra = (options.extraSources ?? []).map(normalizeEol);
  const resumeShaped = format === "tex" && /\\heading(?:Bf|It)?\s*\{|\\begin\{tabularx\}/.test(resume);
  if (extra.length && resumeShaped) {
    throw new Error(
      "Extra sources are for cover letters. This file has resume structure (headings or a skills table), and everything on a resume must come from the Master Career Document alone.",
    );
  }

  const cleaned = sourceText(mcd);
  const extraCleaned = extra.map((s) => sourceText(s, false)).join("\n");
  const all = `${cleaned}\n${extraCleaned}`;
  // A heading's parts must come from one MCD section; a certification's name,
  // issuer, and year from one bullet entry, so adjacent certs can't swap years.
  const { sections: sourceSections, entries: sourceEntries, rows: sourceRows } = scopes(all);
  const corpus = normalize(`${all}\n${expandParentheticals(all)}`);
  const numbers = collectNumbers(cleaned);
  // Each job-description number with the words of its sentence.
  const extraOccurrences = extraCleaned
    .split("\n")
    .flatMap((l) => parseNumbers(l).map((n) => ({ n, words: sentenceWords(normalizeSymbols(l), n.index) })));
  const acronyms = collectAcronyms(all);

  const findings: Finding[] = [];
  const checked: Result["checked"] = { numbers: 0, dates: 0, headings: 0, certifications: 0, skills: 0 };
  const rawLines = resume.split("\n");
  const flag = (kind: Kind, token: string, line: number) =>
    findings.push({ kind, token, line, context: (rawLines[line - 1] ?? "").trim() });

  // A job-description number only backs a claim made in a sentence that shares
  // a word with the posting's sentence: "serving 50M+ users" matches "serving
  // 50M+ monthly active users", but "mentored 5 junior engineers" does not
  // match "5+ years of backend software engineering experience".
  const sameNumber = (a: Parsed, b: Parsed) =>
    a.money ? a.money === b.money && a.value === b.value
    : a.percent ? b.percent && a.value === b.value
    : a.scaled ? a.value === b.value
    : a.core === b.core || a.value === b.value;
  const checkNumbers = (text: string, lineAt: (index: number) => number) => {
    for (const n of parseNumbers(text)) {
      checked.numbers++;
      if (numberBacked(n, numbers)) continue;
      const words = sentenceWords(normalizeSymbols(text), n.index);
      if (extraOccurrences.some((o) => sameNumber(n, o.n) && [...o.words].some((w) => words.has(w)))) continue;
      flag("number", n.token, lineAt(n.index));
    }
  };

  if (format === "text") {
    const alone = new RegExp(`^\\s*${DAY_DATE}\\s*$`, "i");
    const blankAt = (k: number) => k < 0 || k >= rawLines.length || !rawLines[k].trim();
    rawLines.forEach((l, i) => {
      if (!(alone.test(l) && blankAt(i - 1) && blankAt(i + 1))) checkNumbers(l, () => i + 1);
    });
    return { findings, checked };
  }

  // An unescaped % after a number starts a LaTeX comment: the rest of the line
  // silently vanishes from the PDF while pdflatex still reports success.
  const docLine = rawLines.findIndex((l) => l.includes("\\begin{document}"));
  rawLines.forEach((l, i) => {
    const pct = l.search(/(?<!\\)%/);
    if (i > docLine && pct > 0 && /\d/.test(l[pct - 1])) flag("latex", `unescaped % after ${l[pct - 1]}`, i + 1);
  });

  // Comments go first, so a commented-out \end{document} cannot end the window.
  const tex = stripComments(resume);
  const lineStarts = [0];
  for (let i = 0; i < tex.length; i++) if (tex[i] === "\n") lineStarts.push(i + 1);
  const lineOf = (offset: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const b = tex.indexOf("\\begin{document}");
  const e = tex.lastIndexOf("\\end{document}");
  const start = b >= 0 ? b + "\\begin{document}".length : 0;
  const end = e > start ? e : tex.length;
  const body = tex.slice(start, end);
  const at = (offset: number) => lineOf(start + offset);

  // Spans already checked as headings or skills are blanked out of the number
  // pass, keeping line breaks so every offset still maps to its line.
  const blanked = body.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (blanked[i] !== "\n") blanked[i] = " ";
  };

  // The term to look a part up by: the part itself, or a degree's full name.
  const term = (p: string) => (containsTerm(corpus, p) ? p : (DEGREES.find(([re]) => re.test(p))?.[1] ?? p));
  // All parts must sit in the innermost scope that holds the longest part.
  const inOneScope = (parts: string[], ...scopeLists: Scope[][]) => {
    const anchor = term([...parts].sort((x, y) => y.length - x.length)[0]);
    for (const list of scopeLists) {
      const home = innermost(list, anchor);
      if (home.length) return home.some((sc) => parts.every((p) => containsTerm(sc.text, term(p))));
    }
    return false;
  };

  const checkHeading = (raw: string, line: number) => {
    const text = stripLatex(raw).replace(/\s+/g, " ");
    if (!text || /^(certifications?|licenses?( & certifications)?|credentials?)$/i.test(text)) return;
    checked.headings++;
    if (containsTerm(corpus, text)) return;
    const parts = headingParts(text);
    const missing = parts.filter((p) => !partBacked(corpus, p));
    if (missing.length) for (const part of missing) flag("heading", part, line);
    else if (!inOneScope(parts, sourceSections)) flag("heading", text, line);
  };

  // A resume date range is checked against the career-doc entry it labels, not
  // against every date in the document. Source scopes that can hold a date:
  const dateScopes = [...sourceEntries, ...sourceRows, ...sourceSections.slice(1)];
  const ancestorsOf = (s: Scope) =>
    dateScopes.filter((a) => a !== s && a.start <= s.start && a.end >= s.end && (a.start < s.start || a.end > s.end));
  // Texts a range may be found in. The entry whose own label and ancestors'
  // labels name every part of the heading (employer, role) counts in full; each
  // scope above it counts only for its own lines (a parent heading's tenure
  // line), never for its other children, so a sibling role's dates stay out.
  const identityOf = (labels: string[]) => labels.flatMap((label) => headingParts(stripLatex(label))).map(term);
  const covers = (s: Scope, identity: string[]) => identity.every((p) => [s, ...ancestorsOf(s)].some((c) => containsTerm(c.label, p)));
  // "now" or "current" in running text ("is now the standard", "- Present findings
  // to the board", "Focus: current") does not make a role open-ended. A Present
  // alias is the end of a range only when what comes before it is a date and a
  // separator ("Mar 2019 - Present", "2019 through Current"), an end label
  // ("**End:** Current"), or when it is the whole table cell ("| Present |"), and
  // the word ends its phrase ("2012 to current Azure" is a sentence, not a range).
  const OPEN_END_BEFORE = [
    /\d{4}\s*(?:[-:|]|\b(?:to|through|thru|until|till))\s*$/,
    /\b(?:end|ended|until|through|thru|to|till)\b[\s*_]*:[\s*_]*$/,
  ];
  const canonScope = (t: string) =>
    canonDates(t.replace(/\b(present|current|now|today)\b/g, (m, _w, at: number, s: string) => {
      const before = s.slice(s.lastIndexOf("¶", at) + 1, at); // this source line only
      const after = s.slice(at + m.length);
      const cell = /\|\s*$/.test(before) && /^\s*(?:\||$|¶)/.test(after);
      // ...and it ends the phrase: "2012 to current Azure" is a sentence, not a range.
      const ends = /^[\s*_]*(?:$|¶|[|),.;:(/·•-])/.test(after);
      return cell || (ends && OPEN_END_BEFORE.some((re) => re.test(before))) ? "present" : `x${m}`;
    }));
  // `unique`: a role heading with no employer to bind to is checked against its
  // title alone, so the title has to name exactly one career-document entry;
  // "Engineer" at two employers could take either one's dates.
  const dateTexts = (labels: string[], unique = false) => {
    const identity = identityOf(labels);
    if (!identity.length) return [];
    let homes = dateScopes.filter((s) => identity.some((p) => containsTerm(s.label, p)) && covers(s, identity));
    if (unique) {
      const outer = homes.filter((h) => !homes.some((o) => o !== h && o.start <= h.start && o.end >= h.end));
      if (outer.length !== 1) return [];
      homes = outer;
    }
    return homes.flatMap((h) => [h.datedText, ...ancestorsOf(h).map((a) => a.datedOwn)].map((t) => normalize(canonScope(t))));
  };
  // A tenure on an employer heading may run from one role's start to another
  // role's end ("Mar 2019 - Present" over an Engineer entry that ends in 2020
  // and a Lead entry that is current). Accept it when the two endpoints sit in
  // two different entries of that employer, neither inside the other. Both in
  // one entry (a role given another role's dates) is still a mismatch.
  const spansEntries = (employer: string[], wanted: string[]) => {
    const identity = identityOf(employer);
    if (!identity.length || wanted.length !== 2) return false;
    const entries = dateScopes
      .filter((s) => covers(s, identity))
      .map((s) => ({ s, own: normalize(canonScope(s.datedOwn)) }));
    const holding = (part: string) => entries.filter((e) => endpointsInOrder(e.own, [part]));
    const inside = (a: Scope, b: Scope) => b.start <= a.start && b.end >= a.end;
    return holding(wanted[0]).some((a) => holding(wanted[1]).some((b) => a.s !== b.s && !inside(a.s, b.s) && !inside(b.s, a.s)));
  };
  // "2019" matches "Mar 2019" in the source; every other endpoint must match whole.
  const endpoint = (part: string) => (/^\d{4}$/.test(part) ? `(?:mo\\d{1,2} )?${part}` : escapeRegex(part));
  // Every endpoint, in order, anywhere in the text: "September 2015 through
  // February 2019", separate Start and End lines, or table cells all qualify.
  const endpointsInOrder = (text: string, wanted: string[]) => {
    let from = 0;
    for (const part of wanted) {
      const re = new RegExp(`(?<![a-z0-9])${endpoint(part)}(?![a-z0-9])`, "g");
      re.lastIndex = from;
      const m = re.exec(text);
      if (!m) return false;
      from = m.index + m[0].length;
    }
    return true;
  };
  const DATE_SEPARATOR = /\s*-\s*|\s+(?:to|through|thru|until|till)\s+/i;
  // `labels` name the entry the date belongs to; `fallback` is used when no
  // career-doc entry carries all of them (the role is only mentioned in a body
  // line, say), so the employer alone has to hold the dates.
  const checkDate = (raw: string, labels: string[], fallback: string[], tenure: boolean, unbound: boolean, line: number) => {
    const text = stripLatex(raw);
    const parts = text.replace(/[‒-―]/g, "-").split(DATE_SEPARATOR).map((s) => s.trim()).filter(Boolean);
    checked.dates += parts.length;
    if (!parts.length) return;
    const wanted = parts.map((part) => normalize(canonDates(part)));
    let texts = dateTexts(labels, unbound);
    if (!texts.length) texts = dateTexts(fallback);
    if (texts.some((t) => endpointsInOrder(t, wanted))) return;
    if (tenure && spansEntries(fallback, wanted)) return;
    const missing = parts.filter((_, i) => !texts.some((t) => endpointsInOrder(t, [wanted[i]])));
    for (const part of missing.length ? missing : [text]) flag("date", part, line);
  };

  const checkCert = (cert: string, line: number) => {
    checked.certifications++;
    if (containsTerm(corpus, cert)) return;
    if (!inOneScope(headingParts(cert), sourceEntries, sourceSections)) flag("certification", cert, line);
  };

  const checkSkills = (cell: string, line: number) => {
    for (const skill of splitSkills(cell)) {
      checked.skills++;
      const ok = containsTerm(corpus, skill) || (/^[A-Z]{2,6}$/.test(skill) && acronyms.has(skill));
      if (!ok) flag("skill", skill, line);
    }
  };

  // The letter's own date is not a claim: \date{}, or in a file without resume
  // structure, a line that ends in a full date. A resume never skips dates, so a
  // date wrapped onto its own line inside a bullet is still checked.
  for (const d of findCommands(body, "date", 1)) blank(d.at, d.end);
  if (!resumeShaped) {
    const bodyLines = body.split("\n");
    const empty = (k: number) => k < 0 || k >= bodyLines.length || !stripLatex(bodyLines[k]);
    let offset = 0;
    bodyLines.forEach((line, k) => {
      const m = stripComments(line).match(LETTER_DATE);
      // Skip it only after \hfill, or when the date starts a paragraph and
      // ends it, ends in \\, or sits right above the salutation. A date on a
      // wrapped line inside a sentence is still checked.
      const ownLine =
        empty(k - 1) &&
        (empty(k + 1) || /\\\\\s*$/.test(stripComments(line)) || /^\s*\\(?:opening|begin\{letter\})/.test(bodyLines[k + 1] ?? ""));
      if (m && (m[1] || ownLine)) blank(offset + m.index! + m[1].length, offset + line.length);
      offset += line.length + 1;
    });
  }

  // Employers, titles, degrees, and their dates, in any spacing or nesting.
  // A role heading belongs to the most recent employer heading in its section,
  // wherever it sits after it; an employer heading is paired with the role
  // heading that directly follows it (the usual two-line employer block).
  const headings = ["headingBf", "headingIt", "heading"]
    .flatMap((command) => findCommands(body, command, 2).map((h) => ({ ...h, command })))
    .sort((a, b) => a.at - b.at);
  const sectionStarts = ["section", "tinysection", "subsection"].flatMap((c) => findCommands(body, c, 1).map((s) => s.at));
  let employer: { label: string; end: number } | undefined;
  for (const [i, h] of headings.entries()) {
    checkHeading(h.args[0], at(h.at));
    let labels = [h.args[0]];
    let fallback: string[] = [];
    let unbound = false;
    if (h.command === "headingBf") {
      employer = { label: h.args[0], end: h.end };
      fallback = [h.args[0]];
      const next = headings[i + 1];
      if (next?.command === "headingIt" && !body.slice(h.end, next.at).trim()) {
        labels = [h.args[0], next.args[0]];
      }
    } else if (h.command === "headingIt") {
      const next = headings[i + 1];
      if (employer && !sectionStarts.some((s) => s > employer!.end && s < h.at)) {
        labels = [h.args[0], employer.label];
        fallback = [employer.label];
      } else if (next?.command === "headingBf" && !body.slice(h.end, next.at).trim()) {
        // Nothing to inherit: a title-first layout, the role heading directly above its employer's.
        labels = [h.args[0], next.args[0]];
        fallback = [next.args[0]];
      } else {
        unbound = true;
      }
    }
    if (stripLatex(h.args[1])) checkDate(h.args[1], labels, fallback, h.command === "headingBf", unbound, at(h.at));
    blank(h.at, h.end);
  }
  // Client and sub-project titles inside a role are employer-class claims.
  for (const t of findCommands(body, "itemTitle", 1)) {
    checkHeading(t.args[0].replace(/^\s*(client|customer|account|engagement)\s*:\s*/i, ""), at(t.at));
    blank(t.at, t.end);
  }

  // Skills tables. Rows may wrap across lines, and a row with no & (a
  // \multicolumn, or text broken onto its own row with \\) is checked too.
  for (const m of body.matchAll(/\\begin\{tabularx\}/g)) {
    const close = body.indexOf("\\end{tabularx}", m.index);
    const tableEnd = close < 0 ? body.length : close;
    const spec = findCommands(body.slice(m.index, tableEnd), "begin", 3)[0];
    let offset = m.index + (spec ? spec.end : "\\begin{tabularx}".length);
    // Rows end at \\ or \\[2pt]. A row with no & and no comma is a header or a
    // rule line, not a list of skills.
    const parts = body.slice(offset, tableEnd).split(/(\\\\(?:\[[^\]]*\])?)/);
    parts.forEach((part, k) => {
      if (/^\\\\/.test(part)) {
        offset += part.length;
        return;
      }
      const rows = tableRows(part);
      const lineOfRow = (r: TableRow) => at(offset + r.from + (r.text.length - r.text.trimStart().length));
      // Structure first: a lost \\ merges two rows, and the skills findings
      // that follow would otherwise be misleading merged tokens.
      rows.slice(0, -1).forEach((r) =>
        flag("latex", "skills row is missing its \\\\ terminator, so the next row ran into it", lineOfRow(r)),
      );
      for (const r of rows) {
        const amps = r.text.split(/(?<!\\)&/).length - 1;
        if (amps > 1) flag("latex", `skills row has ${amps} unescaped & (one separates label from skills; write \\& in text)`, lineOfRow(r));
      }
      const last = rows[rows.length - 1];
      if (k === parts.length - 1 && last && stripLatex(last.text)) flag("latex", "last skills row is missing its \\\\ terminator", lineOfRow(last));

      for (const r of rows) {
        const cells = r.text.split(/(?<!\\)&/);
        const cell =
          cells.length > 1
            ? cells.slice(1).join(" ")
            : r.text.replace(/\\multicolumn\s*\{[^}]*\}\s*\{[^}]*\}/g, "").replace(/^\s*\{?\s*[^,:{}]{1,40}:\s*/, "");
        const text = stripLatex(cell).replace(/\s+/g, " ");
        // A comma-free row with no & is a header ("Core Skills") only when it
        // reads like a skills section name; otherwise its text is a skill.
        if (text && (cells.length > 1 || !SKILLS_NAME.test(text))) checkSkills(text, lineOfRow(r));
      }
      offset += part.length;
    });
    blank(m.index, tableEnd);
  }

  // Certifications: every \item under a Certifications, Licenses, or Credentials
  // heading or section, and any loose text in that block, up to the next
  // section or heading. The name, issuer, and year must appear together in the MCD.
  const sections = ["section", "subsection", "tinysection"].flatMap((c) => findCommands(body, c, 1));
  const certStarts = [...sections, ...headings].filter((s) => CERTS_NAME.test(stripLatex(s.args[0])));
  const boundaries = [...sections, ...headings].map((x) => x.at);
  for (const s of certStarts) {
    const next = Math.min(...boundaries.filter((x) => x > s.at), body.length);
    const block = body.slice(s.end, next);
    const items = [...block.matchAll(/\\item(?![A-Za-z])\s*([\s\S]*?)(?=\\item(?![A-Za-z])|\\end\{|$)/g)];
    for (const item of items) {
      const cert = stripLatex(item[1]).replace(/\s+/g, " ");
      if (cert) checkCert(cert, at(s.end + item.index));
    }
    let loose = block;
    for (const item of items) loose = loose.replace(item[0], " ".repeat(item[0].length));
    loose = loose.replace(/\\(?:begin|end)\{[^}]*\}/g, " ");
    const looseText = stripLatex(loose).replace(/\s+/g, " ").replace(/^[^,:]{1,20}:\s*/, "");
    if (looseText) {
      const where = at(s.end + loose.search(/\S/));
      for (const cert of splitSkills(looseText)) checkCert(cert, where);
    }
    blank(s.end, next);
  }

  // A section the validator could not read fails loudly instead of passing empty.
  const skillsSection = sections.find((s) => SKILLS_NAME.test(stripLatex(s.args[0])));
  if (skillsSection && checked.skills === 0) flag("coverage", "Skills section has no table the validator can read", at(skillsSection.at));
  if (certStarts.length && checked.certifications === 0)
    flag("coverage", "Certifications heading has no items the validator can read", at(certStarts[0].at));

  // Numbers, a paragraph at a time, so a sentence wrapped across source lines
  // keeps its context for the job-description rule.
  const bodyLines = blanked.join("").split("\n");
  const first = at(0);
  for (let i = 0; i < bodyLines.length; ) {
    const para: { text: string; line: number; from: number }[] = [];
    let joined = "";
    for (; i < bodyLines.length && stripLatex(bodyLines[i]); i++) {
      para.push({ text: stripLatex(bodyLines[i]), line: first + i, from: joined.length });
      joined += `${stripLatex(bodyLines[i])} `;
    }
    if (para.length) checkNumbers(joined, (index) => [...para].reverse().find((p) => p.from <= index)!.line);
    else i++;
  }

  findings.sort((x, y) => x.line - y.line);
  return { findings, checked };
}

if (import.meta.main) {
  const [resumePath, mcdPath, ...extra] = process.argv.slice(2);
  if (!resumePath || !mcdPath) {
    console.error("Usage: bun tools/validate.ts <resume.tex|resume.txt> <Master_Career_Document.md> [extra sources...]");
    process.exit(2);
  }
  let resume: string;
  let mcd: string;
  let extraSources: string[];
  try {
    resume = readFileSync(resumePath, "utf8");
    mcd = readFileSync(mcdPath, "utf8");
    extraSources = extra.map((p) => readFileSync(p, "utf8"));
  } catch (err) {
    console.error(`Cannot read input: ${(err as Error).message}`);
    process.exit(2);
  }
  const format = resumePath.endsWith(".tex") ? "tex" : "text";
  let result: Result;
  try {
    result = validate(resume, mcd, { format, extraSources });
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
  const { findings, checked } = result;
  const summary = Object.entries(checked)
    .map(([k, v]) => `${v} ${k}`)
    .join(", ");
  const sources = [mcdPath, ...extra].join(" + ");
  if (findings.length) {
    console.error(`FAIL: ${findings.length} claim(s) in ${resumePath} are not in ${sources}\n`);
    for (const f of findings) console.error(`  ${resumePath}:${f.line}  [${f.kind}] ${f.token}\n      ${f.context}`);
    console.error(`\nChecked ${summary}.`);
    process.exit(1);
  }
  console.log(`PASS: every checked claim in ${resumePath} traces to ${sources} (${summary}).`);
}
