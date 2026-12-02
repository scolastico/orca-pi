// Package artifacts verifies and serves only the decoded, pristine upstream
// objects named in the acquisition lock. It never acquires assets at startup.
package artifacts

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"regexp"
	"strings"
	"unicode"
)

const Version = "2.3.2-oto34s4"
const Entry = "/orca/" + Version + "/"

type Object struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}
type Lock struct {
	Version string   `json:"version"`
	Origin  string   `json:"origin"`
	Objects []Object `json:"objects"`
}

var digestPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

type Handler struct {
	root    *os.Root
	objects map[string]Object
}

// Open hashes every object before the host accepts requests. Missing or modified
// objects fail startup rather than producing a partly working installation.
func Open(directory, lockPath string) (*Handler, error) {
	body, err := os.ReadFile(lockPath)
	if err != nil {
		return nil, err
	}
	var lock Lock
	if err = json.Unmarshal(body, &lock); err != nil {
		return nil, err
	}
	if lock.Version != Version || lock.Origin != "https://slicers.boolean3d.com" || len(lock.Objects) == 0 {
		return nil, fmt.Errorf("invalid artifact lock provenance")
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	h := &Handler{root: root, objects: make(map[string]Object, len(lock.Objects))}
	for _, obj := range lock.Objects {
		if !validPath(obj.Path) || !digestPattern.MatchString(obj.SHA256) || obj.Size < 0 {
			root.Close()
			return nil, fmt.Errorf("invalid artifact lock entry: %q", obj.Path)
		}
		if _, duplicate := h.objects["/"+obj.Path]; duplicate {
			root.Close()
			return nil, fmt.Errorf("duplicate artifact: %s", obj.Path)
		}
		f, err := root.Open(obj.Path)
		if err != nil {
			root.Close()
			return nil, fmt.Errorf("artifact %s: %w", obj.Path, err)
		}
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			f.Close()
			root.Close()
			return nil, fmt.Errorf("artifact is not a readable regular file: %s", obj.Path)
		}
		digest := sha256.New()
		size, err := io.Copy(digest, f)
		f.Close()
		if err != nil || size != obj.Size || hex.EncodeToString(digest.Sum(nil)) != obj.SHA256 {
			root.Close()
			return nil, fmt.Errorf("artifact length/SHA-256 mismatch: %s", obj.Path)
		}
		h.objects["/"+obj.Path] = obj
	}
	return h, nil
}
func validPath(p string) bool {
	if !strings.HasPrefix(p, "orca/") || strings.Contains(p, `\`) || path.Clean(p) != p || strings.HasSuffix(p, "/") {
		return false
	}
	for _, r := range p {
		if unicode.IsControl(r) {
			return false
		}
	}
	for part := range strings.SplitSeq(p, "/") {
		if part == ".." || part == "." || part == "" {
			return false
		}
	}
	return true
}
func (h *Handler) Close() error { return h.root.Close() }
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-cache")
	if r.Method != "GET" && r.Method != "HEAD" {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "Method not allowed", 405)
		return
	}
	p := r.URL.Path
	if p == "/" || p == "/orca/" || p == strings.TrimSuffix(Entry, "/") {
		http.Redirect(w, r, Entry, http.StatusTemporaryRedirect)
		return
	}
	if p == Entry {
		p += "index.html"
	}
	obj, ok := h.objects[p]
	if !ok {
		http.NotFound(w, r)
		return
	}
	f, err := h.root.Open(obj.Path)
	if err != nil {
		http.Error(w, "Artifact unavailable", 500)
		return
	}
	defer f.Close()
	contentType := mimeType(obj.Path)
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("ETag", `"sha256-`+obj.SHA256+`"`)
	if strings.HasPrefix(p, Entry) && !strings.HasPrefix(contentType, "text/html") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != obj.Size {
		http.Error(w, "Artifact unavailable", 500)
		return
	}
	http.ServeContent(w, r, path.Base(obj.Path), info.ModTime(), f)
}
func mimeType(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".wasm":
		return "application/wasm"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".data", ".bin", ".drc":
		return "application/octet-stream"
	case ".html":
		return "text/html; charset=utf-8"
	case ".json":
		return "application/json"
	}
	value := mime.TypeByExtension(path.Ext(name))
	if value == "" {
		return "application/octet-stream"
	}
	return value
}
