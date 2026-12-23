// The only module that reads data/private/ (rosters, keys, pseudonym maps, raw uploads).
// Never import this from an agent module.
import { mkdir, readFile, writeFile, readdir, rename, access } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { newKey, assignPids } from "./pseudonym.mjs";
import { validateStudents } from "./identity.mjs";

export const DATA = resolve(process.env.ONR_DATA ?? new URL("../data", import.meta.url).pathname);
const PRIVATE = join(DATA, "private");
export const anonDir = (cid) => join(DATA, "anon", checkId(cid));
export const reportsDir = (cid) => join(DATA, "reports", checkId(cid));
export const REPORTS = join(DATA, "reports");
const priv = (cid, ...p) => join(PRIVATE, checkId(cid), ...p);

function checkId(cid) {
  if (!/^c[0-9a-f]{8}$/.test(cid)) throw new Error("unknown course");
  return cid;
}

const exists = (p) => access(p).then(() => true, () => false);
const readJson = async (p, fallback) => (await exists(p)) ? JSON.parse(await readFile(p, "utf8")) : fallback;
// Write to a temp file and rename, so a crash never leaves half a file.
export async function writeAtomic(p, data) {
  const tmp = `${p}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, p);
}
const writeJson = (p, v) => writeAtomic(p, JSON.stringify(v, null, 2));

let queue = Promise.resolve();
// All private writes run one at a time.
const queued = (fn) => (queue = queue.then(fn, fn));

export async function listCourses() {
  await mkdir(PRIVATE, { recursive: true });
  const ids = (await readdir(PRIVATE)).filter((d) => /^c[0-9a-f]{8}$/.test(d));
  const courses = await Promise.all(ids.map(async (id) => ({ id, ...(await readJson(priv(id, "course.json"), {})) })));
  return courses.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}

export const loadCourse = async (cid) => {
  const c = await readJson(priv(cid, "course.json"), null);
  if (!c) throw new Error("unknown course");
  return { id: cid, ...c };
};

export const createCourse = ({ title, teacher }) => queued(async () => {
  const id = "c" + randomBytes(4).toString("hex");
  await mkdir(priv(id, "uploads"), { recursive: true });
  await mkdir(anonDir(id), { recursive: true });
  await writeFile(priv(id, "key"), newKey(), { mode: 0o600 });
  await writeJson(priv(id, "course.json"), { title, teacher, createdAt: new Date().toISOString() });
  await writeJson(join(anonDir(id), "course.json"), { title }); // the title is the only course field outside private/
  return id;
});

export const updateCourse = (cid, fields) => queued(async () => {
  const c = await loadCourse(cid);
  const { id, ...rest } = { ...c, ...fields };
  await writeJson(priv(cid, "course.json"), rest);
  await writeJson(join(anonDir(cid), "course.json"), { title: rest.title });
});

export const loadStudents = (cid) => readJson(priv(cid, "roster.json"), []);
export const loadPids = (cid) => readJson(priv(cid, "pids.json"), {});

// Everyone whose identifiers are redacted, in the shape anonymize.mjs expects (teacher included).
export async function loadRedactionRoster(cid) {
  const { teacher } = await loadCourse(cid);
  const t = teacher?.email ? [{ role: "teacher", firstName: teacher.firstName, lastName: teacher.lastName, email: teacher.email }] : [];
  return [...t, ...(await loadStudents(cid))];
}

// Replaces the roster. Pseudonyms of returning students never change; removed students keep theirs in pids.json.
export const saveRoster = (cid, students) => queued(async () => {
  const { teacher } = await loadCourse(cid);
  const errors = validateStudents(students, teacher);
  if (errors.length) return { errors };
  const key = (await readFile(priv(cid, "key"), "utf8")).trim();
  const before = await loadPids(cid);
  const pids = assignPids(key, students.map((s) => s.studentId), before);
  await writeJson(priv(cid, "roster.json"), students);
  await writeJson(priv(cid, "pids.json"), pids);
  const old = new Set(Object.keys(before));
  return { errors: [], count: students.length, added: students.filter((s) => !old.has(s.studentId)).length };
});

// pid → name, for the teacher's screen only.
export async function namesByPid(cid) {
  const pids = await loadPids(cid);
  return Object.fromEntries((await loadStudents(cid)).map((s) => [pids[s.studentId], { first: s.firstName, last: s.lastName }]));
}

// Keeps every raw upload, so a week can be re-ingested after a roster fix.
export const saveUpload = (cid, stamp, files) => queued(async () => {
  const dir = priv(cid, "uploads", stamp.replace(/[^0-9T-]/g, ""));
  await mkdir(dir, { recursive: true });
  for (const [name, data] of Object.entries(files)) if (data !== undefined) await writeAtomic(join(dir, name), data);
  return dir;
});

export async function listUploads(cid) {
  const dir = priv(cid, "uploads");
  return (await exists(dir)) ? (await readdir(dir)).sort() : [];
}

export async function readUpload(cid, stamp, name) {
  const p = priv(cid, "uploads", stamp.replace(/[^0-9T-]/g, ""), name);
  return (await exists(p)) ? readFile(p, "utf8") : undefined;
}

export const saveSyllabusOriginal = (cid, name, buffer) => queued(async () => {
  await mkdir(priv(cid, "syllabus"), { recursive: true });
  await writeAtomic(priv(cid, "syllabus", name.replace(/[^\w.-]/g, "_")), buffer);
});
