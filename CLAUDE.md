# Purpose
Weekly student check-ins for one or more courses. The teacher uploads the roster and syllabus once, then a Blackboard export each week. The app pseudonymizes the export, computes how each student compares with classmates and what grade they can still reach, has an agent write the week's check-in and outreach drafts, and shows it all on a local dashboard where names are swapped back in on the teacher's screen only.

# Core invariant: agents never see student identifiers
- Only `src/vault.mjs` reads `data/private/` (roster, per-course key, pseudonym map, raw uploads, original syllabus).
- Agent modules (`agent.mjs`, `syllabus-agent.mjs`, `detect-agent.mjs`, `report-agent.mjs`, `checks.mjs`) never import `vault.mjs`, `ingest.mjs`, `course.mjs` or `identity.mjs`. A test enforces this.
- Pseudonyms: `HMAC-SHA256(course key, student ID)`, first 8 hex characters, re-derived with a counter on collision. Stored in `pids.json` and never changed afterwards, so a student keeps one ID all term. A plain hash of an ID would be reversible by enumerating IDs; the secret key prevents that. Each course has its own key, so the same student can't be linked across courses.
- `src/ingest.mjs` turns a raw export into the pipeline's tables:
  - each row is matched to a roster student by student ID, then email, then username, then name; any row that matches no one fails the whole upload;
  - every column not in `SCHEMA` is dropped (identity columns, feedback text, notes);
  - number/date/enum columns are validated; free-text columns (`item_name`, `category`, `status_raw`, content `type`/`name`) go through `redact()` from `anonymize.mjs`, with the teacher on the redaction roster too;
  - two different names that redact to the same text get a suffix ("… (2)") so items stay distinct;
  - every distinct output value is checked with `findLeaks()`. Any hit fails the whole upload and nothing is written.
- The syllabus is converted to text with `extractText`, redacted and leak-checked before the syllabus agent sees it. Weak OCR is refused.
- Before the report agent runs, `preflight()` scans the exact payload (`weekPayload()` allowlist of snapshot fields, last report, notes). After it runs, `checkReport()` fails the report on any identifier or any 8-hex ID not in that week's data; warnings (missing students, missing sections, jargon, length, missing outreach drafts) are shown to the teacher. A failed report is not saved; the dashboard falls back to the lists.
- Agent calls go through `runAgent()`: `tools: []`, `allowedTools: []`, `mcpServers: {}`, `strictMcpConfig`, `settingSources: []`, empty temp `cwd`, `canUseTool` always denies, `persistSession: false`, structured output, Sonnet only (throws otherwise). Data is fenced in tags (`fence()`) and treated as data.
- Names reach the browser only from `GET /api/courses/:id/people`, served to pages from this server. `dashboard.html` itself contains pseudonyms only. Outreach drafts use `{{first_name}}`/`{{instructor}}`, filled in the browser.

# Grades
- `pipeline/grade_bounds.py` is deterministic. With the confirmed syllabus (weights, drop-lowest, expected item counts, letter scale, required letter, late policy) and `item_map.json` it computes, at the week's cutoff: current grade (graded work only), lowest and best possible (open work at 0 and at 100%), and the average needed on open work for each letter.
- Item states: graded (score on record), missing (past due, nothing on record: 0, unless the late policy still accepts it, then open at the penalty cap), open (not due, submitted but ungraded, or late-accepted). Items the syllabus promises but the gradebook doesn't list yet are open.
- `snapshot.py` joins the grades and applies `grade_rule` from `config.json`, which acts while the required grade is still in reach: needing ≥ 80% on the remaining work and more than the student has averaged so far → Reach out; needing at least 10 points more than their average → at least Keep an eye on; required grade out of reach → a separate Discuss options list (tier `options`). It waits for 3 graded items. The peer-relative ranking is unchanged otherwise.

# Detection: the agent decides, code calculates
- `runWeek` first builds the week with the rules (`snapshot.py`), then `detection()` in `course.mjs`: `pipeline/review_payload.py` writes every active student's calculated grades, weekly history and item results (never the rules' lists); `src/detect-agent.mjs` decides on every student (`reach_out`, `keep_an_eye_on`, `not_flagged`) with a reason; `run_week.py --decisions` rebuilds the week with those lists.
- `checkDecisions()` requires exactly one decision per student, a reason for each flag and no identifiers. A failed run is retried once, then the rules' lists stand and the dashboard says so. `snapshot.decided_by` records which was used; `rules_tier` and `rules_only` keep the rules' view for comparison.
- Discuss options is always calculated: any student who can no longer earn the required grade is on it, active or not, whatever the agent says.
- `detection.by` in `config.json`: `agent` or `rules`. Backfilled weeks always use the rules.

# Structure
- `server.mjs`: `node:http` on 127.0.0.1 only; Host and Origin checks; JSON bodies only; safe error messages.
- `src/course.mjs`: the orchestrator. `uploadRoster`, `uploadSyllabus`, `saveSyllabus`, `itemMap`/`saveItemMap`, `runWeek` (save raw → ingest → map items → `pipeline/run_week.py` → detection → report → dashboard). Every step's outcome is returned and saved to `last_run.json`; a failed step stops the rest.
- `src/vault.mjs`, `src/identity.mjs` (column aliases, roster parsing/validation, row matching), `src/pseudonym.mjs`, `src/ingest.mjs`, `src/csv.mjs`.
- `src/anonymize.mjs`, `src/extract.mjs`, `src/convert.mjs`: copied unchanged from the essay grader (redaction, leak check, text extraction).
- `pipeline/`: `snapshot.py` (peer-relative weekly numbers + grade bounds), `run_week.py` (one live week; rebuilds missing earlier weeks from the same export, marked `backfilled`), `replay.py`, `grade_bounds.py`, `build_dashboard.py`, `dashboard_template.html`, `config.json`.
- `public/`: setup page (course, roster, syllabus review, item map, weekly upload).
- `data/` (not in git): `private/<cid>/`, `anon/<cid>/` (pseudonymized tables, `syllabus.json`, `item_map.json`), `reports/<cid>/` (history, weekly snapshots, `report.md`, `outreach.json`, `checks.json`, `observations.md`) and `reports/dashboard.html`. `ONR_DATA` overrides the location.
- `sample-data/net210/`: a fully invented class with roster, syllabus, 17 weekly exports, and `_truth/` for tests. Regenerate with `scripts/make_sample_data.py`. This repository is public: never add anything derived from a real course, even with names replaced.

# Commands
- `npm ci && pip install -r requirements.txt`
- `npm start` (http://localhost:3100)
- `npm test`

# Code Structure/Format
Write simple, concise code. Comment sparingly but clearly, and only when needed.
Keep the orchestrator's work deterministic: numbers, checks and failure handling are code; agents read the syllabus, map item names, decide who to flag from calculated results, and write prose.
