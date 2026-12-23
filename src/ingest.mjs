// Raw weekly export → pseudonymized tables the pipeline reads. Runs server-side with the vault.
// Every identity column is dropped, each row's student becomes their pseudonym, free text is redacted,
// and every output value is leak-checked. Any leak or unmatched row fails the whole upload.
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { parseCsv, toCsv } from "./csv.mjs";
import { identityColumns, makeResolver } from "./identity.mjs";
import { redact, findLeaks, REDACTED } from "./anonymize.mjs";
import { anonDir, loadStudents, loadPids, loadRedactionRoster, writeAtomic } from "./vault.mjs";

// Only these columns survive. Anything else (feedback text, notes, extra identity columns) is dropped.
export const SCHEMA = {
  items: {
    file: "student_items_long.csv",
    required: ["item_name", "max_points"],
    columns: {
      item_name: "text", category: "text", max_points: "number", score: "number", percent: "number",
      due_date_iso: "date", attempt_date_iso: "date", days_offset: "number", timeliness_status: "enum",
      attempts_submitted: "number", opened_on_iso: "date", opened_late: "bool", status_raw: "text", feedback_present: "bool",
    },
  },
  content: {
    file: "student_content_long.csv",
    required: ["name"],
    columns: { level: "number", type: "text", name: "text", status: "enum", timestamp_iso: "date" },
  },
};
const ENUMS = {
  timeliness_status: ["on_time", "late", "missing", "submitted_multi"],
  status: ["unopened", "started", "completed", "marked_complete"],
};
// Text whose distinct values name things (items, pages); two different raw names must stay two names.
const NAMING = new Set(["item_name", "name"]);

const header = (h) => h.trim().toLowerCase().replace(/[\s-]+/g, "_");

function cleanValue(type, col, v) {
  v = String(v ?? "").trim();
  if (v === "") return "";
  if (type === "number") return Number.isFinite(Number(v)) ? String(Number(v)) : "";
  if (type === "bool") return /^(true|yes|1)$/i.test(v) ? "True" : /^(false|no|0)$/i.test(v) ? "False" : "";
  if (type === "date") return Number.isNaN(Date.parse(v)) ? "" : v.replace(" ", "T").slice(0, 19);
  if (type === "enum") return ENUMS[col].includes(v.toLowerCase()) ? v.toLowerCase() : "";
  return v;
}

// Redacts each distinct value once. If two different values redact to the same text, they get suffixes,
// so "Peer review: Maya Chen" and "Peer review: Liam Kim" stay two items.
function redactColumn(values, roster, naming) {
  const out = new Map(), seen = new Map();
  for (const v of [...new Set(values)].sort()) {
    if (!v) { out.set(v, v); continue; }
    let r = redact(v, roster);
    if (naming && r !== v) {
      const n = (seen.get(r) ?? 0) + 1;
      seen.set(r, n);
      if (n > 1) r = `${r} (${n})`;
    }
    out.set(v, r);
  }
  return out;
}

export function anonymizeTable(kind, text, { students, pids, roster }) {
  const spec = SCHEMA[kind];
  const { header: rawHeader, records } = parseCsv(text);
  const ident = identityColumns(rawHeader);
  const errors = [];
  if (!Object.keys(ident).length) errors.push(`${kind}: no student column (student ID, email, username or name).`);
  const colOf = Object.fromEntries(rawHeader.map((h) => [header(h), h]));
  for (const r of spec.required) if (!colOf[r]) errors.push(`${kind}: missing column "${r}".`);
  if (errors.length) return { errors };

  const resolve = makeResolver(students);
  const unmatched = [];
  const rows = [];
  records.forEach((rec, i) => {
    const s = resolve(rec, ident);
    if (!s) { unmatched.push(i + 2); return; }
    const row = { student_id_hash: pids[s.studentId] };
    for (const [col, type] of Object.entries(spec.columns)) row[col] = cleanValue(type, col, colOf[col] ? rec[colOf[col]] : "");
    rows.push(row);
  });
  if (unmatched.length) {
    errors.push(`${kind}: ${unmatched.length} row(s) match no one on the roster (rows ${unmatched.slice(0, 10).join(", ")}${unmatched.length > 10 ? ", …" : ""}). Update the roster and upload again.`);
    return { errors };
  }

  let redacted = 0;
  for (const [col, type] of Object.entries(spec.columns)) {
    if (type !== "text") continue;
    const map = redactColumn(rows.map((r) => r[col]), roster, NAMING.has(col));
    for (const r of rows) {
      const v = map.get(r[col]);
      if (v !== r[col]) redacted++;
      r[col] = v;
    }
  }
  if (kind === "items") fillDaysOffset(rows);

  // Independent check of every distinct output value. Fails closed.
  const leaks = [];
  for (const [col, type] of Object.entries(spec.columns)) {
    for (const v of new Set(rows.map((r) => r[col]))) {
      if (v && findLeaks(v, roster, { zones: type === "text" }).length) leaks.push({ column: col, value: v });
    }
  }
  if (leaks.length) {
    return { errors: [`${kind}: ${leaks.length} value(s) still contain a student or teacher identifier after redaction.`], leaks };
  }
  const dropped = rawHeader.filter((h) => !spec.columns[header(h)]);
  const columns = ["student_id_hash", ...Object.keys(spec.columns)];
  return { errors: [], csv: toCsv(columns, rows), rows: rows.length, students: new Set(rows.map((r) => r.student_id_hash)).size, redacted, dropped };
}

function fillDaysOffset(rows) {
  for (const r of rows) {
    if (r.days_offset || !r.due_date_iso || !r.attempt_date_iso) continue;
    r.days_offset = String(Math.round((Date.parse(r.attempt_date_iso) - Date.parse(r.due_date_iso)) / 864e5 * 1000) / 1000);
  }
}

const EMPTY_CONTENT = toCsv(["student_id_hash", ...Object.keys(SCHEMA.content.columns)], []);

// Anonymizes one weekly export and replaces the course's current tables. Nothing is written unless both pass.
export async function ingestWeek(cid, { grades, content }) {
  const ctx = { students: await loadStudents(cid), pids: await loadPids(cid), roster: await loadRedactionRoster(cid) };
  if (!ctx.students.length) return { errors: ["Upload the roster first."] };
  const items = anonymizeTable("items", grades, ctx);
  const cont = content ? anonymizeTable("content", content, ctx) : { errors: [], csv: EMPTY_CONTENT, rows: 0, redacted: 0, dropped: [] };
  const errors = [...items.errors, ...cont.errors];
  if (errors.length) return { errors, leaks: [...(items.leaks ?? []), ...(cont.leaks ?? [])] };

  const dir = anonDir(cid);
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, SCHEMA.items.file), items.csv);
  await writeAtomic(join(dir, SCHEMA.content.file), cont.csv);
  const summary = {
    rows: { grades: items.rows, content: cont.rows },
    students_in_export: items.students,
    students_on_roster: ctx.students.length,
    values_redacted: items.redacted + cont.redacted,
    columns_dropped: [...new Set([...items.dropped, ...cont.dropped])],
  };
  return { errors: [], summary };
}
