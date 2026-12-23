import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import * as vault from "./src/vault.mjs";
import * as course from "./src/course.mjs";
import { ReadError } from "./src/extract.mjs";

const PORT = Number(process.env.PORT ?? 3100);
const HOST = "127.0.0.1"; // no login, so only this machine may connect
const PUBLIC_DIR = new URL("./public/", import.meta.url).pathname;
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript" };
const MAX_BODY_BYTES = 60 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
// Our own messages are safe to show. System errors name local paths.
const isSafe = (err) => err instanceof HttpError || err instanceof ReadError || (err.constructor === Error && !err.code);

// Host stops DNS rebinding; Origin stops other sites posting from the teacher's browser.
function checkRequest(req) {
  const hosts = [`localhost:${server.address().port}`, `127.0.0.1:${server.address().port}`];
  if (!hosts.includes(req.headers.host)) throw new HttpError(403, "unknown host");
  const { origin } = req.headers;
  if (origin && !hosts.some((h) => origin === `http://${h}`)) throw new HttpError(403, "cross-site request refused");
}

async function readBody(req) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "send JSON");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "upload is too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

const send = (res, status, body, type = "application/json") => {
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "x-frame-options": "DENY", "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body) : body);
};
const fail = (r) => { if (r.errors?.length) throw Object.assign(new HttpError(422, r.errors.join(" ")), { detail: r }); return r; };
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
function teacherOf(t = {}) {
  const teacher = { firstName: str(t.firstName, 60), lastName: str(t.lastName, 60), email: str(t.email, 120).toLowerCase() };
  if (!teacher.firstName || !teacher.lastName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(teacher.email)) throw new HttpError(422, "Enter the instructor's first name, last name and email.");
  return teacher;
}

async function handleApi(req, parts) {
  const [, , , cid, action] = parts;
  const route = `${req.method} ${cid ? (action ? `:id/${action}` : ":id") : ""}`;
  switch (route) {
    case "GET ":
      return { courses: await vault.listCourses() };
    case "POST ": {
      const b = await readBody(req);
      if (!str(b.title)) throw new HttpError(422, "Enter a course title.");
      return { id: await vault.createCourse({ title: str(b.title), teacher: teacherOf(b.teacher) }) };
    }
    case "GET :id":
      return course.courseState(cid);
    case "PUT :id": {
      const b = await readBody(req);
      if (!str(b.title)) throw new HttpError(422, "Enter a course title.");
      await vault.updateCourse(cid, { title: str(b.title), teacher: teacherOf(b.teacher) });
      return course.courseState(cid);
    }
    case "POST :id/roster":
      return fail(await course.uploadRoster(cid, String((await readBody(req)).csv ?? "")));
    case "POST :id/syllabus": {
      const { fileName, fileBase64 } = await readBody(req);
      if (!/\.(pdf|docx?|txt|md)$/i.test(fileName ?? "")) throw new HttpError(422, "Upload the syllabus as a PDF, Word or text file.");
      return fail(await course.uploadSyllabus(cid, fileName, Buffer.from(String(fileBase64 ?? ""), "base64")));
    }
    case "PUT :id/syllabus":
      return fail(await course.saveSyllabus(cid, await readBody(req)));
    case "GET :id/items":
      return course.itemMap(cid);
    case "PUT :id/items":
      return fail(await course.saveItemMap(cid, (await readBody(req)).map));
    case "POST :id/weeks": {
      const b = await readBody(req);
      if (!b.grades) throw new HttpError(422, "Upload the grades export.");
      return fail(await course.runWeek(cid, { grades: String(b.grades), content: b.content ? String(b.content) : undefined, exportedAt: str(b.exportedAt, 40) }));
    }
    case "GET :id/people": {
      // Names for the teacher's own screen. Served only to pages from this server.
      const c = await vault.loadCourse(cid); // rejects an unknown course before the parallel reads start
      const [names, roster, pids] = await Promise.all([vault.namesByPid(cid), vault.loadStudents(cid), vault.loadPids(cid)]);
      const email = Object.fromEntries(roster.map((s) => [pids[s.studentId], s.email]));
      return {
        students: Object.fromEntries(Object.entries(names).map(([pid, n]) => [pid, { ...n, email: email[pid] }])),
        teacher: c.teacher ? `${c.teacher.firstName} ${c.teacher.lastName}` : null,
      };
    }
    default:
      throw new HttpError(404, "not found");
  }
}

const server = createServer(async (req, res) => {
  let url;
  try {
    checkRequest(req);
    if (!URL.canParse(req.url, `http://${req.headers.host}`)) throw new HttpError(400, "bad address");
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch (err) {
    return send(res, err.status ?? 400, { error: err.message });
  }
  const parts = url.pathname.split("/");
  if (parts[1] === "api") {
    try {
      if (parts[2] !== "courses" || parts.length > 5) throw new HttpError(404, "not found");
      return send(res, 200, await handleApi(req, parts));
    } catch (err) {
      if (err.message === "unknown course") return send(res, 404, { error: "unknown course" });
      if (!isSafe(err)) console.error(`request failed: ${err.code ?? err.name}`); // never the message: it may name a file
      return send(res, isSafe(err) ? err.status ?? 400 : 500, { error: isSafe(err) ? err.message : "something went wrong on the server", ...(err.detail?.steps && { steps: err.detail.steps }), ...(err.detail?.leaks && { leaks: err.detail.leaks }) });
    }
  }
  if (url.pathname === "/dashboard") {
    try {
      return send(res, 200, await readFile(join(vault.REPORTS, "dashboard.html")), TYPES[".html"]);
    } catch {
      return send(res, 404, "<p>No weeks processed yet.</p><p><a href='/'>Back</a></p>", TYPES[".html"]);
    }
  }
  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  try {
    const body = await readFile(join(PUBLIC_DIR, file.replace(/\.\.+/g, "")));
    send(res, 200, body, TYPES[extname(file)] ?? "application/octet-stream");
  } catch {
    send(res, 404, "not found", "text/plain");
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, HOST, () => console.log(`http://localhost:${PORT}`));
}
export { server };
