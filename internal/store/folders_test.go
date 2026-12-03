package store

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func folderTest(t *testing.T, s *Store, parent, name string) Folder {
	t.Helper()
	view, err := s.ListFolder(parent, "")
	if err != nil {
		t.Fatal(err)
	}
	folder, err := s.CreateFolder(parent, name, view.ETag())
	if err != nil {
		t.Fatal(err)
	}
	return folder
}
func workspaceTag(t *testing.T, s *Store) string {
	t.Helper()
	view, err := s.ListFolder(RootID, "")
	if err != nil {
		t.Fatal(err)
	}
	return view.ETag()
}
func TestFolderLifecyclePreservesFilesAndBindings(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	parent := folderTest(t, s, RootID, "Models")
	child := folderTest(t, s, parent.ID, "Empty")
	files, err := s.AddTo(parent.ID, []Upload{{Name: "part.stl", Reader: strings.NewReader("mesh\x00")}, {Name: "other.3mf", Reader: strings.NewReader("project")}}, 100, workspaceTag(t, s))
	if err != nil {
		t.Fatal(err)
	}
	original := files[0]
	snapshot := Snapshot{Files: []ConfigFile{{Path: ".config/keep", Data: []byte("config"), Mode: 0600}}, Storage: StringMap{"keep": "yes"}, FileBindings: StringMap{"Uploads/" + original.RuntimeName: original.ID, "Downloads/saved.3mf": original.ID}}
	if _, err = s.ReplaceConfig(snapshot, s.Config().ETag()); err != nil {
		t.Fatal(err)
	}
	configTag := s.Config().ETag()
	view, err := s.ListFolder(parent.ID, ".stl")
	if err != nil || len(view.Folders) != 1 || len(view.Files) != 1 || len(view.Breadcrumbs) != 2 || view.Breadcrumbs[0].ID != RootID || view.Breadcrumbs[1].Name != "Models" {
		t.Fatal(view, err)
	}
	moved, err := s.MoveFile(original.ID, child.ID, "renamed.stl", view.ETag())
	if err != nil || moved.ID != original.ID || moved.RuntimeName != original.RuntimeName || moved.SHA256 != original.SHA256 || moved.ParentID != child.ID {
		t.Fatal(moved, err)
	}
	if s.Config().ETag() != configTag {
		t.Fatal("metadata edit invalidated native bindings")
	}
	parent, err = s.MoveFolder(parent.ID, RootID, "Renamed", workspaceTag(t, s))
	if err != nil {
		t.Fatal(err)
	}
	view, err = s.ListFolder(child.ID, "")
	if err != nil || len(view.Files) != 1 || len(view.Breadcrumbs) != 3 || view.Breadcrumbs[1].Name != "Renamed" {
		t.Fatal(view, err)
	}
	s.Close()
	s = openTest(t, dir)
	content, meta, err := s.Content(original.ID)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(content)
	content.Close()
	if err != nil || string(body) != "mesh\x00" || meta.Name != "renamed.stl" || meta.ParentID != child.ID {
		t.Fatal(meta, string(body), err)
	}
	if err = s.DeleteFile(original.ID, workspaceTag(t, s)); err != nil {
		t.Fatal(err)
	}
	if len(s.Config().FileBindings) != 0 || s.Config().Storage["keep"] != "yes" || s.Config().ETag() == configTag || len(s.Config().Files) != 1 || string(s.Config().Files[0].Data) != "config" {
		t.Fatal(s.Config())
	}
	if _, err = s.ReplaceConfig(snapshot, configTag); !errors.Is(err, ErrConflict) {
		t.Fatal("stale config", err)
	}
	if _, err = s.ReplaceContent(original.ID, strings.NewReader("resurrect"), original.ETag(), 100); !errors.Is(err, ErrConflict) {
		t.Fatal("stale content", err)
	}
	if err = s.DeleteFolder(child.ID, workspaceTag(t, s)); err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteFolder(parent.ID, workspaceTag(t, s)); !errors.Is(err, ErrNotEmpty) {
		t.Fatal(err)
	}
	if err = s.DeleteFile(files[1].ID, workspaceTag(t, s)); err != nil {
		t.Fatal(err)
	}
	if err = s.DeleteFolder(parent.ID, workspaceTag(t, s)); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = openTest(t, dir)
	view, err = s.ListFolder(RootID, "")
	if err != nil || len(view.Files) != 0 || len(view.Folders) != 0 || len(s.Config().FileBindings) != 0 {
		t.Fatal(view, err)
	}
	assertNoPending(t, dir)
}
func TestFolderValidationAndConflictsAreAtomic(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	parent := folderTest(t, s, RootID, "parent")
	child := folderTest(t, s, parent.ID, "child")
	files, err := s.AddTo(parent.ID, []Upload{{Name: "part.stl", Reader: strings.NewReader("mesh")}}, 100, workspaceTag(t, s))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"", ".", "..", "a/b", `a\b`, "bad\n", strings.Repeat("a", 241)} {
		tag := workspaceTag(t, s)
		if _, err = s.CreateFolder(RootID, name, tag); !errors.Is(err, ErrInvalidPath) {
			t.Fatal(name, err)
		}
		if workspaceTag(t, s) != tag {
			t.Fatal("invalid create mutated manifest")
		}
	}
	for _, operation := range []struct {
		name string
		want error
		run  func(string) error
	}{
		{"folder collision", ErrNameConflict, func(tag string) error { _, e := s.CreateFolder(parent.ID, "part.stl", tag); return e }},
		{"file collision", ErrNameConflict, func(tag string) error { _, e := s.MoveFile(files[0].ID, parent.ID, "child", tag); return e }},
		{"cycle", ErrInvalidPath, func(tag string) error { _, e := s.MoveFolder(parent.ID, child.ID, "loop", tag); return e }},
		{"self cycle", ErrInvalidPath, func(tag string) error { _, e := s.MoveFolder(parent.ID, parent.ID, "loop", tag); return e }},
		{"missing parent", ErrNotFound, func(tag string) error { _, e := s.CreateFolder("d_missing", "x", tag); return e }},
		{"root move", ErrInvalidPath, func(tag string) error { _, e := s.MoveFolder(RootID, child.ID, "x", tag); return e }},
		{"root delete", ErrInvalidPath, func(tag string) error { return s.DeleteFolder(RootID, tag) }},
		{"not empty", ErrNotEmpty, func(tag string) error { return s.DeleteFolder(parent.ID, tag) }},
		{"batch duplicate", ErrNameConflict, func(tag string) error {
			_, e := s.AddTo(parent.ID, []Upload{{Name: "new", Reader: strings.NewReader("one")}, {Name: "new", Reader: strings.NewReader("two")}}, 100, tag)
			return e
		}},
		{"batch collision", ErrNameConflict, func(tag string) error {
			_, e := s.AddTo(parent.ID, []Upload{{Name: "new", Reader: strings.NewReader("one")}, {Name: "child", Reader: strings.NewReader("two")}}, 100, tag)
			return e
		}},
		{"batch read failure", nil, func(tag string) error {
			_, e := s.AddTo(parent.ID, []Upload{{Name: "new", Reader: strings.NewReader("one")}, {Name: "bad", Reader: brokenReader{}}}, 100, tag)
			return e
		}},
	} {
		t.Run(operation.name, func(t *testing.T) {
			tag := workspaceTag(t, s)
			err := operation.run(tag)
			if err == nil || operation.want != nil && !errors.Is(err, operation.want) {
				t.Fatal(err)
			}
			if workspaceTag(t, s) != tag || len(s.Files("")) != 1 {
				t.Fatal("failed operation changed workspace")
			}
			assertNoPending(t, dir)
		})
	}
	old := workspaceTag(t, s)
	folderTest(t, s, RootID, "another")
	if _, err = s.MoveFile(files[0].ID, RootID, "x", old); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if err = s.DeleteFile(files[0].ID, ""); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
}

