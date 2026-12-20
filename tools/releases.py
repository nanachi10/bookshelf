"""Incrementally collect public numbered books (NDL OAI-PMH); no shelf input."""
import datetime as dt
from email.utils import parsedate_to_datetime
import hashlib
from http.client import IncompleteRead
import itertools
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from xml.parsers.expat import errors


CATALOGUE = Path(__file__).resolve().parents[1] / 'releases.json'
DAY = dt.timedelta(days=1)
PAGE_GAP = 5
MAX_GAP = 30
# A usual day is ~4,000 records (21 pages); NDL rejects many requests, so a day takes 8-25 minutes.
RUN_SECONDS = 45 * 60
MAX_BACKOFF = 120
TRUNCATED_XML = {errors.codes[value] for value in (
    errors.XML_ERROR_NO_ELEMENTS, errors.XML_ERROR_UNCLOSED_TOKEN,
    errors.XML_ERROR_PARTIAL_CHAR, errors.XML_ERROR_UNCLOSED_CDATA_SECTION,
)}


class OutOfTime(TimeoutError):
    """The run's time budget is spent; the checkpoint continues in the next run."""


class Pace:
    """Gap between pages: wider after each rejection, easing back while NDL answers."""
    gap = PAGE_GAP
    pages = 0

    @classmethod
    def rejected(cls):
        cls.gap = min(MAX_GAP, cls.gap * 2)

    @classmethod
    def answered(cls):
        cls.pages += 1

    @classmethod
    def rest(cls):
        time.sleep(cls.gap)
        cls.gap = max(PAGE_GAP, cls.gap - 1)


def retry_delay(header, attempt):
    backoff = min(MAX_BACKOFF, 15 * 2 ** attempt)
    if header:
        value = header.strip()
        if value.isascii() and value.isdecimal():
            return max(backoff, int(value))
        try:
            until = parsedate_to_datetime(value)
            if until.tzinfo is not None:
                return max(backoff, (until - dt.datetime.now(dt.timezone.utc)).total_seconds())
        except (TypeError, ValueError, OverflowError):
            pass
    return backoff


def read_page(params, deadline):
    url = 'https://ndlsearch.ndl.go.jp/api/oaipmh?' + urllib.parse.urlencode(params)
    for attempt in itertools.count():
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise OutOfTime('collector time budget reached')
        try:
            with urllib.request.urlopen(url, timeout=min(90, remaining)) as response:
                doc = ET.parse(response)
                Pace.answered()
                return doc
        except (urllib.error.URLError, TimeoutError, IncompleteRead, ET.ParseError) as err:
            header = None
            if isinstance(err, urllib.error.HTTPError):
                err.close()
                if err.code != 429:
                    raise
                header = err.headers.get('Retry-After')
                Pace.rejected()
                reason = f"HTTP 429 (Retry-After={header!r})"
            elif isinstance(err, IncompleteRead) or (isinstance(err, ET.ParseError) and err.code in TRUNCATED_XML):
                reason = 'incomplete XML response'
            elif isinstance(getattr(err, 'reason', err), TimeoutError):
                reason = 'read timeout'
            else:
                raise
            delay = retry_delay(header, attempt)
            if delay >= deadline - time.monotonic():
                print(f'NDL {reason}; deferring this page.', flush=True)
                if header:
                    raise       # the caller records how long NDL asked us to stay away
                raise OutOfTime('collector time budget reached') from err
            print(f'NDL {reason}; retrying the same page in {delay:g}s.', flush=True)
            time.sleep(delay)


# Same rule as ndlName in index.html: trailing dates/occupations only tell namesakes apart.
NAME_NOTE = re.compile(r'(?:\d{4}-.*|-\d{4}|(?:pub|active|fl)\b.*|漫画家|漫画原作者|小説家|脚本家|放送作家'
                       r'|絵本作家|児童文学作家|推理作家|作家|イラストレーター|画家)', re.I)


def person_name(raw):
    first, *rest = re.split(r',\s*', raw)
    keep = [x for x in rest[:1] if not NAME_NOTE.fullmatch(x)]
    return ''.join([first, *keep, *(x for x in rest[1:] if re.fullmatch(r'\d+世', x))])


def add_records(doc, rows):
    for it in doc.findall('.//{*}BibResource'):
        vol = it.findtext('{*}volume/{*}Description/{*}value','')
        if not re.fullmatch(r'[0-9０-９]{1,3}',vol) or not 1<=int(vol)<=200: continue
        title = it.findtext('{http://purl.org/dc/elements/1.1/}title/{*}Description/{*}value','')
        author = person_name(it.findtext('{*}creator/{*}Agent/{*}name',''))
        pub = it.findtext('{*}publisher/{*}Agent/{*}name','')
        date = it.findtext('{*}issued','')
        if not (title and author and pub and date[:4].isdigit()) or date[:4]<'2024': continue
        if it.findtext('{*}publicationPlace','JP')!='JP': continue
        for part in it.findall('{*}identifier'):
            if not any(v.endswith('/ISBN') for v in part.attrib.values()): continue
            isbn = (part.text or '').replace('-','')
            if re.fullmatch(r'97[89]\d{10}',isbn):
                rows[isbn]=[isbn,title,int(vol),author,pub,date]


