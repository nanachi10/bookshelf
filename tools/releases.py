"""Incrementally collect public numbered books (NDL OAI-PMH); no shelf input."""
import datetime as dt
from email.utils import parsedate_to_datetime
import json
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET


CATALOGUE = Path(__file__).resolve().parents[1] / 'releases.json'
WINDOW_DAYS = 3  # Inclusive, with the previous through date collected again.
MAX_RETRIES = 3
MAX_WAIT_SECONDS = 120


def retry_delay(header, attempt):
    backoff = 15 * 2 ** attempt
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


def read_page(params):
    url = 'https://ndlsearch.ndl.go.jp/api/oaipmh?' + urllib.parse.urlencode(params)
    for attempt in range(MAX_RETRIES + 1):
        try:
            with urllib.request.urlopen(url, timeout=90) as response:
                return ET.parse(response)
        except urllib.error.HTTPError as err:
            err.close()
            if err.code != 429 or attempt == MAX_RETRIES:
                raise
            delay = retry_delay(err.headers.get('Retry-After'), attempt)
            if delay > MAX_WAIT_SECONDS:
                print(f'NDL requested a {delay:g}s wait; deferring this window.', flush=True)
                raise
            print(f'NDL HTTP 429; retrying the same page in {delay:g}s.', flush=True)
            time.sleep(delay)


def add_records(doc, rows):
    for it in doc.findall('.//{*}BibResource'):
        vol = it.findtext('{*}volume/{*}Description/{*}value','')
        if not re.fullmatch(r'[0-9０-９]{1,3}',vol) or not 1<=int(vol)<=200: continue
        title = it.findtext('{http://purl.org/dc/elements/1.1/}title/{*}Description/{*}value','')
        author = re.sub(r',\s*\d{4}-.*','',it.findtext('{*}creator/{*}Agent/{*}name','')).replace(', ','')
        pub = it.findtext('{*}publisher/{*}Agent/{*}name','')
        date = it.findtext('{*}issued','')
        if not (title and author and pub and date[:4].isdigit()) or date[:4]<'2024': continue
        if it.findtext('{*}publicationPlace','JP')!='JP': continue
        for part in it.findall('{*}identifier'):
            if not any(v.endswith('/ISBN') for v in part.attrib.values()): continue
            isbn = (part.text or '').replace('-','')
            if re.fullmatch(r'97[89]\d{10}',isbn):
                rows[isbn]=[isbn,title,int(vol),author,pub,date]


def collect(dest):
    old = json.loads(dest.read_text('utf8')) if dest.exists() else {}
    rows = {r[0]: r for r in old.get('rows', [])}
    yesterday = dt.datetime.now(dt.timezone.utc).date() - dt.timedelta(days=1)
    start = dt.date.fromisoformat(old['through']) if 'through' in old else yesterday - dt.timedelta(days=6)
    if start > yesterday:
        return
    end = min(yesterday, start + dt.timedelta(days=WINDOW_DAYS - 1))
    print(f'Collecting NDL updates from {start} through {end}.', flush=True)
    params = dict(verb='ListRecords', metadataPrefix='dcndl', set='iss-ndl-opac',
                  **{'from': start.isoformat(), 'until': end.isoformat()})
    seen_tokens = set()
    while True:
        doc = read_page(params)
        err = doc.find('{*}error')
        if err is not None:
            if err.get('code') == 'noRecordsMatch' and not seen_tokens:
                break
            raise ValueError(f"{err.get('code')}: {err.text}")
        if doc.find('{*}ListRecords') is None:
            raise ValueError('missing record list')
        add_records(doc, rows)
        token = doc.findtext('.//{*}resumptionToken')
        if not token:
            break
        if token in seen_tokens:
            raise ValueError('repeated resumption token')
        seen_tokens.add(token)
        params = dict(verb='ListRecords', resumptionToken=token)
        time.sleep(3)

    tmp = NamedTemporaryFile(mode='w', encoding='utf8', dir=dest.parent, delete=False)
    tmp_path = Path(tmp.name)
    try:
        with tmp:
            json.dump(dict(through=end.isoformat(), rows=sorted(rows.values())), tmp,
                      ensure_ascii=False, separators=(',', ':'))
            tmp.write('\n')
        if dest.exists():
            tmp_path.chmod(dest.stat().st_mode & 0o777)
        tmp_path.replace(dest)
    finally:
        tmp_path.unlink(missing_ok=True)
    print(len(rows), 'records through', end)


if __name__ == '__main__':
    collect(CATALOGUE)
