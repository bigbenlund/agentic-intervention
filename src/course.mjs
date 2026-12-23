// Server-side steps for a course: roster, syllabus, weekly upload → anonymize → numbers → report → dashboard.
// Every step's result is recorded, and a failed check stops the steps after it.
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, access, appendFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as vault from "./vault.mjs";
import { parseCsv } from "./csv.mjs";
import { parseRoster } from "./identity.mjs";
import { ingestWeek } from "./ingest.mjs";
import { extractText, redact, findLeaks, isWeakOcr } from "./anonymize.mjs";
import { extractSyllabus, checkSyllabus, mapItems, mapItemsFallback } from "./syllabus-agent.mjs";
import { writeReport, weekPayload } from "./report-agent.mjs";
import { detect, LISTS } from "./detect-agent.mjs";
import { preflight, checkReport, checkDecisions } from "./checks.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PY = process.env.PYTHON ?? "python3";
const exists = (p) => access(p).then(() => true, () => false);
const readJson = async (p, fallback = null) => (await exists(p)) ? JSON.parse(await readFile(p, "utf8")) : fallback;
const config = () => readJson(join(ROOT, "pipeline", "config.json"));

// Agent calls go through here so tests can swap in a fake.
export const agents = { extractSyllabus, mapItems, detect, writeReport, opts: undefined };

function python(script, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(PY, [join(ROOT, "pipeline", script), ...args], { cwd: ROOT });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${script} failed: ${err.trim().split("\n").pop()}`))));
  });
}

export async function uploadRoster(cid, csvText) {
  const { students, errors } = parseRoster(parseCsv(csvText));
  if (errors.length) return { errors };
  return vault.saveRoster(cid, students);
}

// Syllabus file → redacted text → the agent's reading, saved as an unconfirmed draft for the teacher to check.
export async function uploadSyllabus(cid, fileName, buffer) {
  await vault.saveSyllabusOriginal(cid, fileName, buffer);
  const { text, ocrConfidence, unreadableImages } = await extractText(buffer, fileName);
  if (isWeakOcr(ocrConfidence, unreadableImages)) return { errors: ["This syllabus couldn't be read reliably. Upload a typed PDF, Word or text file."] };
  const roster = await vault.loadRedactionRoster(cid);
  const redacted = redact(text, roster);
  if (findLeaks(redacted, roster).length) return { errors: ["The syllabus still contains a name or email after redaction, so it wasn't sent. Remove it and upload again."] };
  const dir = vault.anonDir(cid);
  await writeFile(join(dir, "syllabus.txt"), redacted);
  let draft;
  try {
    draft = await agents.extractSyllabus(redacted, agents.opts);
  } catch (e) {
    draft = { categories: [], letter_scale: [], pass_letter: null, late_policy: { accepted: "unclear", penalty_pct: null, window_days: null },
      uncertain: [], confirmed: false, source: "manual", problems: [`The syllabus couldn't be read automatically (${e.message}). Enter the weights below.`] };
  }
  await vault.writeAtomic(join(dir, "syllabus.json"), JSON.stringify(draft, null, 2));
  return { errors: [], syllabus: draft };
}

export async function saveSyllabus(cid, input) {
  const s = {
    categories: (input.categories ?? []).filter((c) => String(c.name ?? "").trim()).map((c) => ({
      name: String(c.name).trim(), weight: Number(c.weight) || 0,
      drop_lowest: Math.max(0, parseInt(c.drop_lowest, 10) || 0),
      expected_items: c.expected_items === "" || c.expected_items == null ? null : Math.max(0, parseInt(c.expected_items, 10) || 0),
    })),
    letter_scale: (input.letter_scale ?? []).filter((l) => String(l.letter ?? "").trim()).map((l) => ({ letter: String(l.letter).trim(), min: Number(l.min) }))
      .sort((a, b) => b.min - a.min),
    pass_letter: input.pass_letter || null,
    late_policy: {
      accepted: ["yes", "no", "unclear"].includes(input.late_policy?.accepted) ? input.late_policy.accepted : "unclear",
      penalty_pct: input.late_policy?.penalty_pct === "" || input.late_policy?.penalty_pct == null ? null : Number(input.late_policy.penalty_pct),
      window_days: input.late_policy?.window_days === "" || input.late_policy?.window_days == null ? null : Number(input.late_policy.window_days),
    },
  };
  const problems = checkSyllabus(s);
  if (problems.length) return { errors: problems };
  const prev = await readJson(join(vault.anonDir(cid), "syllabus.json"), {});
  const saved = { ...s, uncertain: prev.uncertain ?? [], source: prev.source ?? "manual", confirmed: true, confirmed_at: new Date().toISOString() };
  await vault.writeAtomic(join(vault.anonDir(cid), "syllabus.json"), JSON.stringify(saved, null, 2));
  // Category names may have changed: map every item again on the next run.
  if (JSON.stringify(prev.categories?.map((c) => c.name)) !== JSON.stringify(saved.categories.map((c) => c.name))) {
    await vault.writeAtomic(join(vault.anonDir(cid), "item_map.json"), "{}");
  }
  return { errors: [], syllabus: saved };
}