def save_json(dest, data):
    tmp = NamedTemporaryFile(mode='w', encoding='utf8', dir=dest.parent, delete=False)
    tmp_path = Path(tmp.name)
    try:
        with tmp:
            json.dump(data, tmp,
                      ensure_ascii=False, separators=(',', ':'))
            tmp.write('\n')
        if dest.exists():
            tmp_path.chmod(dest.stat().st_mode & 0o777)
        tmp_path.replace(dest)
    finally:
        tmp_path.unlink(missing_ok=True)


def file_hash(path):
    return hashlib.sha256(path.read_bytes() if path.exists() else b'').hexdigest()


def load_progress(checkpoint, base):
    if not checkpoint.exists():
        return {}
    try:
        state = json.loads(checkpoint.read_text('utf8'))
        if state['base'] != base:
            return {}
        dt.date.fromisoformat(state['day'])
        if state['next'] is not None and not isinstance(state['next'], str):
            return {}
        if not isinstance(state['rows'], list) or not all(
                isinstance(row, list) and len(row) == 6 and isinstance(row[0], str)
                for row in state['rows']):
            return {}
        if not isinstance(state.get('retry_at', 0), (int, float)):
            return {}
        return state
    except (ValueError, TypeError, KeyError, UnicodeError):
        return {}


def save_progress(checkpoint, base, day, token=None, rows=(), retry_at=0):
    save_json(checkpoint, dict(base=base, day=str(day), next=token,
                               rows=sorted(rows), retry_at=retry_at))


def collect_day(day, checkpoint, base_hash, deadline, saved):
    # Stage confirmed pages here, then publish the complete UTC day in one write.
    if not saved:
        save_progress(checkpoint, base_hash, day)
    token = saved.get('next')
    pending = {row[0]: row for row in saved.get('rows', [])}
    resumed = bool(token)
    seen = {token} if token else set()
    while True:
        if token:
            params = dict(verb='ListRecords', resumptionToken=token)
        else:
            params = dict(verb='ListRecords', metadataPrefix='dcndl', set='iss-ndl-opac',
                          **{'from': day.isoformat(), 'until': day.isoformat()})
        try:
            doc = read_page(params, deadline)
        except urllib.error.HTTPError as err:
            if err.code == 429 and err.headers.get('Retry-After'):
                wait = retry_delay(err.headers['Retry-After'], 0)
                if wait > 0:
                    retry_at = dt.datetime.now(dt.timezone.utc).timestamp() + wait
                    save_progress(checkpoint, base_hash, day, token, pending.values(), retry_at)
            raise
        err = doc.find('{*}error')
        if err is not None:
            if err.get('code') == 'noRecordsMatch' and not token:
                return pending
            if err.get('code') == 'badResumptionToken' and resumed:
                print(f'Expired continuation for {day}; restarting the day.', flush=True)
                save_progress(checkpoint, base_hash, day)
                token, resumed = None, False
                pending.clear()
                seen.clear()
                Pace.rest()
                continue
            raise ValueError(f"{err.get('code')}: {err.text}")
        if doc.find('{*}ListRecords') is None:
            raise ValueError('missing record list')
        add_records(doc, pending)
        token = doc.findtext('.//{*}resumptionToken')
        if not token:
            return pending
        if token in seen:
            save_progress(checkpoint, base_hash, day)
            raise ValueError('repeated resumption token')
        seen.add(token)
        save_progress(checkpoint, base_hash, day, token, pending.values())
        Pace.rest()


def collect(dest):
    old = json.loads(dest.read_text('utf8')) if dest.exists() else {}
    rows = {r[0]: r for r in old.get('rows', [])}
    yesterday = dt.datetime.now(dt.timezone.utc).date() - DAY
    checkpoint = dest.parent / '.ndl-release-progress.json'
    deadline = time.monotonic() + RUN_SECONDS
    base = file_hash(dest)
    saved = load_progress(checkpoint, base)
    if saved.get('retry_at', 0) > dt.datetime.now(dt.timezone.utc).timestamp():
        raise RuntimeError('NDL Retry-After is still in effect; deferring collection')
    if 'through' in old:
        through = dt.date.fromisoformat(old['through'])
        # When behind, spend the budget on the first unharvested day.
        first = through + DAY if through < yesterday - DAY else through
    else:
        first = yesterday - 6 * DAY
        if saved:
            first = min(first, dt.date.fromisoformat(saved['day']))
    last = yesterday
    if old.get('through', '') >= yesterday.isoformat():
        print('Already caught up; nothing to collect.', flush=True)
        return
    day = first
    if saved:
        resumed_day = dt.date.fromisoformat(saved['day'])
        # The saved page may belong to the new day after a completed overlap.
        latest_resumable = min(last, through + DAY) if 'through' in old else first
        if first <= resumed_day <= latest_resumable:
            day = resumed_day
        else:
            saved = {}
    while day <= last and deadline > time.monotonic():
        print(f'Collecting NDL updates for {day}.', flush=True)
        try:
            update = collect_day(day, checkpoint, base, deadline, saved)
        except OutOfTime as err:
            # Normal for a long day: the finished pages are kept. Only a run that got nothing is a failure.
            if not Pace.pages:
                raise TimeoutError('NDL returned no page during the whole run') from err
            print(f'Time is up after {Pace.pages} pages; {day} continues in the next run.', flush=True)
            return
        rows.update(update)
        save_json(dest, dict(through=day.isoformat(), rows=sorted(rows.values())))
        checkpoint.unlink(missing_ok=True)
        print(len(rows), 'records through', day, flush=True)
        day += DAY
        if day <= last:
            saved = {}
            base = file_hash(dest)
            Pace.rest()


if __name__ == '__main__':
    collect(CATALOGUE)
