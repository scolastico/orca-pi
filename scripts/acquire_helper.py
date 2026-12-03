#!/usr/bin/env python3
"""Install the pinned MIT printer helper source; no npm packages or runtime downloads."""
import argparse
import hashlib
import io
from pathlib import Path, PurePosixPath
import subprocess
import tarfile

COMMIT = '4a94c2b23d6438591fa5b8c198713fadaed437d4'
SHA256 = '775115abff234c665cfc4aabbf198b2ce02aef9c90f32abbcdf78e6628f8740b'
URL = f'https://codeload.github.com/boolean3d/slicers.wasm/tar.gz/{COMMIT}'


def install(body, destination, expected=SHA256):
    if hashlib.sha256(body).hexdigest() != expected:
        raise ValueError('printer helper archive SHA-256 mismatch')
    root = destination.resolve()
    with tarfile.open(fileobj=io.BytesIO(body), mode='r:gz') as archive:
        for entry in archive:
            parts = entry.name.split('/')
            if len(parts) < 3 or parts[1] != 'helper' or entry.isdir():
                continue
            relative = PurePosixPath(*parts[2:])
            if not entry.isfile() or any(p in ('', '.', '..') for p in parts[2:]):
                raise ValueError('unsafe helper archive entry')
            target = root.joinpath(relative)
            if not target.resolve().is_relative_to(root):
                raise ValueError('helper destination escapes installation')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.extractfile(entry).read())
    (root / 'SOURCE.txt').write_text(f'{URL}\ncommit {COMMIT}\narchive sha256 {expected}\nMIT: LICENSE and bambu-home/LICENSE\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dest', type=Path, default=Path('printer-link/upstream'))
    parser.add_argument('--archive', type=Path, help='reuse a cached archive; the same SHA-256 check applies')
    args = parser.parse_args()
    body = args.archive.read_bytes() if args.archive else subprocess.check_output([
        'curl', '--fail', '--location', '--silent', '--show-error', '--max-time', '180',
        '--proto', '=https', '--proto-redir', '=https', URL])
    install(body, args.dest)
    print(f'Verified printer helper {COMMIT} installed at {args.dest}')


if __name__ == '__main__':
    main()
