package store

import (
	"path"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var digestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var idPattern = regexp.MustCompile(`^f_[a-f0-9]{32}$`)

func relativePath(p string) bool {
	if p == "" || !utf8.ValidString(p) || strings.Contains(p, `\`) || strings.HasPrefix(p, "/") || path.Clean(p) != p {
		return false
	}
	for _, r := range p {
		if unicode.IsControl(r) {
			return false
		}
	}
	for part := range strings.SplitSeq(p, "/") {
		if part == "." || part == ".." || part == "" {
			return false
		}
	}
	return true
}
func configPath(p string) bool {
	if !relativePath(p) {
		return false
	}
	for _, prefix := range []string{".OrcaSlicer/", ".config/", ".local/share/keyrings/"} {
		if strings.HasPrefix(p, prefix) {
			return true
		}
	}
	return false
}
func bindingPath(p string) bool {
	if !relativePath(p) {
		return false
	}
	for _, prefix := range []string{"Uploads/", "Downloads/", "Projects/", "Boolean3d/", "Links/"} {
		if strings.HasPrefix(p, prefix) {
			return true
		}
	}
	return false
}
func displayName(name string) bool {
	return len(name) <= 240 && len(path.Ext(name)) <= 219 && relativePath(name) && !strings.Contains(name, "/")
}

func validateSnapshot(snapshot Snapshot, files map[string]File) error {
	paths := make(map[string]bool, len(snapshot.Files))
	for _, file := range snapshot.Files {
		if !configPath(file.Path) || file.Mode > 0777 || file.MtimeMs < 0 || file.MtimeMs > 8640000000000000 || paths[file.Path] {
			return ErrInvalidPath
		}
		paths[file.Path] = true
	}
	if ancestorCollision(paths) {
		return ErrInvalidPath
	}
	bindings := make(map[string]bool, len(snapshot.FileBindings))
	for p, id := range snapshot.FileBindings {
		bindings[p] = true
		if !bindingPath(p) {
			return ErrInvalidPath
		}
		if _, ok := files[id]; !ok {
			// A tab can hold an unacknowledged binding to a file deleted by another
			// client even when its config revision is current. Do not resurrect it.
			return ErrConflict
		}
	}
	if ancestorCollision(bindings) {
		return ErrInvalidPath
	}
	return nil
}
func normalize(snapshot *Snapshot) {
	for i := range snapshot.Files {
		if snapshot.Files[i].Data == nil {
			snapshot.Files[i].Data = []byte{}
		}
	}
	if snapshot.Files == nil {
		snapshot.Files = []ConfigFile{}
	}
	if snapshot.Storage == nil {
		snapshot.Storage = map[string]string{}
	}
	if snapshot.FileBindings == nil {
		snapshot.FileBindings = map[string]string{}
	}
}

func validRuntimeName(name string) bool {
	return len(name) <= 255 && relativePath(name) && !strings.Contains(name, "/")
}

func ancestorCollision(paths map[string]bool) bool {
	for p := range paths {
		for parent := path.Dir(p); parent != "."; parent = path.Dir(parent) {
			if paths[parent] {
				return true
			}
		}
	}
	return false
}
