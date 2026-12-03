import hashlib
import io
from pathlib import Path
import tarfile
import tempfile
import unittest

import acquire_helper


class HelperAcquisition(unittest.TestCase):
    def archive(self, name='source/helper/bambu-home/LICENSE', kind=None):
        output = io.BytesIO()
        with tarfile.open(fileobj=output, mode='w:gz') as archive:
            entry = tarfile.TarInfo(name)
            if kind:
                entry.type = kind
                entry.linkname = '/outside'
            else:
                entry.size = 3
            archive.addfile(entry, None if kind else io.BytesIO(b'MIT'))
        return output.getvalue()

    def test_extracts_only_verified_regular_helper_files(self):
        body = self.archive()
        with tempfile.TemporaryDirectory() as directory:
            acquire_helper.install(body, Path(directory), hashlib.sha256(body).hexdigest())
            self.assertEqual((Path(directory) / 'bambu-home/LICENSE').read_bytes(), b'MIT')

    def test_rejects_changed_archive_before_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, 'SHA-256'):
                acquire_helper.install(self.archive(), Path(directory), '0' * 64)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def test_rejects_escaping_paths_and_links(self):
        for body in [self.archive('source/helper/../escape'), self.archive(kind=tarfile.SYMTYPE)]:
            with self.subTest(body=body[:10]), tempfile.TemporaryDirectory() as directory:
                with self.assertRaises(ValueError):
                    acquire_helper.install(body, Path(directory), hashlib.sha256(body).hexdigest())


if __name__ == '__main__':
    unittest.main()
