package store

import (
	"errors"
	"io"
	"os"
	"regexp"
	"time"
)

// A draft is the automatic copy of a project that was never saved. It is not a
// workspace file: no listing shows it, no revision covers it, and it is
// addressed only by the random id its browser tab chose.
var draftPattern = regexp.MustCompile(`^d_[a-f0-9]{32}$`)

// DraftLifetime is how long a draft that is no longer written is kept.
const DraftLifetime = 30 * 24 * time.Hour

const draftDirectory = "drafts"

// pruneDrafts removes drafts whose last write is older than DraftLifetime.
// Only names of the draft pattern are considered, and removal stays inside
// the data root (os.Root).
func (s *Store) pruneDrafts(now time.Time) error {
	if err := s.root.MkdirAll(draftDirectory, 0700); err != nil {
		return err
	}
	directory, err := s.root.Open(draftDirectory)
	if err != nil {
		return err
	}
	entries, err := directory.ReadDir(-1)
	directory.Close()
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !draftPattern.MatchString(entry.Name()) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil || now.Sub(info.ModTime()) <= DraftLifetime {
			continue
		}
		_ = s.root.Remove(draftDirectory + "/" + entry.Name())
	}
	return nil
}

// PutDraft stores or replaces a draft. A reader sees either the previous
// complete draft or the new one.
func (s *Store) PutDraft(id string, reader io.Reader, maxBytes int64) error {
	if !draftPattern.MatchString(id) {
		return ErrInvalidPath
	}
	s.lifecycle.RLock()
	defer s.lifecycle.RUnlock()
	if s.closed {
		return os.ErrClosed
	}
	blob, err := s.stageBlob(reader, maxBytes)
	if err != nil {
		return err
	}
	if err = s.root.Rename(blob.path, draftDirectory+"/"+id); err != nil {
		s.removePending(blob.path)
		return err
	}
	return nil
}

// Draft opens a stored draft; the caller closes it.
func (s *Store) Draft(id string) (*os.File, int64, error) {
	if !draftPattern.MatchString(id) {
		return nil, 0, ErrInvalidPath
	}
	s.lifecycle.RLock()
	defer s.lifecycle.RUnlock()
	if s.closed {
		return nil, 0, os.ErrClosed
	}
	f, err := s.root.Open(draftDirectory + "/" + id)
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, ErrNotFound
	}
	if err != nil {
		return nil, 0, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		f.Close()
		return nil, 0, ErrNotFound
	}
	return f, info.Size(), nil
}

// DeleteDraft removes a draft. A draft that does not exist is not an error:
// two tabs may give up the same draft.
func (s *Store) DeleteDraft(id string) error {
	if !draftPattern.MatchString(id) {
		return ErrInvalidPath
	}
	s.lifecycle.RLock()
	defer s.lifecycle.RUnlock()
	if s.closed {
		return os.ErrClosed
	}
	if err := s.root.Remove(draftDirectory + "/" + id); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
