import os
import sys
import unittest

import pandas as pd

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "pipeline"))
import grade_bounds as gb  # noqa: E402
from snapshot import grade_flags  # noqa: E402

CUT = pd.Timestamp("2026-03-01T12:00")


def item(name, mx, score=None, due=None, sub=None, sid="s1"):
    return {"student_id_hash": sid, "item_name": name, "max_points": mx, "score": score,
            "due_date_iso": due, "attempt_date_iso": sub}


def syl(**kw):
    s = {"categories": [{"name": "HW", "weight": 50}, {"name": "Exam", "weight": 50}],
         "letter_scale": [{"letter": "A", "min": 90}, {"letter": "C", "min": 70}], "pass_letter": "C",
         "late_policy": {"accepted": "no"}}
    s.update(kw)
    return s


def run(rows, s=None, imap=None):
    items = pd.DataFrame(rows)
    imap = imap or {r["item_name"]: ("Exam" if "Exam" in r["item_name"] else "HW") for r in rows}
    out, info = gb.compute(items, s or syl(), imap, CUT, ["s1"])
    return out.loc["s1"], info


class GradeBounds(unittest.TestCase):
    def test_graded_missing_and_open(self):
        r, _ = run([item("HW1", 10, 8, "2026-02-01", "2026-02-01"), item("HW2", 10, None, "2026-02-10"),
                    item("Exam", 100, None, "2026-04-01")])
        self.assertAlmostEqual(r["grade_current"], 40.0)  # HW 8/20, exam not graded: HW only
        self.assertAlmostEqual(r["grade_best"], 70.0)     # HW 40% (missing stays 0), exam 100%
        self.assertAlmostEqual(r["grade_lowest"], 20.0)
        self.assertAlmostEqual(r["grade_needed_for_pass"], 1.0, places=3)

    def test_out_of_reach(self):
        r, _ = run([item("HW1", 10, 0, "2026-02-01", "2026-02-01"), item("HW2", 10, None, "2026-02-10"),
                    item("Exam", 100, 30, "2026-02-20", "2026-02-20")])
        self.assertAlmostEqual(r["grade_best"], 15.0)
        self.assertTrue(pd.isna(r["grade_needed_for_pass"]))

    def test_late_policy_keeps_recent_missing_work_open(self):
        rows = [item("HW1", 10, None, "2026-02-27"), item("HW2", 10, None, "2026-02-01"), item("Exam", 100, None, "2026-04-01")]
        r, _ = run(rows, syl(late_policy={"accepted": "yes", "penalty_pct": 10, "window_days": 7}))
        self.assertAlmostEqual(r["grade_best"], 50 * 9 / 20 + 50)  # HW1 late-OK at 90%, HW2 too old

    def test_drop_lowest(self):
        rows = [item("HW1", 10, 2, "2026-02-01", "2026-02-01"), item("HW2", 10, 10, "2026-02-08", "2026-02-08"),
                item("Exam", 100, 80, "2026-02-20", "2026-02-20")]
        s = syl()
        s["categories"][0]["drop_lowest"] = 1
        r, _ = run(rows, s)
        self.assertAlmostEqual(r["grade_current"], 90.0)

    def test_expected_items_not_yet_listed_are_open(self):
        s = syl()
        s["categories"][1]["expected_items"] = 2
        r, _ = run([item("HW1", 10, 10, "2026-02-01", "2026-02-01"), item("Exam 1", 100, 50, "2026-02-20", "2026-02-20")], s)
        self.assertAlmostEqual(r["grade_best"], 50 + 50 * 150 / 200)

    def test_submission_after_cutoff_is_not_on_record(self):
        r, _ = run([item("HW1", 10, 10, "2026-02-25", "2026-03-05"), item("Exam", 100, None, "2026-04-01")])
        self.assertAlmostEqual(r["grade_best"], 50.0)

    def test_unmapped_items_reported(self):
        _, info = run([item("HW1", 10, 10, "2026-02-01", "2026-02-01"), item("Bonus", 5, 5)], imap={"HW1": "HW"})
        self.assertEqual(info["unmapped_items"], ["Bonus"])


class GradeRule(unittest.TestCase):
    def flags(self, now, need, graded=5, best=90):
        g = pd.DataFrame({"grade_current": [now], "grade_needed_for_pass": [need], "grade_graded_n": [graded], "grade_best": [best]})
        return grade_flags(g, {"reach_out_needed_pct": 80, "watch_gap_points": 10, "min_graded_items": 3}).iloc[0]

    def test_flags(self):
        self.assertEqual(self.flags(50, 0.86), "needs_high")
        self.assertEqual(self.flags(90, 0.85), "")             # already earning more than needed
        self.assertEqual(self.flags(60, 0.74), "falling_short")
        self.assertEqual(self.flags(68, 0.72), "")
        self.assertEqual(self.flags(30, None), "out_of_reach")
        self.assertEqual(self.flags(50, 0.86, graded=2), "")


if __name__ == "__main__":
    unittest.main()