// Distinct gradebook items not yet matched to a syllabus category, from the anonymized table.
async function newItems(cid, itemMap) {
  const { records } = parseCsv(await readFile(join(vault.anonDir(cid), "student_items_long.csv"), "utf8"));
  const seen = new Map();
  for (const r of records) if (!seen.has(r.item_name) && !(r.item_name in itemMap)) seen.set(r.item_name, r);
  return [...seen.values()].map(({ item_name, category, max_points, due_date_iso }) => ({ item_name, category, max_points, due_date_iso }));
}

async function mapNewItems(cid) {
  const dir = vault.anonDir(cid);
  const syl = await readJson(join(dir, "syllabus.json"));
  if (!syl?.confirmed) return { skipped: "no confirmed syllabus" };
  const itemMap = await readJson(join(dir, "item_map.json"), {});
  const items = await newItems(cid, itemMap);
  if (!items.length) return { mapped: 0 };
  const names = syl.categories.map((c) => c.name);
  let mapped, how = "agent";
  try {
    mapped = await agents.mapItems(names, items, agents.opts);
  } catch {
    mapped = mapItemsFallback(names, items, (await config()).exclude_item_patterns);
    how = "fallback";
  }
  await vault.writeAtomic(join(dir, "item_map.json"), JSON.stringify({ ...itemMap, ...mapped }, null, 2));
  return { mapped: Object.keys(mapped).length, unmapped: items.length - Object.keys(mapped).length, how };
}

export async function itemMap(cid) {
  const dir = vault.anonDir(cid);
  const map = await readJson(join(dir, "item_map.json"), {});
  const pending = (await exists(join(dir, "student_items_long.csv"))) ? (await newItems(cid, map)).map((i) => i.item_name) : [];
  return { map, pending };
}

export async function saveItemMap(cid, edits) {
  const dir = vault.anonDir(cid);
  const syl = await readJson(join(dir, "syllabus.json"), {});
  const names = new Set((syl.categories ?? []).map((c) => c.name));
  const map = await readJson(join(dir, "item_map.json"), {});
  for (const [item, cat] of Object.entries(edits ?? {})) map[item] = names.has(cat) ? cat : null;
  await vault.writeAtomic(join(dir, "item_map.json"), JSON.stringify(map, null, 2));
  return { errors: [] };
}

let running = new Set();

// One weekly export, start to finish. Returns every step's outcome.
export async function runWeek(cid, { grades, content, exportedAt }) {
  if (running.has(cid)) return { errors: ["This course is already processing an upload."] };
  running.add(cid);
  const steps = [];
  const step = (name, ok, detail) => steps.push({ name, ok, ...detail });
  try {
    const cutoff = new Date(exportedAt);
    if (Number.isNaN(cutoff.getTime())) return { errors: ["Enter when the data was exported."] };
    const stamp = exportedAt.slice(0, 16);
    await vault.saveUpload(cid, stamp, { "grades.csv": grades, "content.csv": content, "meta.json": JSON.stringify({ exportedAt }) });

    const ing = await ingestWeek(cid, { grades, content });
    step("anonymize", !ing.errors.length, ing.errors.length ? { errors: ing.errors, leaks: ing.leaks?.length } : { summary: ing.summary });
    if (ing.errors.length) return { errors: ing.errors, steps };

    step("match items to syllabus", true, await mapNewItems(cid));

    const reports = vault.reportsDir(cid);
    await mkdir(reports, { recursive: true });
    await writeFile(join(reports, "course.json"), JSON.stringify({ title: (await vault.loadCourse(cid)).title }));
    let run;
    try {
      run = JSON.parse((await python("run_week.py", ["--course-dir", vault.anonDir(cid), "--out-dir", reports, "--cutoff", stamp])).trim().split("\n").pop());
      step("numbers", true, run);
    } catch (e) {
      step("numbers", false, { errors: [e.message] });
      return { errors: [e.message], steps };
    }
    if ((await config()).detection?.by === "agent") {
      const d = await detection(cid, run.week_dir, stamp);
      step("detect", d.ok, d);
    }
    const result = await report(cid, run.week_dir);
    step("report", result.ok, result);
    await buildDashboard();
    step("dashboard", true, {});
    return { errors: [], steps, week_end: run.week_end };
  } finally {
    running.delete(cid);
    await vault.writeAtomic(join(vault.anonDir(cid), "last_run.json"), JSON.stringify({ at: new Date().toISOString(), steps }, null, 2)).catch(() => {});
  }
}

