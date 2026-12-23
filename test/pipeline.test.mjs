import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ONR_DATA = await mkdtemp(join(tmpdir(), "onr-test-"));
const vault = await import("../src/vault.mjs");
const course = await import("../src/course.mjs");
const { assignPids, newKey } = await import("../src/pseudonym.mjs");
const { parseCsv, toCsv } = await import("../src/csv.mjs");
const { checkReport, checkDecisions, preflight } = await import("../src/checks.mjs");
const { findLeaks } = await import("../src/anonymize.mjs");
const { fakeAgent, SAMPLE_SYLLABUS } = await import("./helpers/fake-agent.mjs");

const S = new URL("../sample-data/net210/", import.meta.url).pathname;
const read = (p) => readFile(join(S, p), "utf8");
const truth = (name) => read(`_truth/${name}.json`).then(JSON.parse);
const fake = fakeAgent({ syllabus: SAMPLE_SYLLABUS, itemCategories: await truth("item_categories") });
course.agents.opts = { query: fake.query };

async function newCourse() {
  const info = JSON.parse(await read("course.json"));
  const t = info.teacher;
  const cid = await vault.createCourse({ title: info.title, teacher: { firstName: t.first_name, lastName: t.last_name, email: t.email } });
  assert.deepEqual((await course.uploadRoster(cid, await read("roster.csv"))).errors, []);
  return cid;
}
const week = async (w) => ({
  grades: await read(`weeks/${w}/grades.csv`),
  content: await read(`weeks/${w}/content.csv`),
  exportedAt: JSON.parse(await read(`weeks/${w}/export.json`)).exported_at,
});
async function* files(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* files(p); else yield p;
  }
}

test("pseudonyms are stable, keyed and never a plain hash of the ID", () => {
  const key = newKey();
  const ids = ["800123401", "800123402", "800123403"];
  const a = assignPids(key, ids);
  assert.deepEqual(assignPids(key, [...ids].reverse(), {}), a);
  assert.equal(new Set(Object.values(a)).size, 3);
  assert.notEqual(assignPids(newKey(), ids)["800123401"], a["800123401"]);
  assert.notEqual(a["800123401"], createHash("sha256").update("800123401").digest("hex").slice(0, 8));
  const more = assignPids(key, [...ids, "800123404"], a);
  for (const id of ids) assert.equal(more[id], a[id]);
});

test("re-uploading the roster keeps every student's pseudonym", async () => {
  const cid = await newCourse();
  const before = await vault.loadPids(cid);
  const { header, records } = parseCsv(await read("roster.csv"));
  await course.uploadRoster(cid, toCsv(header, records.reverse()));
  assert.deepEqual(await vault.loadPids(cid), before);
});

test("an upload with a row that matches no one is refused and changes nothing", async () => {
  const cid = await newCourse();
  const w = await week("2026-03-02");
  assert.deepEqual((await course.runWeek(cid, w)).errors, []);
  const anon = join(vault.anonDir(cid), "student_items_long.csv");
  const kept = await readFile(anon, "utf8");
  const stranger = w.grades.split("\n")[0] + "\n999999999,Zed,Quist,zquist,zed.quist@stateu.edu,Homework 9,Assignment,10,5,,,,,,,,,,,\n";
  const r = await course.runWeek(cid, { ...w, grades: w.grades + stranger.split("\n")[1] + "\n" });
  assert.match(r.errors.join(" "), /match no one on the roster/);
  assert.equal(await readFile(anon, "utf8"), kept);
});

test("identifiers redaction misses fail the whole upload closed", async () => {
  const cid = await newCourse();
  const w = await week("2026-03-02");
  const [first] = parseCsv(await read("roster.csv")).records;
  const lines = w.grades.trimEnd().split("\n");
  // A name run together survives redact() but not findLeaks().
  const sneaky = lines[1].replace("Syllabus Quiz", `Slides PhotoBy${first.first_name}${first.last_name}`);
  const r = await course.runWeek(cid, { ...w, grades: [...lines, sneaky].join("\n") + "\n" });
  assert.match(r.errors.join(" "), /still contain/);
  // A student ID typed into a number column.
  const cols = parseCsv(w.grades).header;
  const rec = parseCsv(w.grades).records[1];
  rec.score = first.student_id;
  const r2 = await course.runWeek(cid, { ...w, grades: toCsv(cols, [...parseCsv(w.grades).records, rec]) });
  assert.match(r2.errors.join(" "), /still contain/);
});

