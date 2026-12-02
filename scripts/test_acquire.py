import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('acquire', Path(__file__).with_name('acquire.py'))
acquire = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acquire)


class AcquisitionTests(unittest.TestCase):
    def test_inventory_preserves_paths_and_skip_bytes(self):
        data = {'base': 'files', 'startFiles': [['a.wasm', 7, 'abcdef12345678901234']],
                'files': [['/orca/resources/a b.drc', 9, 3, '0123456789abcdef0123']],
                'fonts': [['/fonts/a.woff2', 4, 0, '1234567890abcdef0123']],
                'top': [['resources/a.html', 5, 'aaaabbbbccccddddeeee']]}
        objects = acquire.inventory(('window.SLICER_FILES=' + json.dumps(data) + ';').encode(), b'<script src="helper.js"></script>')
        objects = {o['path']: o for o in objects}
        self.assertIn('orca/2.3.2-oto34s4/files/orca/resources/a b.drc', objects)
        self.assertIn('orca/resources/a.html', objects)
        self.assertIn('orca/wxwebview-sw.js', objects)
        self.assertIn('orca/2.3.2-oto34s4/NOTICES.txt', objects)
        self.assertIn('orca/2.3.2-oto34s4/helper.js', objects)
        lazy = objects['orca/2.3.2-oto34s4/files/orca/resources/a b.drc']
        self.assertEqual(lazy['size'], 12)
        self.assertEqual(lazy['publishedSize'], 9)
        self.assertEqual(lazy['skip'], 3)
        self.assertIn('a%20b.drc', lazy['url'])

    def test_verification_rejects_mismatches(self):
        body = b'\x00\x00payload'
        obj = {'path': 'orca/a', 'size': len(body), 'sha256': hashlib.sha256(body).hexdigest()}
        acquire.verify(body, obj)
        for bad in [b'payload', b'\x00\x00payloae']:
            with self.assertRaises(ValueError):
                acquire.verify(bad, obj)
        with self.assertRaises(ValueError):
            acquire.verify(body, {**obj, 'sha256Prefix': 'ffffffff'})

    def test_manifest_is_data_not_executable_code(self):
        with self.assertRaises(ValueError):
            acquire.inventory(b'window.SLICER_FILES=doSomething();', b'')
        with self.assertRaises(ValueError):
            acquire.inventory(b'window.SLICER_FILES={};evil();', b'')

    def test_paths_stay_under_destination(self):
        for path in ['../bad', '/absolute', 'orca/../../bad', 'orca/./bad', 'orca/a\\b']:
            with self.subTest(path=path), self.assertRaises(ValueError):
                acquire.safe_path(path)

    def test_fetch_checks_existing_bytes_and_never_reuses_corruption(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'orca/a'
            target.parent.mkdir()
            target.write_bytes(b'changed')
            obj = {'path': 'orca/a', 'url': 'https://unused.invalid/a', 'size': 4,
                   'sha256': hashlib.sha256(b'good').hexdigest()}
            # A corrupt cached object must fail rather than be silently trusted.
            with self.assertRaises(ValueError):
                acquire.acquire_one(root, obj)

    def test_dictionary_fonts_and_versioned_top_override(self):
        data = {'base': 'files', 'fonts': [{'path': '/orca/fonts/a.ttf', 'bytes': 7, 'hash': 'a' * 20}],
                'top': [['resources/a.html', 5, 'b' * 20, 'files/orca/resources/a.html']]}
        objects = acquire.inventory(('window.SLICER_FILES=' + json.dumps(data)).encode(), b'')
        objects = {o['path']: o for o in objects}
        self.assertEqual(objects['orca/2.3.2-oto34s4/files/orca/fonts/a.ttf']['size'], 7)
        self.assertIn('orca/2.3.2-oto34s4/files/orca/resources/a.html', objects)
        self.assertNotIn('orca/resources/a.html', objects)