// The agent decides who is on Reach out and Keep an eye on. Tried twice; if it still fails its checks, the rules' lists stand.
export async function detection(cid, weekDir, stamp) {
  const snapshot = await readJson(join(weekDir, "snapshot.json"));
  const reports = dirname(weekDir);
  const roster = await vault.loadRedactionRoster(cid);
  const path = join(weekDir, "decisions.json");
  const args = ["--course-dir", vault.anonDir(cid), "--out-dir", reports];
  let result;
  try {
    const week = await python("review_payload.py", [...args, "--week-end", snapshot.week_end]);
    const activeIds = [...week.matchAll(/^([0-9a-f]{8})$/gm)].map((m) => m[1]);
    const last = snapshot.previous_report_week && (await readJson(join(reports, snapshot.previous_report_week, "decisions.json")));
    const lastWeek = last?.ok ? last.students.filter((s) => s.list !== "none").map((s) => `${s.id} ${s.list === "priority" ? "reach_out" : "keep_an_eye_on"}: ${s.reason}`).join("\n") : "";
    const pre = preflight([week, lastWeek], roster);
    if (!pre.ok) result = pre;
    for (let tries = 0; pre.ok && tries < 2 && !result?.ok; tries++) {
      try {
        const out = await agents.detect({ week, lastWeek }, agents.opts);
        result = checkDecisions(out, activeIds, roster);
        if (result.ok) result.students = out.students.map(({ id, decision, reason }) => ({ id, list: LISTS[decision], reason: reason.trim() }));
      } catch (e) {
        result = { ok: false, failures: [`The agent couldn't run: ${e.message}`], warnings: [] };
      }
    }
    await writeFile(path, JSON.stringify(result, null, 2));
    if (result.ok) await python("run_week.py", [...args, "--cutoff", stamp, "--decisions", path]);
  } catch (e) {
    result = { ok: false, failures: [`Detection failed: ${e.message}`], warnings: [] };
    await writeFile(path, JSON.stringify(result, null, 2));
  }
  const { students, ...outcome } = result;
  return { warnings: [], ...outcome, flagged: students?.filter((s) => s.list !== "none").length };
}

// Writes the week's check-in. A failed check keeps the report off the dashboard; the lists still show.
export async function report(cid, weekDir) {
  const snapshot = await readJson(join(weekDir, "snapshot.json"));
  const reports = dirname(weekDir);
  const prev = snapshot.previous_report_week ? join(reports, snapshot.previous_report_week, "report.md") : null;
  const lastReport = prev && (await exists(prev)) ? await readFile(prev, "utf8") : "";
  const notesPath = join(reports, "observations.md");
  const notes = (await exists(notesPath)) ? await readFile(notesPath, "utf8") : "";
  const roster = await vault.loadRedactionRoster(cid);
  const week = weekPayload(snapshot, (await vault.loadCourse(cid)).title);

  const pre = preflight([JSON.stringify(week), lastReport, notes], roster);
  let result;
  if (!pre.ok) result = { ok: false, failures: pre.failures, warnings: [] };
  else {
    try {
      const out = await agents.writeReport({ week, lastReport, notes }, agents.opts);
      const checks = checkReport(out, snapshot, roster);
      result = { ok: checks.ok, failures: checks.failures, warnings: checks.warnings };
      if (checks.ok) {
        await writeFile(join(weekDir, "report.md"), out.report.trim() + "\n");
        await writeFile(join(weekDir, "outreach.json"), JSON.stringify(checks.outreach, null, 2));
        const header = `## Week ${snapshot.week_number} (${snapshot.week_end})`;
        const body = out.notes.trim().startsWith("## ") ? out.notes.trim() : `${header}\n${out.notes.trim()}`;
        await appendFile(notesPath, (notes ? "\n" : "# Notes\n\n") + body + "\n");
      }
    } catch (e) {
      result = { ok: false, failures: [`The report couldn't be written: ${e.message}`], warnings: [] };
    }
  }
  await writeFile(join(weekDir, "checks.json"), JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2));
  return result;
}

export const buildDashboard = () => python("build_dashboard.py", ["--reports-dir", vault.REPORTS, "--out", join(vault.REPORTS, "dashboard.html")]).catch(() => {});

export async function courseState(cid) {
  const c = await vault.loadCourse(cid);
  const dir = vault.anonDir(cid);
  return {
    id: cid, title: c.title, teacher: c.teacher,
    students: (await vault.loadStudents(cid)).length,
    syllabus: await readJson(join(dir, "syllabus.json")),
    uploads: await vault.listUploads(cid),
    lastRun: await readJson(join(dir, "last_run.json")),
  };
}
