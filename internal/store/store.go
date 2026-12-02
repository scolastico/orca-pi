package store

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type state struct {
	Version  int             `json:"version"`
	Sequence uint64          `json:"sequence"`
	Config   Snapshot        `json:"config"`
	Files    map[string]File `json:"files"`
}
type Store struct {
	mu     sync.Mutex
	root   *os.Root
	lock   *os.File
	state  state
	closed bool
}

// Open obtains an exclusive process lock. Use a private, local filesystem with
// atomic rename and working fsync; a data directory belongs to one host process.
func Open(directory string) (*Store, error) {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(directory)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(absolute)
	if err != nil {
		return nil, err
	}
	s := &Store{root: root}
	fail := func(err error) (*Store, error) { s.Close(); return nil, err }
	s.lock, err = root.OpenFile("workspace.lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return fail(err)
	}
	if err = syscall.Flock(int(s.lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fail(fmt.Errorf("workspace already in use: %w", err))
	}
	if err = root.MkdirAll("blobs", 0700); err != nil {
		return fail(err)
	}
	// Opening it also rejects an existing directory symlink that leaves the root.
	blobs, err := root.Open("blobs")
	if err != nil {
		return fail(err)
	}
	err = blobs.Sync()
	blobs.Close()
	if err != nil {
		return fail(err)
	}
	body, err := root.ReadFile("manifest.json")
	if errors.Is(err, os.ErrNotExist) {
		s.state = state{Version: 1, Config: Snapshot{Revision: "config-0"}, Files: map[string]File{}}
		normalize(&s.state.Config)
		if err = s.commit(s.state); err != nil {
			return fail(err)
		}
	} else if err != nil {
		return fail(err)
	} else {
		if err = json.Unmarshal(body, &s.state); err != nil {
			return fail(err)
		}
		if s.state.Version != 1 || s.state.Files == nil || s.state.Config.Revision != fmt.Sprintf("config-%d", s.state.Sequence) {
			return fail(errors.New("invalid workspace manifest"))
		}
		normalize(&s.state.Config)
		if err = validateSnapshot(s.state.Config, s.state.Files); err != nil {
			return fail(err)
		}
		for id, file := range s.state.Files {
			if !idPattern.MatchString(id) || id != file.ID || !digestPattern.MatchString(file.SHA256) || !displayName(file.Name) || !validRuntimeName(file.RuntimeName) || file.Size < 0 {
				return fail(errors.New("invalid file metadata"))
			}
			f, err := root.Open("blobs/" + file.SHA256)
			if err != nil {
				return fail(err)
			}
			info, err := f.Stat()
			f.Close()
			if err != nil {
				return fail(err)
			}
			if !info.Mode().IsRegular() || info.Size() != file.Size {
				return fail(errors.New("invalid content blob"))
			}
		}
	}
	return s, nil
}
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.lock != nil {
		s.lock.Close()
	}
	if s.root != nil {
		return s.root.Close()
	}
	return nil
}
func clone[T any](v T) T {
	b, _ := json.Marshal(v)
	var result T
	_ = json.Unmarshal(b, &result)
	return result
}
func (s *Store) Config() Snapshot { s.mu.Lock(); defer s.mu.Unlock(); return clone(s.state.Config) }
func (s *Store) ReplaceConfig(snapshot Snapshot, etag string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return "", os.ErrClosed
	}
	if etag != s.state.Config.ETag() {
		return "", ErrConflict
	}
	if err := validateSnapshot(snapshot, s.state.Files); err != nil {
		return "", err
	}
	next := s.state
	next.Sequence++
	snapshot = clone(snapshot)
	normalize(&snapshot)
	snapshot.Revision = fmt.Sprintf("config-%d", next.Sequence)
	next.Config = snapshot
	if err := s.commit(next); err != nil {
		return "", err
	}
	return snapshot.Revision, nil
}
func (s *Store) Files(accept string) []File {
	s.mu.Lock()
	defer s.mu.Unlock()
	result := []File{}
	for _, file := range s.state.Files {
		if accepts(file.Name, accept) {
			result = append(result, file)
		}
	}
	sort.Slice(result, func(i, j int) bool { return result[i].ID < result[j].ID })
	return result
}
func accepts(name, accept string) bool {
	if strings.TrimSpace(accept) == "" {
		return true
	}
	for ext := range strings.SplitSeq(strings.ToLower(accept), ",") {
		ext = strings.TrimSpace(ext)
		if strings.HasPrefix(ext, ".") && strings.HasSuffix(strings.ToLower(name), ext) {
			return true
		}
	}
	return false
}
func (s *Store) Content(id string) (*os.File, File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, File{}, os.ErrClosed
	}
	meta, ok := s.state.Files[id]
	if !ok {
		return nil, File{}, ErrNotFound
	}
	f, err := s.root.Open("blobs/" + meta.SHA256)
	return f, meta, err
}
func randomID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(id[:]), nil
}
func (s *Store) Add(uploads []Upload, maxBytes int64) ([]File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, os.ErrClosed
	}
	if len(uploads) == 0 {
		return nil, ErrInvalidPath
	}
	for _, upload := range uploads {
		if !displayName(upload.Name) || upload.Reader == nil {
			return nil, ErrInvalidPath
		}
	}
	next := s.state
	next.Files = clone(s.state.Files)
	result := make([]File, 0, len(uploads))
	remaining := maxBytes
	for _, upload := range uploads {
		digest, size, err := s.writeBlob(upload.Reader, remaining)
		if err != nil {
			return nil, err
		}
		remaining -= size
		id, err := randomID()
		if err != nil {
			return nil, err
		}
		id = "f_" + id
		meta := File{ID: id, Name: upload.Name, RuntimeName: runtimeName(id, upload.Name), Size: size, SHA256: digest, ModifiedAt: time.Now().UTC().Format(time.RFC3339Nano)}
		next.Files[id] = meta
		result = append(result, meta)
	}
	if err := s.commit(next); err != nil {
		return nil, err
	}
	return result, nil
}
func runtimeName(id, name string) string {
	// Preserve the original extension, including Unicode; sanitize the stem for
	// native dialogs. Each complete runtime name fits a 255-byte path component.
	extension := path.Ext(name)
	stem := strings.TrimSuffix(name, extension)
	var safe strings.Builder
	for _, r := range stem {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '-' || r == '_' {
			safe.WriteRune(r)
		} else {
			safe.WriteByte('_')
		}
	}
	prefix := id + "__"
	n := safe.String()
	available := 255 - len(prefix) - len(extension)
	if len(n) > available {
		n = n[:available]
	}
	return prefix + n + extension
}
func (s *Store) ReplaceContent(id string, reader io.Reader, etag string, maxBytes int64) (File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return File{}, os.ErrClosed
	}
	meta, ok := s.state.Files[id]
	if !ok {
		return File{}, ErrNotFound
	}
	if etag != meta.ETag() {
		return File{}, ErrConflict
	}
	digest, size, err := s.writeBlob(reader, maxBytes)
	if err != nil {
		return File{}, err
	}
	meta.SHA256 = digest
	meta.Size = size
	meta.ModifiedAt = time.Now().UTC().Format(time.RFC3339Nano)
	next := s.state
	next.Files = clone(s.state.Files)
	next.Files[id] = meta
	if err = s.commit(next); err != nil {
		return File{}, err
	}
	return meta, nil
}

