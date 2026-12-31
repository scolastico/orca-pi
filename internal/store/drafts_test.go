package store

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const draftID = "d_0123456789abcdef0123456789abcdef"

func readDraft(t *testing.T, s *Store, id string) string {
	t.Helper()
	f, _, err := s.Draft(id)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	body, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func TestDraftsAreStoredReplacedAndDeletedOutsideTheWorkspace(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "data")
	s, err := Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	before := s.Config().ETag()
	if _, _, err = s.Draft(draftID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing draft: %v", err)
	}
	if err = s.PutDraft(draftID, strings.NewReader("first"), 64); err != nil {
		t.Fatal(err)
	}
	if err = s.PutDraft(draftID, strings.NewReader("second"), 64); err != nil {
		t.Fatal(err)
	}
	if got := readDraft(t, s, draftID); got != "second" {
		t.Fatalf("draft content: %q", got)
	}
	// A draft is not a workspace file: nothing lists it and no revision moves.
	if len(s.Files("")) != 0 || s.Config().ETag() != before {
		t.Fatal("a draft changed the visible workspace")
	}
	if err = s.PutDraft(draftID, bytes.NewReader(make([]byte, 65)), 64); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversized draft: %v", err)
	}
	if got := readDraft(t, s, draftID); got != "second" {
		t.Fatalf("a refused draft replaced the stored one: %q", got)
	}
	s.Close()
	// Drafts survive a restart of the host.
	if s, err = Open(directory); err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if got := readDraft(t, s, draftID); got != "second" {
		t.Fatalf("draft after reopen: %q", got)
	}
	if err = s.DeleteDraft(draftID); err != nil {
		t.Fatal(err)
	}
	if _, _, err = s.Draft(draftID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted draft: %v", err)
	}
	if err = s.DeleteDraft(draftID); err != nil {
		t.Fatalf("deleting a missing draft must succeed: %v", err)
	}
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "pending-") {
			t.Fatalf("left over %s", entry.Name())
		}
	}
}

func TestDraftIDsCannotNameOtherPaths(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, id := range []string{"", "..", "../manifest.json", "d_0123", "f_0123456789abcdef0123456789abcdef", "d_0123456789ABCDEF0123456789abcdef", draftID + "/x", "d_0123456789abcdef0123456789abcde/"} {
		if err = s.PutDraft(id, strings.NewReader("x"), 64); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("put %q: %v", id, err)
		}
		if _, _, err = s.Draft(id); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("get %q: %v", id, err)
		}
		if err = s.DeleteDraft(id); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("delete %q: %v", id, err)
		}
	}
}

func TestOldDraftsAreRemovedWhenTheStoreOpens(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "data")
	s, err := Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	old, fresh := "d_00000000000000000000000000000001", "d_00000000000000000000000000000002"
	for _, id := range []string{old, fresh} {
		if err = s.PutDraft(id, strings.NewReader(id), 64); err != nil {
			t.Fatal(err)
		}
	}
	s.Close()
	// Age is the file's stored time, set here: no waiting and no clock in the test.
	aged := time.Now().Add(-DraftLifetime - time.Hour)
	if err = os.Chtimes(filepath.Join(directory, "drafts", old), aged, aged); err != nil {
		t.Fatal(err)
	}
	// A file that is not a draft is never touched by the cleanup.
	if err = os.WriteFile(filepath.Join(directory, "drafts", "notes.txt"), []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(filepath.Join(directory, "drafts", "notes.txt"), aged, aged); err != nil {
		t.Fatal(err)
	}
	if s, err = Open(directory); err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, _, err = s.Draft(old); !errors.Is(err, ErrNotFound) {
		t.Fatalf("old draft: %v", err)
	}
	if got := readDraft(t, s, fresh); got != fresh {
		t.Fatalf("fresh draft: %q", got)
	}
	if _, err = os.Stat(filepath.Join(directory, "drafts", "notes.txt")); err != nil {
		t.Fatalf("foreign file: %v", err)
	}
}
