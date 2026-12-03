package store

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
)

var folderIDPattern = regexp.MustCompile(`^d_[a-f0-9]{32}$`)

func rootFolder() Folder { return Folder{ID: RootID} }
func (s *Store) folder(id string) (Folder, bool) {
	if id == RootID {
		return rootFolder(), true
	}
	folder, ok := s.state.Folders[id]
	return folder, ok
}
func (s *Store) workspaceETag() string {
	return fmt.Sprintf(`"workspace-%d"`, s.state.WorkspaceSequence)
}
func (s *Store) checkWorkspace(etag string) error {
	if s.closed {
		return os.ErrClosed
	}
	if etag != s.workspaceETag() {
		return ErrConflict
	}
	return nil
}
func missingWrite(etag string) error {
	if etag != "" {
		return ErrConflict
	}
	return ErrNotFound
}
func (s *Store) ListFolder(id, accept string) (FolderListing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return FolderListing{}, os.ErrClosed
	}
	folder, ok := s.folder(id)
	if !ok {
		return FolderListing{}, ErrNotFound
	}
	view := FolderListing{Revision: fmt.Sprintf("workspace-%d", s.state.WorkspaceSequence), Folder: folder, Folders: []Folder{}, Files: []File{}, Breadcrumbs: []Folder{}}
	for current := folder; ; {
		view.Breadcrumbs = append(view.Breadcrumbs, current)
		if current.ID == RootID {
			break
		}
		current, _ = s.folder(current.ParentID)
	}
	for i, j := 0, len(view.Breadcrumbs)-1; i < j; i, j = i+1, j-1 {
		view.Breadcrumbs[i], view.Breadcrumbs[j] = view.Breadcrumbs[j], view.Breadcrumbs[i]
	}
	for _, child := range s.state.Folders {
		if child.ParentID == id {
			view.Folders = append(view.Folders, child)
		}
	}
	for _, file := range s.state.Files {
		if file.ParentID == id && accepts(file.Name, accept) {
			view.Files = append(view.Files, file)
		}
	}
	sort.Slice(view.Folders, func(i, j int) bool { return view.Folders[i].ID < view.Folders[j].ID })
	sort.Slice(view.Files, func(i, j int) bool { return view.Files[i].ID < view.Files[j].ID })
	return view, nil
}

