package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func openTest(t *testing.T, dir string) *Store {
	t.Helper()
	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}
func TestDurableSnapshotsAndFiles(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	initial := s.Config()
	if initial.Revision != "config-0" || initial.Files == nil || initial.Storage == nil || initial.FileBindings == nil {
		t.Fatalf("fresh snapshot: %+v", initial)
	}
	content := []byte{0, 255, 1, 13, 10}
	files, err := s.Add([]Upload{{Name: "same.stl", Reader: bytes.NewReader(content)}, {Name: "same.stl", Reader: strings.NewReader("second")}}, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Files(".stl")) != 2 || len(s.Files(".3mf")) != 0 || files[0].RuntimeName == files[1].RuntimeName || !strings.HasSuffix(files[0].RuntimeName, ".stl") {
		t.Fatal(files)
	}
	snapshot := Snapshot{Files: []ConfigFile{{Path: ".OrcaSlicer/user/default/machine/a.json", Data: content, Mode: 420, MtimeMs: 1796240000000}}, Storage: map[string]string{"secret": "opaque"}, FileBindings: map[string]string{"Uploads/" + files[0].RuntimeName: files[0].ID}}
	rev, err := s.ReplaceConfig(snapshot, initial.ETag())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.ReplaceConfig(snapshot, initial.ETag()); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale config: %v", err)
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	s = openTest(t, dir)
	got := s.Config()
	if got.Revision != rev || !bytes.Equal(got.Files[0].Data, content) || got.Storage["secret"] != "opaque" || len(got.FileBindings) != 1 {
		t.Fatalf("reopened: %+v", got)
	}
	f, meta, err := s.Content(files[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(f)
	f.Close()
	if !bytes.Equal(body, content) || meta.Size != int64(len(content)) {
		t.Fatal(meta, body)
	}
	replacement, err := s.ReplaceContent(meta.ID, strings.NewReader("changed"), meta.ETag(), 1024)
	if err != nil || replacement.ID != meta.ID || replacement.RuntimeName != meta.RuntimeName {
		t.Fatal(replacement, err)
	}
	if _, err = s.ReplaceContent(meta.ID, strings.NewReader("stale"), meta.ETag(), 1024); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err = s.ReplaceConfig(Snapshot{}, got.ETag()); err != nil {
		t.Fatal(err)
	}
	if len(s.Config().Files) != 0 || len(s.Config().Storage) != 0 || len(s.Config().FileBindings) != 0 {
		t.Fatal("omission did not delete snapshot state")
	}
	s.Close()
	s = openTest(t, dir)
	f, _, err = s.Content(meta.ID)
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(f)
	f.Close()
	if string(body) != "changed" {
		t.Fatal(string(body))
	}
}

func TestValidationAndAtomicBatch(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	for _, path := range []string{"/etc/passwd", "../escape", ".OrcaSlicer/../escape", ".OrcaSlicer//a", ".OrcaSlicer/a\\b", "Uploads/model.stl", ".config/a\x00b", ".config/a\nb"} {
		_, err := s.ReplaceConfig(Snapshot{Files: []ConfigFile{{Path: path, Mode: 420}}}, s.Config().ETag())
		if !errors.Is(err, ErrInvalidPath) {
			t.Errorf("%q: %v", path, err)
		}
	}
	for _, files := range [][]ConfigFile{{{Path: ".config/a"}, {Path: ".config/a"}}, {{Path: ".config/a"}, {Path: ".config/a/b"}}, {{Path: ".config/a", Mode: 0o100644}}} {
		if _, err := s.ReplaceConfig(Snapshot{Files: files}, s.Config().ETag()); !errors.Is(err, ErrInvalidPath) {
			t.Fatal(files, err)
		}
	}
	if _, err := s.ReplaceConfig(Snapshot{FileBindings: map[string]string{"Uploads/missing.stl": "f_missing"}}, s.Config().ETag()); !errors.Is(err, ErrInvalidPath) {
		t.Fatal(err)
	}
	for _, name := range []string{"bad\n.stl", "bad\x00.stl", "../part.stl", "a/b.stl", "a\\b.stl", ""} {
		_, err := s.Add([]Upload{{Name: "valid.stl", Reader: strings.NewReader("one")}, {Name: name, Reader: strings.NewReader("two")}}, 100)
		if !errors.Is(err, ErrInvalidPath) || len(s.Files("")) != 0 {
			t.Fatal(name, err, s.Files(""))
		}
	}
	_, err := s.Add([]Upload{{Name: "one.stl", Reader: strings.NewReader("1234")}, {Name: "two.stl", Reader: strings.NewReader("1234")}}, 7)
	if !errors.Is(err, ErrTooLarge) || len(s.Files("")) != 0 {
		t.Fatal(err, s.Files(""))
	}
	_, err = s.Add([]Upload{{Name: "one.stl", Reader: strings.NewReader("ok")}, {Name: "two.stl", Reader: brokenReader{}}}, 100)
	if err == nil || len(s.Files("")) != 0 {
		t.Fatal(err, s.Files(""))
	}
	assertNoPending(t, dir)
}

type brokenReader struct{}

func (brokenReader) Read([]byte) (int, error) { return 0, errors.New("read failed") }

func TestConcurrentConditionalWrites(t *testing.T) {
	s := openTest(t, t.TempDir())
	tag := s.Config().ETag()
	var wg sync.WaitGroup
	outcomes := make(chan error, 2)
	for range 2 {
		wg.Go(func() {
			_, err := s.ReplaceConfig(Snapshot{}, tag)
			outcomes <- err
		})
	}
	wg.Wait()
	close(outcomes)
	wins, conflicts := 0, 0
	for err := range outcomes {
		if err == nil {
			wins++
		} else if errors.Is(err, ErrConflict) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if wins != 1 || conflicts != 1 {
		t.Fatal(wins, conflicts)
	}
}
func TestDataRootRejectsSymlinkEscapeAndSecondWriter(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	if other, err := Open(dir); err == nil {
		other.Close()
		t.Fatal("second writer accepted")
	}
	s.Close()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "manifest.json"), []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	// The manifest itself may not be redirected outside the configured root.
	escape := t.TempDir()
	if err := os.Symlink(filepath.Join(outside, "manifest.json"), filepath.Join(escape, "manifest.json")); err != nil {
		t.Fatal(err)
	}
	if store, err := Open(escape); err == nil {
		store.Close()
		t.Fatal("followed symlink outside root")
	}
	blobRoot := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(blobRoot, "blobs")); err != nil {
		t.Fatal(err)
	}
	if store, err := Open(blobRoot); err == nil {
		store.Close()
		t.Fatal("accepted escaping blob directory")
	}
}

func TestRuntimeNamesPreserveLongAndUnicodeExtensions(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	names := []string{strings.Repeat("a", 230) + ".stl", "part.模型", "part." + strings.Repeat("x", 90)}
	for _, name := range names {
		files, err := s.Add([]Upload{{Name: name, Reader: strings.NewReader("x")}}, 1)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasSuffix(files[0].RuntimeName, filepath.Ext(name)) || len(files[0].RuntimeName) > 255 {
			t.Fatalf("extension lost or name too long: %q", files[0].RuntimeName)
		}
	}
	s.Close()
	_ = openTest(t, dir)
}

func TestEmptyConfigFilesUseBase64Strings(t *testing.T) {
	s := openTest(t, t.TempDir())
	_, err := s.ReplaceConfig(Snapshot{Files: []ConfigFile{{Path: ".config/empty", Mode: 420}}}, s.Config().ETag())
	if err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(s.Config())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), `"dataBase64":""`) {
		t.Fatalf("empty bytes are not a base64 string: %s", body)
	}
}