func TestVersionOneFilesAndEmptyFoldersSurviveRestart(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	// Legacy duplicate names must remain accessible with unchanged native identities.
	files, err := s.Add([]Upload{{Name: "same.stl", Reader: strings.NewReader("one")}, {Name: "same.stl", Reader: strings.NewReader("two")}}, 100)
	if err != nil {
		t.Fatal(err)
	}
	snapshot := Snapshot{FileBindings: StringMap{"Uploads/" + files[0].RuntimeName: files[0].ID}}
	if _, err = s.ReplaceConfig(snapshot, s.Config().ETag()); err != nil {
		t.Fatal(err)
	}
	s.Close()
	body, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var legacy map[string]any
	if err = json.Unmarshal(body, &legacy); err != nil {
		t.Fatal(err)
	}
	legacy["version"] = 1
	delete(legacy, "folders")
	delete(legacy, "workspaceSequence")
	for _, v := range legacy["files"].(map[string]any) {
		delete(v.(map[string]any), "parentId")
	}
	body, err = json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "manifest.json"), body, 0600); err != nil {
		t.Fatal(err)
	}
	s = openTest(t, dir)
	view, err := s.ListFolder(RootID, "")
	if err != nil || len(view.Files) != 2 || view.Folder.ID != RootID || view.Folder.ParentID != "" {
		t.Fatal(view, err)
	}
	for _, f := range view.Files {
		if f.ParentID != RootID || f.Name != "same.stl" {
			t.Fatal(f)
		}
	}
	content, meta, err := s.Content(files[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	content.Close()
	if meta.RuntimeName != files[0].RuntimeName || s.Config().FileBindings["Uploads/"+files[0].RuntimeName] != files[0].ID {
		t.Fatal(meta)
	}
	empty := folderTest(t, s, RootID, "empty")
	s.Close()
	s = openTest(t, dir)
	view, err = s.ListFolder(empty.ID, "")
	if err != nil || len(view.Files) != 0 || len(view.Folders) != 0 {
		t.Fatal(view, err)
	}
}

// A streaming write must commit against live metadata, never a captured manifest.
func TestFolderAndDeletionRacesWithStreams(t *testing.T) {
	for _, operation := range []string{"upload-config", "upload-parent-delete", "upload-collision", "replace-move", "replace-delete"} {
		t.Run(operation, func(t *testing.T) {
			dir := t.TempDir()
			s := openTest(t, dir)
			parent := folderTest(t, s, RootID, "parent")
			initial, err := s.Add([]Upload{{Name: "part.stl", Reader: strings.NewReader("original")}}, 100)
			if err != nil {
				t.Fatal(err)
			}
			tag := workspaceTag(t, s)
			entered := make(chan struct{})
			release := make(chan struct{})
			done := make(chan error, 1)
			reader := &gatedReader{entered: entered, release: release, content: strings.NewReader("complete")}
			t.Cleanup(func() {
				select {
				case <-release:
				default:
					close(release)
				}
				<-done
			})
			go func() {
				var err error
				if strings.HasPrefix(operation, "replace") {
					_, err = s.ReplaceContent(initial[0].ID, reader, initial[0].ETag(), 100)
				} else {
					_, err = s.AddTo(parent.ID, []Upload{{Name: "new.stl", Reader: reader}, {Name: "second.stl", Reader: strings.NewReader("second")}}, 100, tag)
				}
				done <- err
			}()
			<-entered
			if !s.mu.TryLock() {
				close(release)
				t.Fatal("stream holds workspace mutex")
			}
			s.mu.Unlock()
			view, err := s.ListFolder(parent.ID, "")
			if err != nil || len(view.Files) != 0 {
				t.Fatal("partial batch visible", view, err)
			}
			want := error(nil)
			switch operation {
			case "upload-config":
				_, err = s.ReplaceConfig(Snapshot{Storage: StringMap{"during": "saved"}}, s.Config().ETag())
			case "upload-parent-delete":
				err = s.DeleteFolder(parent.ID, tag)
				want = ErrConflict
			case "upload-collision":
				_, err = s.CreateFolder(parent.ID, "new.stl", tag)
				want = ErrConflict
			case "replace-move":
				_, err = s.MoveFile(initial[0].ID, parent.ID, "renamed.stl", tag)
			case "replace-delete":
				err = s.DeleteFile(initial[0].ID, tag)
				want = ErrConflict
			}
			if err != nil {
				t.Fatal(err)
			}
			close(release)
			outcome := <-done
			done <- outcome // Cleanup joins the writer even after an assertion failure.
			if !errors.Is(outcome, want) {
				t.Fatal(outcome, want)
			}
			if operation == "upload-config" {
				view, err = s.ListFolder(parent.ID, "")
				if err != nil || len(view.Files) != 2 || s.Config().Storage["during"] != "saved" {
					t.Fatal(view, err, s.Config())
				}
			}
			if operation == "replace-move" {
				f, meta, err := s.Content(initial[0].ID)
				if err != nil {
					t.Fatal(err)
				}
				body, err := io.ReadAll(f)
				f.Close()
				if err != nil || string(body) != "complete" || meta.Name != "renamed.stl" || meta.ParentID != parent.ID || meta.RuntimeName != initial[0].RuntimeName {
					t.Fatal(meta, err)
				}
			}
			entries, err := os.ReadDir(filepath.Join(dir, "blobs"))
			if err != nil {
				t.Fatal(err)
			}
			if want != nil && len(entries) != 1 {
				t.Fatal("losing stream published bytes", len(entries))
			}
			assertNoPending(t, dir)
		})
	}
}

func TestFolderManifestRejectsInvalidGraphAndNamespaces(t *testing.T) {
	a := "d_00000000000000000000000000000001"
	b := "d_00000000000000000000000000000002"
	for _, folders := range []map[string]Folder{
		{a: {ID: a, ParentID: RootID, Name: "same"}, b: {ID: b, ParentID: RootID, Name: "same"}},
		{a: {ID: a, ParentID: b, Name: "a"}, b: {ID: b, ParentID: a, Name: "b"}},
		{a: {ID: a, ParentID: "missing", Name: "a"}},
		{a: {ID: a, ParentID: b, Name: "a"}, b: {ID: b, ParentID: "missing", Name: "b"}},
		{a: {ID: a, ParentID: RootID, Name: "part.stl"}},
	} {
		st := state{Folders: folders, Files: map[string]File{"f_test": {Name: "part.stl", ParentID: RootID}}}
		if err := validateFolders(st); err == nil {
			t.Fatal("invalid manifest accepted", folders)
		}
	}
}

func TestMovingFolderKeepsDescendantIdentities(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	source := folderTest(t, s, RootID, "source")
	destination := folderTest(t, s, RootID, "destination")
	child := folderTest(t, s, source.ID, "child")
	files, err := s.AddTo(child.ID, []Upload{{Name: "part.stl", Reader: strings.NewReader("mesh")}}, 100, workspaceTag(t, s))
	if err != nil {
		t.Fatal(err)
	}
	moved, err := s.MoveFolder(source.ID, destination.ID, "moved", workspaceTag(t, s))
	if err != nil || moved.ID != source.ID || moved.ParentID != destination.ID {
		t.Fatal(moved, err)
	}
	s.Close()
	s = openTest(t, dir)
	view, err := s.ListFolder(child.ID, "")
	if err != nil || len(view.Files) != 1 || view.Files[0] != files[0] || len(view.Breadcrumbs) != 4 || view.Breadcrumbs[1].ID != destination.ID || view.Breadcrumbs[2].Name != "moved" {
		t.Fatal(view, err)
	}
	root, err := s.ListFolder(RootID, "")
	if err != nil || len(root.Folders) != 1 || root.Folders[0].ID != destination.ID {
		t.Fatal(root, err)
	}
}

func TestConcurrentFolderMutationsUseOneRevision(t *testing.T) {
	s := openTest(t, t.TempDir())
	tag := workspaceTag(t, s)
	outcomes := make(chan error, 2)
	for range 2 {
		go func() { _, err := s.CreateFolder(RootID, "same", tag); outcomes <- err }()
	}
	wins, conflicts := 0, 0
	for range 2 {
		err := <-outcomes
		if err == nil {
			wins++
		} else if errors.Is(err, ErrConflict) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	view, err := s.ListFolder(RootID, "")
	if err != nil || wins != 1 || conflicts != 1 || len(view.Folders) != 1 {
		t.Fatal(wins, conflicts, view, err)
	}
}

func TestLegacyUploadsRespectFolderNamespaceAtCommit(t *testing.T) {
	dir := t.TempDir()
	s := openTest(t, dir)
	entered := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
		<-done
	})
	go func() {
		_, err := s.Add([]Upload{{Name: "claimed", Reader: &gatedReader{entered: entered, release: release, content: strings.NewReader("mesh")}}}, 100)
		done <- err
	}()
	<-entered
	folderTest(t, s, RootID, "claimed")
	close(release)
	err := <-done
	done <- err
	if !errors.Is(err, ErrNameConflict) || len(s.Files("")) != 0 {
		t.Fatal(err, s.Files(""))
	}
	assertNoPending(t, dir)
}
