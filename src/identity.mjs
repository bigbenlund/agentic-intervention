// Finding the identity columns in an uploaded CSV and matching each row to a roster student.
const norm = (s) => String(s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9@.]+/g, " ").trim();
const key = (s) => norm(s).replace(/\s+/g, "");

const ALIASES = {
  studentId: ["student id", "studentid", "student_id", "student number", "sis id", "id number"],
  firstName: ["first name", "firstname", "first_name", "given name"],
  lastName: ["last name", "lastname", "last_name", "surname", "family name"],
  username: ["username", "user name", "user id", "userid", "login"],
  email: ["email", "e mail", "email address"],
  name: ["name", "student", "student name", "full name"],
};
export const IDENTITY_FIELDS = Object.keys(ALIASES);

// { studentId: "Student ID", ... } for the columns present.
export function identityColumns(header) {
  const found = {};
  for (const h of header) {
    const n = norm(h).replace(/_/g, " ");
    for (const [field, names] of Object.entries(ALIASES)) if (!found[field] && names.includes(n)) found[field] = h;
  }
  return found;
}

export const digits = (s) => String(s ?? "").replace(/\D/g, "");

// Roster CSV → students. Returns { students, errors }.
export function parseRoster({ header, records }) {
  const cols = identityColumns(header);
  const errors = [];
  if (!cols.studentId) errors.push("The roster needs a student ID column.");
  if (!cols.email) errors.push("The roster needs an email column.");
  if (!cols.firstName || !cols.lastName) {
    if (!cols.name) errors.push("The roster needs first and last name columns.");
  }
  if (errors.length) return { students: [], errors };
  const students = records.map((r) => {
    let firstName = r[cols.firstName]?.trim(), lastName = r[cols.lastName]?.trim();
    if (!firstName && cols.name) {
      const n = r[cols.name].trim();
      [lastName, firstName] = n.includes(",") ? n.split(",").map((s) => s.trim()) : [n.split(/\s+/).slice(1).join(" "), n.split(/\s+/)[0]];
    }
    return {
      studentId: digits(r[cols.studentId]),
      firstName, lastName,
      email: r[cols.email].trim().toLowerCase(),
      ...(cols.username && r[cols.username].trim() ? { username: r[cols.username].trim().toLowerCase() } : {}),
    };
  });
  return { students, errors: validateStudents(students) };
}

const NAME = /^[\p{L}][\p{L}\p{M} '’.-]*$/u;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateStudents(students, teacher) {
  const errors = [];
  const seenId = new Set(), seenEmail = new Set(teacher ? [teacher.email.toLowerCase()] : []);
  students.forEach((s, i) => {
    const row = `Row ${i + 2}`;
    if (!NAME.test(s.firstName ?? "") || !NAME.test(s.lastName ?? "")) errors.push(`${row}: first and last name are required.`);
    if (!/^\d{7,12}$/.test(s.studentId)) errors.push(`${row}: student ID must be 7-12 digits.`);
    else if (seenId.has(s.studentId)) errors.push(`${row}: duplicate student ID.`);
    if (!EMAIL.test(s.email ?? "")) errors.push(`${row}: invalid email.`);
    else if (seenEmail.has(s.email)) errors.push(`${row}: duplicate email.`);
    seenId.add(s.studentId); seenEmail.add(s.email);
  });
  if (!students.length) errors.push("The roster has no students.");
  return errors;
}

// Matches an upload row to a roster student by ID, then email, then username, then name.
export function makeResolver(students) {
  const by = { id: new Map(), email: new Map(), user: new Map(), name: new Map() };
  const add = (map, k, s) => { if (k) map.set(k, map.has(k) && map.get(k) !== s ? null : s); }; // null = ambiguous
  for (const s of students) {
    add(by.id, s.studentId, s);
    add(by.email, s.email.toLowerCase(), s);
    add(by.user, s.username, s);
    add(by.user, s.email.split("@")[0].toLowerCase(), s);
    add(by.name, key(`${s.firstName} ${s.lastName}`), s);
    add(by.name, key(`${s.lastName} ${s.firstName}`), s);
  }
  return (row, cols) => {
    const tries = [
      [by.id, cols.studentId && digits(row[cols.studentId])],
      [by.email, cols.email && row[cols.email].trim().toLowerCase()],
      [by.user, cols.username && row[cols.username].trim().toLowerCase()],
      [by.name, cols.firstName && cols.lastName && key(`${row[cols.firstName]} ${row[cols.lastName]}`)],
      [by.name, cols.name && key(row[cols.name].replace(",", " "))],
    ];
    for (const [map, k] of tries) if (k && map.get(k)) return map.get(k);
    return null;
  };
}
