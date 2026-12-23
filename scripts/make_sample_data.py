#!/usr/bin/env python3
"""Generate the sample class: roster, syllabus and weekly exports. Everything is invented; no real course is read.

Usage:
  python scripts/make_sample_data.py [--out sample-data/net210] [--seed 7]
"""
import argparse
import csv
import json
import os
import random
from datetime import datetime, timedelta

PEOPLE = ["Maya Chen", "Priya Okafor", "Isaac Lindqvist", "Hannah Quintero", "Tariq Petrov", "Leah Sorensen",
          "Mateo Vasquez", "Aisha Rahman", "Owen Gallagher", "Nadia Haddad", "Caleb Whitfield", "Zoe Nakamura",
          "Elijah Abernathy", "Amara Karimi", "Desmond Fitzgerald", "Lucia Ferreira"]
# (typical score, chance of skipping an assignment, course pages opened) at the start and end of term
STRONG, STEADY = ((.94, .01, .95), (.94, .01, .95)), ((.84, .05, .8), (.83, .06, .75))
SLIDING, ABSENT, RECOVERING = ((.82, .05, .8), (.45, .6, .1)), ((.72, .2, .5), (.4, .75, .05)), ((.6, .35, .3), (.88, .03, .85))
PROFILES = [STRONG, SLIDING, STEADY, STRONG, ABSENT, SLIDING, STEADY, STRONG,
            RECOVERING, STRONG, STEADY, STRONG, ABSENT, STEADY, STEADY, STRONG]

TITLE = "NET 210: Introduction to Networking"
TEACHER = {"first_name": "Helen", "last_name": "Marchetti", "email": "hmarchetti@stateu.edu"}
WEIGHTS = {"Participation": 10, "Homework": 20, "Labs": 20, "Quizzes": 10, "Midterm exam": 20, "Final exam": 20}
SYLLABUS = f"""{TITLE}
Spring 2026
Instructor: Helen Marchetti
Email: hmarchetti@stateu.edu

Grading
Your final grade is calculated from the following weighted categories:
""" + "".join(f"  {k:<24}{v}%\n" for k, v in WEIGHTS.items()) + """
Within each category, every assignment counts in proportion to its points.
Extra credit is added on top of the weighted total and is not part of any category.

Grading scale
  A   90-100
  B   80-89
  C   70-79
  D   60-69
  F   below 60

A grade of C or better is required for this course to count toward the major.

Late work
Work submitted after the due date is accepted up to one week late with a 10% deduction.
"""

START = datetime(2026, 1, 5, 9)  # Monday of week 1
WEEKS = 17
TOPICS = ["Network Models", "Cabling", "Ethernet", "Addressing", "Subnetting", "Switching", "Routing", "Transport",
          "Applications", "Wireless", "Security", "Troubleshooting"]
ID_COLS = ["Student ID", "First Name", "Last Name", "Username", "Email"]
ITEM_COLS = ["item_name", "category", "max_points", "score", "percent", "due_date_iso", "attempt_date_iso", "days_offset",
             "timeliness_status", "attempts_submitted", "opened_on_iso", "opened_late", "status_raw", "feedback_present", "feedback_text"]
CONTENT_COLS = ["level", "type", "name", "status", "timestamp_iso"]


def due(week, day=4):
    return START + timedelta(weeks=week - 1, days=day, hours=14, minutes=59)


