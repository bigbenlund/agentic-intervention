import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ONR_DATA = await mkdtemp(join(tmpdir(), "onr-server-"));
const { server } = await import("../server.mjs");
before(() => new Promise((ok) => server.listen(0, "127.0.0.1", ok)));
after(() => server.close());

// Raw request, so the path is sent exactly as written.
const get = (path, { method = "GET", headers = {} } = {}) => new Promise((ok, no) => {
  request({ host: "127.0.0.1", port: server.address().port, path, method, headers }, (res) => { res.resume(); ok(res); }).on("error", no).end();
});

test("bad addresses and course IDs are refused without stopping the server", async () => {
  for (const id of ["nope", "..%2f..%2fprivate", "c00000000"]) {
    for (const action of ["", "/people", "/items"]) {
      const { statusCode } = await get(`/api/courses/${id}${action}`);
      assert.ok(statusCode < 500, `${id}${action}: ${statusCode}`);
    }
  }
  assert.equal((await get("//")).statusCode, 400);
  for (const p of ["/../server.mjs", "/%2e%2e%2fserver.mjs", "/....//server.mjs"]) assert.equal((await get(p)).statusCode, 404, p);
  assert.equal((await get("/")).statusCode, 200);
});

test("other hosts, other sites and framing are refused", async () => {
  assert.equal((await get("/api/courses", { headers: { host: "evil.com" } })).statusCode, 403);
  assert.equal((await get("/api/courses", { method: "POST", headers: { origin: "http://evil.com", "content-type": "application/json" } })).statusCode, 403);
  assert.equal((await get("/api/courses", { method: "POST" })).statusCode, 415);
  assert.equal((await get("/")).headers["x-frame-options"], "DENY");
});