// removePending accepts only the generated temporary namespace. os.Root confines
// cleanup to the opened data root, including if another process swaps a symlink.
func (s *Store) removePending(name string) {
	// Validate the computed absolute cleanup path before deleting. The actual
	// operation stays relative to os.Root for race-resistant confinement.
	expected := s.root.Name()
	absolute := filepath.Join(expected, name)
	if !filepath.IsAbs(absolute) || absolute == expected || !strings.HasPrefix(absolute, expected+string(os.PathSeparator)) {
		return
	}
	if !strings.HasPrefix(name, "pending-") || strings.ContainsAny(name, "/\\") || name == "" {
		return
	}
	_ = s.root.Remove(name)
}
func (s *Store) writeBlob(reader io.Reader, maxBytes int64) (string, int64, error) {
	if maxBytes < 0 {
		return "", 0, ErrTooLarge
	}
	id, err := randomID()
	if err != nil {
		return "", 0, err
	}
	temp := "pending-" + id
	f, err := s.root.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", 0, err
	}
	defer s.removePending(temp)
	defer f.Close()
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(f, hash), io.LimitReader(reader, maxBytes+1))
	if err != nil {
		return "", 0, err
	}
	if size > maxBytes {
		return "", 0, ErrTooLarge
	}
	if err = f.Sync(); err != nil {
		return "", 0, err
	}
	if err = f.Close(); err != nil {
		return "", 0, err
	}
	digest := hex.EncodeToString(hash.Sum(nil))
	if err = s.root.Rename(temp, "blobs/"+digest); err != nil {
		return "", 0, err
	}
	directory, err := s.root.Open("blobs")
	if err != nil {
		return "", 0, err
	}
	defer directory.Close()
	if err = directory.Sync(); err != nil {
		return "", 0, err
	}
	return digest, size, nil
}
func (s *Store) commit(next state) error {
	body, err := json.Marshal(next)
	if err != nil {
		return err
	}
	id, err := randomID()
	if err != nil {
		return err
	}
	temp := "pending-" + id
	f, err := s.root.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer s.removePending(temp)
	defer f.Close()
	if _, err = f.Write(body); err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	if err = s.root.Rename(temp, "manifest.json"); err != nil {
		return err
	}
	// Once renamed, readers must see the same state as disk even if fsync fails.
	s.state = next
	directory, err := s.root.Open(".")
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}
