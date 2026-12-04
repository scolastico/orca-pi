#!/usr/bin/env python3
"""Acquire decoded, pristine OrcaSlicer objects; never execute remote JavaScript."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
from urllib.parse import quote, urljoin, urlsplit

ORIGIN = 'https://slicers.boolean3d.com'
VERSION = '2.3.2-oto34s4'
BASE = f'orca/{VERSION}/'
# Research observations, decoded response bodies, 2026-12-02.
PINS = {
    'files.js': '2b7cdb645e2b7aaa2216046fe716209c0d715b7e4e41a3540af9eda152be1c85',
    'orcaslicer.js': '5010f945e4ff4221ef11cc892440411c8ca7238b51b8b7e2349462cf7b537068',
    'orcaslicer.wasm': 'e88203ea7a929e25b5adc8875732c8fdd330dbc7def8387d963f20897ff9e0bc',
    'wxwebview-sw.js': 'eed0e1f00520c5b2c589f36ec1500cb0774603f67457da9485b3888a50b11305',
}


def safe_path(path):
    if (not path or path.startswith('/') or '\\' in path or
            any(p in ('', '.', '..') for p in path.split('/')) or
            any(ord(c) < 32 for c in path)):
        raise ValueError(f'unsafe artifact path: {path!r}')
    return path


class References(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        ref = attrs.get('src') if tag == 'script' else attrs.get('href') if tag == 'link' else None
        if ref and not ref.startswith('data:'):
            self.paths.append(ref)


def inventory(files_body, index_body):
    match = re.fullmatch(rb'\s*window\.SLICER_FILES\s*=\s*(\{.*\})\s*;?\s*', files_body, re.S)
    if not match:
        raise ValueError('files.js is not the expected JSON assignment')
    data = json.loads(match[1])
    objects = {}

    def add(path, size=None, prefix=None):
        safe_path(path)
        obj = {'path': path, 'url': ORIGIN + '/' + quote(path, safe='/'), 'size': size}
        if prefix:
            obj['sha256Prefix'] = prefix
        pin = PINS.get(PurePosixPath(path).name)
        if pin:
            obj['sha256'] = pin
        old = objects.get(path)
        if old:
            for k, v in obj.items():
                if v is not None:
                    if old.get(k) is not None and old[k] != v:
                        raise ValueError(f'conflicting upstream inventory: {path}')
                    old[k] = v
        else:
            objects[path] = obj

    for name in ['index.html', 'files.js', 'SOURCE.txt', 'LICENSE.txt', 'NOTICES.txt']:
        add(BASE + name)
    for name, size, prefix in data.get('startFiles', []):
        add(BASE + name, size, prefix)
    for name in data.get('start', []):
        add(BASE + name)
    for name, size, skip, prefix in data.get('files', []):
        path = BASE + data['base'] + '/' + name.lstrip('/')
        add(path, size + skip, prefix)
        objects[path].update(publishedSize=size, skip=skip)
    for font in data.get('fonts', []):
        if isinstance(font, dict):
            add(BASE + data['base'] + '/' + font['path'].lstrip('/'), font['bytes'], font['hash'])
        else:
            name, size, skip, prefix = font
            path = BASE + data['base'] + '/' + name.lstrip('/')
            add(path, size + skip, prefix)
            objects[path].update(publishedSize=size, skip=skip)
    for entry in data.get('top', []):
        name, size, prefix, *alternate = entry
        add(BASE + alternate[0] if alternate else 'orca/' + name, size, prefix)
    refs = References()
    refs.feed(index_body.decode('utf-8'))
    for ref in refs.paths:
        resolved = urlsplit(urljoin(ORIGIN + '/' + BASE, ref))
        if resolved.netloc != urlsplit(ORIGIN).netloc or resolved.query or resolved.fragment:
            raise ValueError(f'unexpected external entry reference: {ref}')
        add(resolved.path.lstrip('/'))
    add('orca/wxwebview-sw.js')
    return sorted(objects.values(), key=lambda o: o['path'])


def verify(body, obj):
    digest = hashlib.sha256(body).hexdigest()
    if obj.get('size') is not None and len(body) != obj['size']:
        raise ValueError(f"length mismatch for {obj['path']}: {len(body)} != {obj['size']}")
    if obj.get('sha256') and digest != obj['sha256']:
        raise ValueError(f"SHA-256 mismatch for {obj['path']}: {digest}")
    if obj.get('sha256Prefix') and not digest.startswith(obj['sha256Prefix']):
        raise ValueError(f"published SHA-256 prefix mismatch for {obj['path']}: {digest}")
    return digest


def download(url):
    return subprocess.run(['curl', '--fail', '--location', '--compressed', '--silent',
                           '--show-error', '--max-time', '180', '--proto', '=https',
                           '--proto-redir', '=https', url], check=True, stdout=subprocess.PIPE).stdout


def acquire_one(root, obj):
    root = root.resolve()
    target = root / safe_path(obj['path'])
    # Resolve before any write, including parent creation, to reject symlink escapes.
    if not target.resolve().is_relative_to(root):
        raise ValueError(f'path escapes destination: {target}')
    if target.exists():
        body = target.read_bytes()
    else:
        body = download(obj['url'])
        verify(body, obj)
        target.parent.mkdir(parents=True, exist_ok=True)
        # A failed write is retained and rejected by verification on the next run.
        with target.open('xb') as output:
            output.write(body)
    digest = verify(body, obj)
    return {**obj, 'size': len(body), 'sha256': digest}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dest', type=Path, default=Path('artifacts'))
    parser.add_argument('--lock', type=Path, default=Path(__file__).resolve().parents[1] / 'upstream.lock.json')
    parser.add_argument('--record-lock', action='store_true', help='maintainer bootstrap; verifies published lengths/prefixes and research pins')
    parser.add_argument('--jobs', type=int, default=8)
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error('--jobs must be positive')
    if args.record_lock:
        files = download(ORIGIN + '/' + BASE + 'files.js')
        verify(files, {'path': 'files.js', 'sha256': PINS['files.js']})
        index = download(ORIGIN + '/' + BASE)
        objects = inventory(files, index)
    else:
        lock = json.loads(args.lock.read_text())
        if lock['version'] != VERSION or lock['origin'] != ORIGIN:
            raise ValueError('unexpected lock provenance')
        objects = lock['objects']
        for obj in objects:
            if not re.fullmatch('[a-f0-9]{64}', obj.get('sha256', '')):
                raise ValueError('lock contains missing/invalid full SHA-256')
            if obj['url'] != ORIGIN + '/' + quote(safe_path(obj['path']), safe='/'):
                raise ValueError('lock URL/path mismatch')
    args.dest.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        complete = []
        for obj in pool.map(lambda o: acquire_one(args.dest, o), objects):
            complete.append(obj)
            if len(complete) % 200 == 0:
                print(f'verified {len(complete)}/{len(objects)}', flush=True)
    if args.record_lock:
        lock = {'version': VERSION, 'origin': ORIGIN, 'sourceCommitInspected':
                '4a94c2b23d6438591fa5b8c198713fadaed437d4',
                'note': 'SHA-256 hashes decoded HTTP bodies, including lazy-file skip bytes. Inspected source is not an attestation of the published package. SOURCE.txt is retained verbatim.',
                'objects': complete}
        args.lock.write_text(json.dumps(lock, indent=2, ensure_ascii=False) + '\n')
    print(f'verified {len(complete)} objects; {sum(o["size"] for o in complete)} decoded bytes')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        print(f'acquisition failed: {error}', file=sys.stderr)
        sys.exit(1)
