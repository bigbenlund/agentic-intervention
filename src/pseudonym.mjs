// Stable pseudonyms: HMAC of the student ID under a secret per-course key.
// A plain hash of an ID is reversible by trying every ID; the key stops that.
import { createHmac, randomBytes } from "node:crypto";

export const newKey = () => randomBytes(32).toString("hex");

const hmac8 = (key, s) => createHmac("sha256", Buffer.from(key, "hex")).update(s).digest("hex").slice(0, 8);

// Adds a pseudonym for every student ID without one. Existing ones never change.
export function assignPids(key, studentIds, existing = {}) {
  const pids = { ...existing };
  const taken = new Set(Object.values(pids));
  for (const id of studentIds) {
    if (pids[id]) continue;
    let pid = hmac8(key, id);
    for (let n = 1; taken.has(pid); n++) pid = hmac8(key, `${id}#${n}`);
    pids[id] = pid;
    taken.add(pid);
  }
  return pids;
}
