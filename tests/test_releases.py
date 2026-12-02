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
        self.requests = []
        self.waits = []

    def collect(self, *responses):
        response_iter = iter(responses)

        def open_page(url, timeout):
            self.requests.append(parse_qs(urlsplit(url).query))
            value = next(response_iter)
            if isinstance(value, Exception):
                raise value
            return io.BytesIO(value.encode())

        class Clock(dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return cls(2026, 12, 2, tzinfo=tz)

        with patch("urllib.request.urlopen", open_page), patch("time.sleep", self.waits.append), patch("datetime.datetime", Clock):
            runpy.run_path(str(self.script), run_name="__main__")

    def catalogue(self):
        return json.loads(self.dest.read_text("utf8"))

    def test_retry_after_reuses_token_and_deduplicates_overlapping_records(self):
        self.collect(page("初版", "second"), http_error(429, "37"), page("訂正版"))
        self.assertEqual(self.requests[1], {"verb": ["ListRecords"], "resumptionToken": ["second"]})
        self.assertEqual(self.requests[1], self.requests[2])
        self.assertIn(37, self.waits)
        self.assertEqual(self.catalogue()["rows"], [[ISBN, "訂正版", 2, "著者", "出版社", "2026-11"]])

    def test_bounds_window_and_overlaps_on_resume(self):
        self.collect(EMPTY)
        through = self.catalogue()["through"]
        self.assertEqual(through, "2026-11-16")
        self.assertEqual(self.requests[0]["from"], ["2026-11-14"])
        self.assertEqual(self.requests[0]["until"], [through])
        self.collect(EMPTY)
        self.assertEqual(self.requests[1]["from"], [through])
        self.assertEqual(self.catalogue()["through"], "2026-11-18")

    def test_partial_window_remains_byte_identical_and_is_revisited(self):
        before = self.dest.read_bytes()
        with self.assertRaises(HTTPError):
            self.collect(page("途中", "next"), *[http_error(429) for _ in range(4)])
        self.assertEqual(self.dest.read_bytes(), before)
        self.assertEqual(len(self.requests), 5)
        self.assertLess(self.waits[-3], self.waits[-2])
        self.assertLess(self.waits[-2], self.waits[-1])
        self.collect(page("再取得"))
        self.assertEqual(self.requests[0], self.requests[-1])
        self.assertEqual(self.catalogue()["rows"][0][1], "再取得")

    def test_http_date_and_malformed_retry_after(self):
        until = dt.datetime(2026, 12, 2, 0, 1, tzinfo=dt.timezone.utc)
        self.collect(http_error(429, format_datetime(until, usegmt=True)), http_error(429, "later"), EMPTY)
        self.assertEqual(self.waits[0], 60)
        self.assertGreater(self.waits[1], 0)

    def test_zero_retry_after_still_backs_off(self):
        self.collect(http_error(429, "0"), http_error(429, "0"), EMPTY)
        self.assertGreater(self.waits[0], 0)
        self.assertGreater(self.waits[1], self.waits[0])

    def test_failed_publish_preserves_existing_file(self):
        before = self.dest.read_bytes()
        with patch.object(Path, "replace", side_effect=OSError("simulated disk error")):
            with self.assertRaises(OSError):
                self.collect(page("保存前"))
        self.assertEqual(self.dest.read_bytes(), before)
        self.assertEqual(set(p.name for p in self.dest.parent.iterdir()), {"tools", "releases.json"})

    def test_first_run_keeps_initial_week_available_for_catch_up(self):
        self.dest.unlink()
        self.collect(EMPTY)
        self.assertEqual(self.requests[0]["from"], ["2026-11-25"])
        self.assertEqual(self.catalogue()["through"], "2026-11-27")

    def test_existing_untouched_isbn_survives(self):
        self.dest.write_text('{"through":"2026-11-14","rows":[["9780123456789","既刊",1,"著者","出版社","2025"]]}', encoding="utf8")
        self.collect(page("新刊"))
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
        self.collect(EMPTY)
        self.assertEqual(self.catalogue()["through"], "2026-12-01")

    def test_future_checkpoint_is_preserved(self):
        self.dest.write_text('{"through":"2026-12-03","rows":[]}', encoding="utf8")
        before = self.dest.read_bytes()
        self.collect()
        self.assertEqual(self.dest.read_bytes(), before)
        self.assertEqual(self.requests, [])