func TestFileBindingsRejectFileDirectoryCollisions(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	files, err := s.Add([]Upload{{Name: "part.stl", Reader: strings.NewReader("model")}}, 100)
	if err != nil {
		t.Fatal(err)
	}
	for _, root := range []string{"Uploads", "Downloads", "Projects", "Boolean3d", "Links"} {
		snapshot := Snapshot{FileBindings: map[string]string{root + "/a": files[0].ID, root + "/a/b": files[0].ID}}
		before := s.Config()
		if _, err := s.ReplaceConfig(snapshot, before.ETag()); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("%s: conflicting bindings accepted: %v", root, err)
		}
		if s.Config().Revision != before.Revision {
			t.Fatal("invalid snapshot changed revision")
		}
	}
	s.Close()
	s = openTest(t, dir)
	if len(s.Config().FileBindings) != 0 {
		t.Fatal("invalid bindings survived restart")
	}
}

type gatedReader struct {
	entered chan struct{}
	release <-chan struct{}
	once    sync.Once
	content io.Reader
}

func (r *gatedReader) Read(p []byte) (int, error) {
	r.once.Do(func() { close(r.entered); <-r.release })
	return r.content.Read(p)
}

func TestStalledStreamsLeaveWorkspaceReadable(t *testing.T) {
	for _, operation := range []string{"add", "replace"} {
		t.Run(operation, func(t *testing.T) {
			dir := t.TempDir()
			s := openTest(t, dir)
			initial, err := s.Add([]Upload{{Name: "part.stl", Reader: strings.NewReader("original")}}, 100)
			if err != nil {
				t.Fatal(err)
			}
			entered := make(chan struct{})
			release := make(chan struct{})
			done := make(chan error, 1)
			finished := make(chan struct{})
			t.Cleanup(func() {
				select {
				case <-release:
				default:
					close(release)
				}
				<-finished
			})
			reader := &gatedReader{entered: entered, release: release, content: strings.NewReader("complete")}
			go func() {
				defer close(finished)
				var err error
				if operation == "replace" {
					_, err = s.ReplaceContent(initial[0].ID, reader, initial[0].ETag(), 100)
				} else {
					_, err = s.Add([]Upload{{Name: "other.stl", Reader: reader}}, 100)
				}
				done <- err
			}()
			<-entered // The body read has begun and cannot finish until explicitly released.
			// Probe the known guard before calling readers: a broken implementation must
			// fail deterministically rather than deadlocking the test or using a timeout.
			if !s.mu.TryLock() {
				close(release)
				<-done
				t.Fatal("workspace mutex held while stream is stalled")
			}
			s.mu.Unlock()
			snapshot := s.Config()
			if len(s.Files("")) != 1 {
				t.Fatal("partial upload visible")
			}
			content, _, err := s.Content(initial[0].ID)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(content)
			content.Close()
			if string(body) != "original" {
				t.Fatal(string(body))
			}
			if _, err = s.ReplaceConfig(Snapshot{Storage: map[string]string{"during-upload": "saved"}}, snapshot.ETag()); err != nil {
				t.Fatal(err)
			}
			close(release)
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if s.Config().Storage["during-upload"] != "saved" {
				t.Fatal("stream commit overwrote concurrent config change")
			}
			assertNoPending(t, dir)
		})
	}
}