let cid, students;
before(async () => {
  cid = await newCourse();
  const syl = await course.uploadSyllabus(cid, "syllabus.txt", await readFile(join(S, "syllabus.txt")));
  assert.deepEqual(syl.errors, []);
  assert.deepEqual((await course.saveSyllabus(cid, syl.syllabus)).errors, []);
  for (const w of (await readdir(join(S, "weeks"))).sort()) {
    const r = await course.runWeek(cid, await week(w));
    assert.deepEqual(r.errors, [], w);
    assert.ok(r.steps.every((s) => s.ok), `${w}: ${JSON.stringify(r.steps.filter((s) => !s.ok))}`);
  }
  students = await vault.loadStudents(cid);
});

test("the syllabus reaches the agent without the instructor's name or email", () => {
  const prompt = fake.calls.find((c) => c.options.outputFormat.schema.required.includes("categories")).prompt;
  assert.doesNotMatch(prompt, /Marchetti/i);
  assert.match(prompt, /Midterm exam\s+20%/);
});

test("nothing outside data/private holds a student or teacher identifier", async () => {
  const roster = await vault.loadRedactionRoster(cid);
  const terms = roster.flatMap((p) => [p.email, p.email.split("@")[0], `${p.firstName} ${p.lastName}`, p.lastName, ...(p.studentId ? [p.studentId] : [])]);
  for (const dir of [join(vault.DATA, "anon"), vault.REPORTS]) {
    for await (const f of files(dir)) {
      const text = await readFile(f, "utf8");
      for (const t of terms) assert.ok(!new RegExp(`(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(text), `${t} in ${f}`);
    }
  }
});

test("every agent call is locked down and gets no identifiers", async () => {
  const roster = await vault.loadRedactionRoster(cid);
  assert.ok(fake.calls.length > 17);
  for (const { prompt, options } of fake.calls) {
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.allowedTools, []);
    assert.deepEqual(options.mcpServers, {});
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.equal(options.persistSession, false);
    assert.equal((await options.canUseTool()).behavior, "deny");
    assert.deepEqual(findLeaks(prompt, roster, { firstNames: false, zones: false }), []);
  }
});

test("end-of-term grades match the gradebook for every student", async () => {
  const final = await truth("final_weighted_percent");
  const pids = await vault.loadPids(cid);
  const weeks = (await readdir(vault.reportsDir(cid))).filter((d) => /^\d{4}-/.test(d)).sort();
  const { records } = parseCsv(await readFile(join(vault.reportsDir(cid), weeks.at(-1), "students.csv"), "utf8"));
  const byPid = Object.fromEntries(records.map((r) => [r.student_id_hash, r]));
  for (const s of students) {
    const r = byPid[pids[s.studentId]];
    assert.ok(Math.abs(Number(r.grade_current) - final[s.studentId]) < 0.05, `${s.studentId}: ${r.grade_current} vs ${final[s.studentId]}`);
    assert.equal(Number(r.grade_best), Number(r.grade_current));
  }
});

test("reports, outreach drafts and the dashboard are written", async () => {
  const dir = vault.reportsDir(cid);
  const weeks = (await readdir(dir)).filter((d) => /^\d{4}-/.test(d)).sort();
  const last = join(dir, weeks.at(-1));
  assert.match(await readFile(join(last, "report.md"), "utf8"), /## Reach out this week/);
  const outreach = JSON.parse(await readFile(join(last, "outreach.json"), "utf8"));
  const snap = JSON.parse(await readFile(join(last, "snapshot.json"), "utf8"));
  assert.deepEqual(outreach.map((o) => o.id).sort(), [...snap.priority, ...snap.options].map((e) => e.id).sort());
  assert.ok((await stat(join(vault.REPORTS, "dashboard.html"))).size > 10000);
  assert.match(await readFile(join(dir, "observations.md"), "utf8"), /## Week 17/);
});

test("report checks block unknown IDs and identifiers, and warn on jargon", async () => {
  const roster = await vault.loadRedactionRoster(cid);
  const snapshot = { priority: [{ id: "1a2b3c4d" }], watch: [], slipping: [], cleared: [], no_activity: [] };
  const base = { report: "## This week in brief\n**1a2b3c4d** missed work.", notes: "", outreach: [{ id: "1a2b3c4d", subject: "Hi", body: "Hi {{first_name}}" }] };
  assert.equal(checkReport(base, snapshot, roster).ok, true);
  assert.equal(checkReport({ ...base, report: base.report + " Also 9f8e7d6c." }, snapshot, roster).ok, false);
  const s = students[0];
  assert.equal(checkReport({ ...base, report: `${base.report} ${s.firstName} ${s.lastName}` }, snapshot, roster).ok, false);
  assert.match(checkReport({ ...base, report: base.report + " Their percentile fell." }, snapshot, roster).warnings.join(), /percentile/);
  assert.equal(preflight([`email ${s.email}`], roster).ok, false);
});

test("agent modules never import identity data", async () => {
  for (const f of ["agent.mjs", "syllabus-agent.mjs", "report-agent.mjs", "detect-agent.mjs", "checks.mjs"]) {
    const src = await readFile(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from\s+["'][^"']*(vault|ingest|course|identity)\.mjs/, f);
  }
});

const weekFile = async (w, name) => JSON.parse(await readFile(join(vault.reportsDir(cid), w, name), "utf8"));

test("the agent makes the lists, with its reasons, and the rules' lists are kept for comparison", async () => {
  const snap = await weekFile("2026-03-08", "snapshot.json"), dec = await weekFile("2026-03-08", "decisions.json");
  assert.equal(snap.decided_by, "agent");
  assert.deepEqual(snap.priority.map((e) => e.id), dec.students.filter((s) => s.list === "priority").map((s) => s.id));
  assert.ok(snap.priority.every((e) => /turned in/.test(e.agent_reason)));
  assert.ok([...snap.priority, ...snap.watch].every((e) => ["priority", "watch", "none"].includes(e.rules_tier)));
  const prompt = fake.calls.find((c) => c.options.outputFormat.schema.required.includes("students")).prompt;
  assert.doesNotMatch(prompt, /rules:/);
});

test("a student who can no longer pass is flagged whatever the agent says", async () => {
  const last = "2026-05-03";
  const before = await weekFile(last, "snapshot.json");
  assert.ok(before.options.length > 0);
  fake.detect = (out) => ({ students: out.students.map((s) => ({ ...s, decision: "not_flagged", reason: "" })) });
  const r = await course.detection(cid, join(vault.reportsDir(cid), last), "2026-05-04T09:00");
  fake.detect = null;
  assert.equal(r.ok, true);
  const after = await weekFile(last, "snapshot.json");
  assert.deepEqual([after.priority.length, after.watch.length], [0, 0]);
  assert.deepEqual(after.options.map((e) => e.id), before.options.map((e) => e.id));
});

test("a bad detection run is retried, then the rules' lists stand", async () => {
  const c = await newCourse();
  await course.uploadSyllabus(c, "syllabus.txt", await readFile(join(S, "syllabus.txt")));
  await course.saveSyllabus(c, SAMPLE_SYLLABUS);
  const n = fake.calls.length;
  fake.detect = (out) => ({ students: out.students.slice(1) });
  const r = await course.runWeek(c, await week("2026-03-09"));
  fake.detect = null;
  assert.equal(r.steps.find((s) => s.name === "detect").ok, false);
  assert.equal(fake.calls.slice(n).filter((x) => x.options.outputFormat.schema.required.includes("students")).length, 2);
  const snap = JSON.parse(await readFile(join(vault.reportsDir(c), r.week_end, "snapshot.json"), "utf8"));
  assert.equal(snap.decided_by, "rules");
  assert.ok(snap.priority.length > 0);
});

test("detection checks reject skipped, unknown and repeated students, missing reasons and names", async () => {
  const roster = await vault.loadRedactionRoster(cid), ids = ["1a2b3c4d", "9f8e7d6c"];
  const ok = [{ id: ids[0], decision: "reach_out", reason: "Two labs not turned in." }, { id: ids[1], decision: "not_flagged", reason: "" }];
  const run = (students) => checkDecisions({ students }, ids, roster).ok;
  assert.equal(run(ok), true);
  assert.equal(run(ok.slice(1)), false);
  assert.equal(run([...ok, ok[0]]), false);
  assert.equal(run([...ok, { id: "0000000a", decision: "not_flagged", reason: "" }]), false);
  assert.equal(run([{ ...ok[0], reason: "" }, ok[1]]), false);
  assert.equal(run([{ ...ok[0], reason: `${students[0].firstName} ${students[0].lastName} missed a lab.` }, ok[1]]), false);
});
