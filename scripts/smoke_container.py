#!/usr/bin/env python3
"""Smoke-test a prebuilt image offline, with writable state only in tmpfs."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import build_opener, ProxyHandler, Request
import uuid


def docker(*args, **kwargs):
    return subprocess.check_output(['docker', *args], text=True, **kwargs).strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image', nargs='?', default='orca-pi:local')
    parser.add_argument('--path-prefix', default='', help='exercise ORCA_PATH_PREFIX and preserved/stripped requests')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    lock = json.loads((root / 'upstream.lock.json').read_text())
    objects = {o['path']: o for o in lock['objects']}
    image = json.loads(docker('image', 'inspect', args.image))[0]['Config']
    assert image['User'] == '10001:10001', image['User']

    # This shell only supervises the real image entrypoint for a process restart.
    # FIFO acknowledgement proves the old process has exited before we read again.
    supervisor = '''
set -eu
printf '%s\n' '{"discovery":false,"search":false}' > /data/printer-link.json
mkfifo /data/control /data/ack
"$@" &
child=$!
while read -r command < /data/control; do
    kill -TERM "$child"
    wait "$child"
    if [ "$command" != restart ]; then exit 0; fi
    "$@" &
    child=$!
    printf 'restarted\n' > /data/ack
done
'''
    name = 'orca-packaging-' + uuid.uuid4().hex
    created = False
    try:
        docker('run', '--rm', '--detach', '--name', name, '--read-only',
               '--tmpfs', '/data:rw,uid=10001,gid=10001,mode=0700',
               '--publish', '127.0.0.1::8080', '--env', 'ORCA_PATH_PREFIX=' + args.path_prefix, '--entrypoint', '/bin/sh',
               args.image, '-c', supervisor, 'smoke-supervisor',
               *image['Entrypoint'], *image['Cmd'])
        created = True
        container = json.loads(docker('inspect', name))[0]
        assert not container['Mounts'], container['Mounts']
        port = container['NetworkSettings']['Ports']['8080/tcp'][0]['HostPort']
        origin = 'http://127.0.0.1:' + port
        prefix = '/' + args.path_prefix.strip('/') if args.path_prefix.strip('/') else ''
        opener = build_opener(ProxyHandler({}))

        def request(path, data=None, method=None, headers=None):
            req = Request(origin + prefix + path, data=data, method=method, headers=headers or {})
            with opener.open(req, timeout=30) as response:
                return response.status, response.headers, response.read()

        def ready():
            # Deadline bounds failure only. Success requires an actual API response.
            deadline = time.monotonic() + 60
            while True:
                try:
                    status, headers, body = request('/api/v1/config')
                    assert status == 200
                    return headers, json.loads(body)
                except HTTPError:
                    raise
                except (URLError, ConnectionError):
                    if time.monotonic() >= deadline:
                        raise
                    if not json.loads(docker('inspect', name))[0]['State']['Running']:
                        raise RuntimeError('container exited before API readiness')

        headers, config = ready()
        assert config['revision'] == 'config-0', config
        assert headers['Cross-Origin-Opener-Policy'] == 'same-origin'
        assert headers['Cross-Origin-Embedder-Policy'] == 'require-corp'
        assert headers['Document-Isolation-Policy'] == 'isolate-and-require-corp'
        entry = '/orca/' + lock['version'] + '/'
        status, headers, body = request('/')
        assert status == 200
        with opener.open(origin + prefix + '/') as response:
            assert response.geturl() == origin + prefix + '/'
        if prefix:
            assert ('/*ORCA_PATH_PREFIX*/' + json.dumps(prefix)).encode() in body
            # Both forwarding styles reach the same host, without changing bytes.
            with opener.open(origin + '/api/v1/config') as response:
                assert json.loads(response.read()) == config
            with opener.open(origin + '/') as response:
                assert ('/*ORCA_PATH_PREFIX*/' + json.dumps(prefix)).encode() in response.read()
            with opener.open(origin + prefix + '/orca/') as response:
                assert response.geturl() == origin + prefix + entry
        assert headers['Cache-Control'] == 'no-store'
        assert b'ORCA_RUNTIME' in body
        assert headers.get_content_type() == 'text/html'
        assert b'server-overlay.js' in body
        assert b'server-project.js' in request(entry)[2]
        _, headers, body = request('/host/server-overlay.js')
        assert headers.get_content_type() == 'text/javascript'
        assert body

        # Startup checks every object. Also check bytes and MIME over HTTP for
        # the program and a lazy resource, catching packaging/path/header errors.
        resource = next(p for p in objects if '/files/' in p and p.endswith('.json'))
        for path, mime in [
                (entry.lstrip('/') + 'orcaslicer.wasm', 'application/wasm'),
                (entry.lstrip('/') + 'orcaslicer.js', 'text/javascript'),
                (resource, 'application/json')]:
            _, headers, body = request('/' + quote(path, safe='/'))
            assert headers.get_content_type() == mime, (path, headers)
            assert len(body) == objects[path]['size'], path
            assert hashlib.sha256(body).hexdigest() == objects[path]['sha256'], path
            assert headers['Cross-Origin-Resource-Policy'] == 'same-origin'

        file_body = b'solid packaging\nendsolid packaging\n'
        multipart = (b'--packaging-boundary\r\nContent-Disposition: form-data; '
                     b'name="files"; filename="part.stl"\r\n'
                     b'Content-Type: application/octet-stream\r\n\r\n' + file_body +
                     b'\r\n--packaging-boundary--\r\n')
        status, _, body = request('/api/v1/files', multipart, 'POST', {
            'Content-Type': 'multipart/form-data; boundary=packaging-boundary'})
        assert status == 201
        uploaded = json.loads(body)['files'][0]
        content_path = '/api/v1/files/' + uploaded['id'] + '/content'
        _, config_headers, _ = request('/api/v1/config')
        snapshot = {
            'files': [{'path': '.OrcaSlicer/packaging.ini',
                       'dataBase64': base64.b64encode(b'packaging=true\n').decode(),
                       'mode': 384, 'mtimeMs': 1700000000000}],
            'storage': {'packaging': 'persisted'},
            'fileBindings': {'Uploads/' + uploaded['runtimeName']: uploaded['id']}}
        status, _, _ = request('/api/v1/config', json.dumps(snapshot).encode(), 'PUT', {
            'Content-Type': 'application/json', 'If-Match': config_headers['ETag']})
        assert status == 200
        _, saved_headers, saved_config = request('/api/v1/config')
        assert json.loads(saved_config) == {'revision': 'config-1', **snapshot}
        assert request(content_path)[2] == file_body

        assert docker('exec', name, '/bin/sh', '-c',
                      'printf "restart\\n" > /data/control; cat /data/ack') == 'restarted'
        ready()
        _, restored_headers, restored_config = request('/api/v1/config')
        assert restored_config == saved_config
        assert restored_headers['ETag'] == saved_headers['ETag']
        assert json.loads(request('/api/v1/files')[2])['files'] == [uploaded]
        assert request(content_path)[2] == file_body
        print('PASS: real host, API/file/config, overlay, pristine WASM/JS/resource, '
              'and process-restart persistence (tmpfs, read-only root), prefix=' + repr(prefix))
    except BaseException:
        if created:
            subprocess.run(['docker', 'logs', name], check=False)
        raise
    finally:
        if created:
            docker('rm', '--force', '--volumes', name)


if __name__ == '__main__':
    main()
