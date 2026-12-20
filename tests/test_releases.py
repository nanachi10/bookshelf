"""Exercise the scheduled collector with local OAI-PMH responses."""
import datetime as dt
from email.utils import format_datetime
import io
import json
from pathlib import Path
import runpy
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit


SCRIPT = Path(__file__).resolve().parents[1] / "tools/releases.py"
ISBN = "9781234567890"
EMPTY = '<OAI-PMH><error code="noRecordsMatch">No matches</error></OAI-PMH>'


def page(title, token=""):
    return f"""<OAI-PMH xmlns:dc="http://purl.org/dc/elements/1.1/">
    <ListRecords><record><metadata><BibResource>
      <volume><Description><value>２</value></Description></volume>
      <dc:title><Description><value>{title}</value></Description></dc:title>
      <creator><Agent><name>著者</name></Agent></creator>
      <publisher><Agent><name>出版社</name></Agent></publisher>
      <issued>2026-11</issued><identifier type="urn:identifier/ISBN">{ISBN}</identifier>
    </BibResource></metadata></record><resumptionToken>{token}</resumptionToken>
    </ListRecords></OAI-PMH>"""


def http_error(code, retry_after=None):
    headers = {} if retry_after is None else {"Retry-After": retry_after}
    return HTTPError("https://example.invalid/", code, "", headers, None)


class PersonNameTest(unittest.TestCase):
    def test_notes_are_dropped_and_generations_kept(self):
        name = runpy.run_path(str(SCRIPT))["person_name"]
        for raw, want in {"西, 修, 漫画家": "西修", "夏目, 漱石, 1867-1916": "夏目漱石", "saku, 漫画家": "saku",
                          "INA, pub. 2026": "INA", "千, 宗室, 16世": "千宗室16世", "著者": "著者"}.items():
            self.assertEqual(name(raw), want)


class CollectorTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / "tools").mkdir()
        self.script = root / "tools/releases.py"
        shutil.copyfile(SCRIPT, self.script)
        self.dest = root / "releases.json"
        self.dest.write_text('{"through":"2026-11-14","rows":[] }\n', encoding="utf8")
        self.state = root / ".ndl-release-progress.json"
        self.utc_day = 2
        self.requests = []
        self.waits = []

    def collect(self, *responses):
        # The run's time budget is spent once the given responses are used up.
        left = list(responses)

        def open_page(url, timeout):
            self.requests.append(parse_qs(urlsplit(url).query))
            value = left.pop(0)
            if isinstance(value, Exception):
                raise value
            return io.BytesIO(value.encode())

        utc_day = self.utc_day
        class Clock(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 12, utc_day, tzinfo=tz)

        with patch("urllib.request.urlopen", open_page), patch("time.sleep", self.waits.append), patch("datetime.datetime", Clock), \
                patch("time.monotonic", lambda: 0 if left else 10**6):
            runpy.run_path(str(self.script), run_name="__main__")

    def catalogue(self):
        return json.loads(self.dest.read_text("utf8"))

    def test_retry_after_reuses_token_and_deduplicates_overlapping_records(self):
        self.collect(page("初版", "second"), http_error(429, "37"), page("訂正版"), EMPTY)
        self.assertEqual(self.requests[1], {"verb": ["ListRecords"], "resumptionToken": ["second"]})
        self.assertEqual(self.requests[1], self.requests[2])
        self.assertIn(37, self.waits)
        self.assertEqual(self.catalogue()["rows"], [[ISBN, "訂正版", 2, "著者", "出版社", "2026-11"]])

    def test_backlog_resumes_at_first_missing_day(self):
        self.collect(EMPTY, EMPTY)
        self.assertEqual(self.catalogue()["through"], "2026-11-16")
        self.assertEqual([q["from"] for q in self.requests], [["2026-11-15"], ["2026-11-16"]])
        self.assertTrue(all(q["until"] == q["from"] for q in self.requests))
        self.collect(EMPTY, EMPTY)
        self.assertEqual(self.requests[2]["from"], ["2026-11-17"])
        self.assertEqual(self.catalogue()["through"], "2026-11-18")

    def test_partial_day_stays_unpublished_and_resumes_from_saved_token(self):
        before = self.dest.read_bytes()
        self.collect(page("途中", "next"), *[http_error(429) for _ in range(5)])
        self.assertEqual(self.dest.read_bytes(), before)
        self.assertEqual(self.waits[1:], [15, 30, 60, 120])
        self.collect(page("再取得"), EMPTY)
        self.assertEqual(self.requests[6], {"verb": ["ListRecords"], "resumptionToken": ["next"]})
        self.assertEqual(self.catalogue()["rows"][0][1], "再取得")
        self.assertFalse(self.state.exists())

    def test_whole_backlog_is_caught_up_in_one_run(self):
        self.collect(*[EMPTY] * 17)
        self.assertEqual(self.catalogue()["through"], "2026-12-01")
        self.assertEqual(self.requests[-1]["from"], ["2026-12-01"])

    def test_many_rejections_do_not_end_a_run_with_time_left(self):
        self.collect(*[http_error(429) for _ in range(6)], page("届いた本"), EMPTY)
        self.assertEqual(self.catalogue()["through"], "2026-11-16")
        self.assertEqual(max(self.waits), 120)

    def test_rejections_slow_the_following_pages_down(self):
        self.collect(page("一", "a"), http_error(429), page("二", "b"), page("三", "c"), page("四"))
        gaps = [w for w in self.waits if w != 15]
        self.assertEqual(gaps[0], 5)
        self.assertGreater(gaps[1], 5)
        self.assertLess(gaps[2], gaps[1])

    def test_run_without_any_page_is_reported_as_failure(self):
        with self.assertRaisesRegex(TimeoutError, "no page"):
            self.collect(*[http_error(429) for _ in range(5)])

    def test_caught_up_catalogue_is_not_fetched_again_the_same_day(self):
        self.dest.write_text('{"through":"2026-12-01","rows":[]}', encoding="utf8")
        self.collect(EMPTY)
        self.assertEqual(self.requests, [])

    def test_expired_cached_token_restarts_only_unfinished_day(self):
        with self.assertRaises(HTTPError):
            self.collect(EMPTY, page("未確定", "expired"), http_error(400))
        self.assertEqual(self.catalogue(), {"through": "2026-11-15", "rows": []})
        expired = '<OAI-PMH><error code="badResumptionToken">expired</error></OAI-PMH>'
        self.collect(expired, EMPTY, EMPTY)
        self.assertEqual(self.requests[3]["resumptionToken"], ["expired"])
        self.assertEqual(self.requests[4]["from"], ["2026-11-16"])
        self.assertEqual(self.catalogue()["rows"], [])

    def test_changed_catalogue_discards_cached_page(self):
        with self.assertRaises(HTTPError):
            self.collect(page("途中", "next"), http_error(503))
        self.dest.write_text('{"through":"2026-11-20","rows":[]}', encoding="utf8")
        self.collect(EMPTY, EMPTY)
        self.assertEqual(self.requests[-2]["from"], ["2026-11-21"])
        self.assertEqual(self.catalogue()["rows"], [])

    def test_same_day_retry_resumes_second_day_instead_of_revisiting_overlap(self):
        self.dest.write_text('{"through":"2026-11-30","rows":[]}', encoding="utf8")
        with self.assertRaises(HTTPError):
            self.collect(EMPTY, page("途中", "dec1"), http_error(500))
        self.assertTrue(self.state.exists())
        self.collect(page("続き"))
        self.assertEqual(self.requests[3], {"verb": ["ListRecords"], "resumptionToken": ["dec1"]})
        self.assertEqual(self.catalogue()["through"], "2026-12-01")

    def test_malformed_cached_file_restarts_the_pending_day(self):
        for text in ("broken", "null"):
            with self.subTest(text=text):
                self.state.write_text(text, encoding="utf8")
                self.collect(EMPTY, EMPTY)
                self.assertFalse(self.state.exists())

    def test_long_retry_after_applies_to_an_immediate_rerun(self):
        with self.assertRaises(HTTPError):
            self.collect(http_error(429, "3600"))
        with self.assertRaisesRegex(RuntimeError, 'Retry-After'):
            self.collect()
        self.assertEqual(len(self.requests), 1)

    def test_job_time_budget_saves_the_page_for_another_run(self):
        self.collect(page("途中", "unfinished"))
        self.assertTrue(self.state.exists())
        self.collect(page("完了"), EMPTY)
        self.assertEqual(self.requests[1]["resumptionToken"], ["unfinished"])
        self.assertEqual(self.catalogue()["rows"][0][1], "完了")

    def test_interrupted_new_catalogue_remembers_first_date_across_midnight(self):
        self.dest.unlink()
        with self.assertRaises(HTTPError):
            self.collect(http_error(500))
        self.utc_day = 3
        self.collect(EMPTY, EMPTY)
        self.assertEqual(self.requests[0]["from"], ["2026-11-25"])
        self.assertEqual(self.requests[1]["from"], self.requests[0]["from"])
        self.assertEqual(self.catalogue()["through"], "2026-11-26")

    def test_repeated_restored_token_leaves_reset_marker_for_next_runner(self):
        with self.assertRaises(HTTPError):
            self.collect(page("候補", "bad"), http_error(500))
        with self.assertRaises(ValueError):
            self.collect(page("候補", "bad"))
        archive = self.state.read_bytes()
        self.assertIsNone(json.loads(archive)["next"])
        self.state.unlink()
        self.state.write_bytes(archive)
        self.collect(EMPTY, EMPTY)
        self.assertEqual(self.requests[3]["from"], ["2026-11-15"])
        self.assertEqual(self.catalogue()["rows"], [])

    def test_truncated_xml_response_retries_without_admitting_partial_records(self):
        cut = page("途中の応答").split("</BibResource>")[0] + "<bro"
        self.collect(page("前のページ", "next"), cut, page("取り直した本"), EMPTY)
        self.assertEqual(self.requests[1], self.requests[2])
        self.assertEqual(self.catalogue()["rows"][0][1], "取り直した本")

    def test_read_timeout_retries_the_same_page(self):
        self.collect(page("途中", "next"), TimeoutError("read timed out"), page("確定"), EMPTY)
        self.assertEqual(self.requests[1], self.requests[2])
        self.assertEqual(self.catalogue()["rows"][0][1], "確定")

    def test_http_date_and_malformed_retry_after(self):
        until = dt.datetime(2026, 12, 2, 0, 1, tzinfo=dt.timezone.utc)
        self.collect(http_error(429, format_datetime(until, usegmt=True)), http_error(429, "later"), EMPTY, EMPTY)
        self.assertEqual(self.waits[0], 60)
        self.assertGreater(self.waits[1], 0)

    def test_zero_retry_after_still_backs_off(self):
        self.collect(http_error(429, "0"), http_error(429, "0"), EMPTY, EMPTY)
        self.assertGreater(self.waits[0], 0)
        self.assertGreater(self.waits[1], self.waits[0])

    def test_failed_publish_preserves_existing_file(self):
        before = self.dest.read_bytes()
        replace = Path.replace
        def fail_catalogue(source, target):
            if target == self.dest:
                raise OSError("simulated disk error")
            return replace(source, target)
        with patch.object(Path, "replace", fail_catalogue):
            with self.assertRaises(OSError):
                self.collect(page("保存前"))
        self.assertEqual(self.dest.read_bytes(), before)
        self.assertLessEqual(set(p.name for p in self.dest.parent.iterdir()), {"tools", "releases.json", self.state.name})

    def test_first_run_keeps_initial_week_available_for_catch_up(self):
        self.dest.unlink()
        self.collect(EMPTY, EMPTY)
        self.assertEqual(self.requests[0]["from"], ["2026-11-25"])
        self.assertEqual(self.catalogue()["through"], "2026-11-26")

    def test_existing_untouched_isbn_survives(self):
        self.dest.write_text('{"through":"2026-11-14","rows":[["9780123456789","既刊",1,"著者","出版社","2025"]]}', encoding="utf8")
        self.collect(page("新刊"), EMPTY)
        self.assertEqual([row[0] for row in self.catalogue()["rows"]], ["9780123456789", ISBN])

    def test_long_retry_after_defers_without_publishing_or_retrying_early(self):
        before = self.dest.read_bytes()
        with self.assertRaises(HTTPError):
            self.collect(http_error(429, "3600"))
        self.assertEqual(self.waits, [])
        self.assertEqual(self.dest.read_bytes(), before)

    def test_no_records_match_on_continuation_cannot_publish_partial_page(self):
        before = self.dest.read_bytes()
        with self.assertRaises(ValueError):
            self.collect(page("途中", "next"), EMPTY)
        self.assertEqual(self.dest.read_bytes(), before)

    def test_repeated_token_rejects_partial_catalogue(self):
        before = self.dest.read_bytes()
        with self.assertRaises(ValueError):
            self.collect(page("途中", "same"), page("途中", "same"))
        self.assertEqual(self.dest.read_bytes(), before)

    def test_current_checkpoint_stops_at_yesterday(self):
        self.dest.write_text('{"through":"2026-11-30","rows":[]}', encoding="utf8")
        self.collect(EMPTY, EMPTY)
        self.assertEqual([q["from"] for q in self.requests], [["2026-11-30"], ["2026-12-01"]])
        self.assertEqual(self.catalogue()["through"], "2026-12-01")

    def test_future_checkpoint_is_preserved(self):
        self.dest.write_text('{"through":"2026-12-03","rows":[]}', encoding="utf8")
        before = self.dest.read_bytes()
        self.collect()
        self.assertEqual(self.dest.read_bytes(), before)
        self.assertEqual(self.requests, [])