func TestContentETagIsRecheckedAfterStagedUpload(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	initial, err := s.Add([]Upload{{Name: "part.stl", Reader: strings.NewReader("original")}}, 100)
	if err != nil {
		t.Fatal(err)
	}
	entered := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	finished := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
		<-finished
	})
	reader := &gatedReader{entered: entered, release: release, content: strings.NewReader("loser")}
	go func() {
		defer close(finished)
		_, err := s.ReplaceContent(initial[0].ID, reader, initial[0].ETag(), 100)
		done <- err
	}()
	<-entered
	if !s.mu.TryLock() {
		close(release)
		<-done
		t.Fatal("workspace mutex held while stream is stalled")
	}
	s.mu.Unlock()
	winner, err := s.ReplaceContent(initial[0].ID, strings.NewReader("winner"), initial[0].ETag(), 100)
	if err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; !errors.Is(err, ErrConflict) {
		t.Fatalf("staged stale write: %v", err)
	}
	content, meta, err := s.Content(initial[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(content)
	content.Close()
	if string(body) != "winner" || meta.ETag() != winner.ETag() {
		t.Fatal(string(body), meta)
	}
	assertNoPending(t, dir)
	entries, err := os.ReadDir(filepath.Join(dir, "blobs"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("losing upload published a blob: %d", len(entries))
	}
	s.Close()
	s = openTest(t, dir)
	content, _, err = s.Content(initial[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(content)
	content.Close()
	if string(body) != "winner" {
		t.Fatal(string(body))
	}
}
func assertNoPending(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "pending-") {
			t.Fatal("pending upload left behind:", entry.Name())
		}
	}
}