def course_items():
    items = [("Syllabus Quiz", None, 0, due(1)), ("Extra Credit: Cable Challenge", None, 5, due(12))]
    items += [(f"Participation Week {w}", "Participation", 5, due(w)) for w in range(1, 16)]
    items += [(f"Homework {n}", "Homework", 20, due(w, 6)) for n, w in enumerate([2, 3, 5, 6, 8, 10, 11, 13, 15], 1)]
    items += [(f"Lab {n}", "Labs", 25, due(w, 3)) for n, w in enumerate([2, 4, 5, 7, 9, 11, 13, 14], 1)]
    items += [(f"Quiz {n}", "Quizzes", 10, due(w, 2)) for n, w in enumerate([3, 5, 7, 10, 12, 14], 1)]
    return items + [("Midterm Exam", "Midterm exam", 100, due(8, 3)), ("Final Exam", "Final exam", 100, due(16, 2))]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="sample-data/net210")
    ap.add_argument("--seed", type=int, default=7)
    a = ap.parse_args()
    rng = random.Random(a.seed)
    items, end = course_items(), START + timedelta(weeks=WEEKS)

    people = []
    for i, full in enumerate(PEOPLE):
        f, l = full.split()
        people.append(dict(zip(ID_COLS, [str(900100000 + i * 1237 + rng.randrange(1000)), f, l, (f[0] + l).lower(), f"{f}.{l}@stateu.edu".lower()])))

    grades, content, final = [], [], {}
    for p, (first, last) in zip(people, PROFILES):
        at = lambda when: [x + (y - x) * min(1, (when - START) / (end - START)) for x, y in zip(first, last)]
        totals = {c: [0, 0] for c in WEIGHTS}
        for n, (name, cat, pts, when) in enumerate(items):
            level, skip, _ = at(when)
            exam = pts == 100
            done = exam or rng.random() >= (0.6 if name.startswith("Extra") else skip)
            late = done and not exam and cat != "Participation" and rng.random() < skip / 2
            sent = when + timedelta(hours=rng.uniform(4, 90) if late else -rng.uniform(1, 60)) if done else None
            share = min(1, max(0, rng.gauss(level, .06))) * (.9 if late else 1)
            score = (pts if cat == "Participation" else round(pts * share)) if done else None
            if cat:
                totals[cat][0] += score or 0
                totals[cat][1] += pts
            grades.append((p, name, cat or "", pts, when, sent, score, f"Nice work, {p['First Name']}." if n % 7 == 0 else ""))
        final[p["Student ID"]] = sum(WEIGHTS[c] * got / of for c, (got, of) in totals.items())
        for w in range(1, WEEKS + 1):
            topic = TOPICS[(w - 1) * len(TOPICS) // WEEKS]
            for kind, name in [("Learning Module", f"Week {w}: {topic}"), ("Text Document", f"Week {w} reading"), ("Test", f"Week {w} practice")]:
                opened = START + timedelta(weeks=w - 1, hours=rng.uniform(0, 130))
                content.append((p, kind, name, opened if rng.random() < at(opened)[2] else None))
        # Free text that names students, the way real course pages can.
        for q in people[:3]:
            content.append((p, "Text Document", f"Peer review notes: {q['First Name']} {q['Last Name']}", START + timedelta(days=10) if p is q else None))

    iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S") if d else ""

    def write(path, cols, rows):
        with open(os.path.join(a.out, path), "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, cols, restval="", lineterminator="\n")
            w.writeheader()
            w.writerows(rows)

    def dump(path, data):
        with open(os.path.join(a.out, path), "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)

    os.makedirs(os.path.join(a.out, "_truth"), exist_ok=True)
    write("roster.csv", ["student_id", "first_name", "last_name", "email", "username"],
          [{"student_id": p["Student ID"], "first_name": p["First Name"], "last_name": p["Last Name"], "email": p["Email"], "username": p["Username"]} for p in people])
    with open(os.path.join(a.out, "syllabus.txt"), "w", encoding="utf-8") as f:
        f.write(SYLLABUS)
    dump("course.json", {"title": TITLE, "teacher": TEACHER})
    dump("_truth/item_categories.json", {name: cat for name, cat, _, _ in items})
    dump("_truth/final_weighted_percent.json", {k: round(v, 4) for k, v in final.items()})

    # One cumulative export per Monday, holding only what existed by then.
    for w in range(1, WEEKS + 1):
        now = START + timedelta(weeks=w)
        folder = os.path.join("weeks", now.strftime("%Y-%m-%d"))
        os.makedirs(os.path.join(a.out, folder), exist_ok=True)
        rows = []
        for p, name, cat, pts, when, sent, score, note in grades:
            row = {**p, "item_name": name, "category": cat, "max_points": pts, "due_date_iso": iso(when), "opened_late": False, "feedback_present": False}
            if sent and sent <= now:
                row |= {"score": score, "percent": round(score / pts, 4) if pts else "", "attempt_date_iso": iso(sent),
                        "days_offset": round((sent - when) / timedelta(days=1), 3), "attempts_submitted": 1, "status_raw": "Completed",
                        "timeliness_status": "late" if sent > when else "on_time", "feedback_text": note, "feedback_present": bool(note)}
            elif when <= now:
                row["timeliness_status"] = "missing"
            rows.append(row)
        write(os.path.join(folder, "grades.csv"), ID_COLS + ITEM_COLS, rows)
        write(os.path.join(folder, "content.csv"), ID_COLS + CONTENT_COLS,
              [{**p, "level": 2, "type": kind, "name": name, "status": "started" if t and t <= now else "unopened", "timestamp_iso": iso(t) if t and t <= now else ""}
               for p, kind, name, t in content])
        dump(os.path.join(folder, "export.json"), {"exported_at": now.strftime("%Y-%m-%dT%H:%M")})
    print(f"{len(people)} students, {WEEKS} weekly exports -> {a.out}")


if __name__ == "__main__":
    main()