// Names are case-sensitive metadata. Neither these names nor parent relationships
// are used to construct host paths or change native runtime names.
func (s *Store) destination(parent, name, except string) error {
	if !displayName(name) {
		return ErrInvalidPath
	}
	if _, ok := s.folder(parent); !ok {
		return ErrNotFound
	}
	for id, folder := range s.state.Folders {
		if id != except && folder.ParentID == parent && folder.Name == name {
			return ErrNameConflict
		}
	}
	for id, file := range s.state.Files {
		if id != except && file.ParentID == parent && file.Name == name {
			return ErrNameConflict
		}
	}
	return nil
}
func (s *Store) validateUpload(parent string, uploads []Upload, etag string, strict bool) error {
	if strict {
		if err := s.checkWorkspace(etag); err != nil {
			return err
		}
	} else if s.closed {
		return os.ErrClosed
	}
	if _, ok := s.folder(parent); !ok {
		return ErrNotFound
	}
	names := map[string]bool{}
	for _, upload := range uploads {
		if strict {
			if err := s.destination(parent, upload.Name, ""); err != nil {
				return err
			}
			if names[upload.Name] {
				return ErrNameConflict
			}
		} else {
			// Legacy file duplicates are supported, but a folder owns its name.
			for _, folder := range s.state.Folders {
				if folder.ParentID == parent && folder.Name == upload.Name {
					return ErrNameConflict
				}
			}
		}
		names[upload.Name] = true
	}
	return nil
}
func (s *Store) CreateFolder(parent, name, etag string) (Folder, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWorkspace(etag); err != nil {
		return Folder{}, err
	}
	if err := s.destination(parent, name, ""); err != nil {
		return Folder{}, err
	}
	var id string
	for {
		generated, err := randomID()
		if err != nil {
			return Folder{}, err
		}
		id = "d_" + generated
		if _, ok := s.state.Folders[id]; !ok {
			break
		}
	}
	folder := Folder{ID: id, ParentID: parent, Name: name}
	next := s.state
	next.WorkspaceSequence++
	next.Folders = clone(s.state.Folders)
	next.Folders[id] = folder
	if err := s.commit(next); err != nil {
		return Folder{}, err
	}
	return folder, nil
}
func (s *Store) MoveFolder(id, parent, name, etag string) (Folder, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWorkspace(etag); err != nil {
		return Folder{}, err
	}
	if id == RootID {
		return Folder{}, ErrInvalidPath
	}
	folder, ok := s.state.Folders[id]
	if !ok {
		return Folder{}, ErrNotFound
	}
	if err := s.destination(parent, name, id); err != nil {
		return Folder{}, err
	}
	for current := parent; current != RootID; {
		if current == id {
			return Folder{}, ErrInvalidPath
		}
		current = s.state.Folders[current].ParentID
	}
	folder.ParentID = parent
	folder.Name = name
	next := s.state
	next.WorkspaceSequence++
	next.Folders = clone(s.state.Folders)
	next.Folders[id] = folder
	if err := s.commit(next); err != nil {
		return Folder{}, err
	}
	return folder, nil
}
func (s *Store) MoveFile(id, parent, name, etag string) (File, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWorkspace(etag); err != nil {
		return File{}, err
	}
	file, ok := s.state.Files[id]
	if !ok {
		return File{}, ErrNotFound
	}
	if err := s.destination(parent, name, id); err != nil {
		return File{}, err
	}
	file.ParentID = parent
	file.Name = name
	next := s.state
	next.WorkspaceSequence++
	next.Files = clone(s.state.Files)
	next.Files[id] = file
	if err := s.commit(next); err != nil {
		return File{}, err
	}
	return file, nil
}
func (s *Store) DeleteFolder(id, etag string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWorkspace(etag); err != nil {
		return err
	}
	if id == RootID {
		return ErrInvalidPath
	}
	if _, ok := s.state.Folders[id]; !ok {
		return ErrNotFound
	}
	for _, folder := range s.state.Folders {
		if folder.ParentID == id {
			return ErrNotEmpty
		}
	}
	for _, file := range s.state.Files {
		if file.ParentID == id {
			return ErrNotEmpty
		}
	}
	next := s.state
	next.WorkspaceSequence++
	next.Folders = clone(s.state.Folders)
	delete(next.Folders, id)
	return s.commit(next)
}
func (s *Store) DeleteFile(id, etag string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkWorkspace(etag); err != nil {
		return err
	}
	if _, ok := s.state.Files[id]; !ok {
		return ErrNotFound
	}
	next := s.state
	next.WorkspaceSequence++
	next.Files = clone(s.state.Files)
	delete(next.Files, id)
	// Config and canonical records share one commit. Only advance the config
	// revision when removing bindings; unrelated tabs can keep saving otherwise.
	next.Config = clone(s.state.Config)
	for p, bound := range next.Config.FileBindings {
		if bound == id {
			delete(next.Config.FileBindings, p)
		}
	}
	if len(next.Config.FileBindings) != len(s.state.Config.FileBindings) {
		next.Sequence++
		next.Config.Revision = fmt.Sprintf("config-%d", next.Sequence)
	}
	return s.commit(next)
}
func validateFolders(st state) error {
	invalid := errors.New("invalid folder metadata")
	if st.Folders == nil {
		return invalid
	}
	parentExists := func(id string) bool {
		if id == RootID {
			return true
		}
		_, ok := st.Folders[id]
		return ok
	}
	names := map[[2]string]bool{}
	for id, folder := range st.Folders {
		if !folderIDPattern.MatchString(id) || folder.ID != id || !displayName(folder.Name) || !parentExists(folder.ParentID) {
			return invalid
		}
		key := [2]string{folder.ParentID, folder.Name}
		if names[key] {
			return invalid
		}
		names[key] = true
		seen := map[string]bool{id: true}
		for current := folder.ParentID; current != RootID; {
			if seen[current] {
				return invalid
			}
			seen[current] = true
			ancestor, ok := st.Folders[current]
			if !ok {
				return invalid
			}
			current = ancestor.ParentID
		}
	}
	for _, file := range st.Files {
		if !parentExists(file.ParentID) || names[[2]string{file.ParentID, file.Name}] {
			return invalid
		}
	}
	return nil
}
