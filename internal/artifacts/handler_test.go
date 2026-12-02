package artifacts

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixture(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	objects := []map[string]any{}
	for name, body := range map[string]string{
		"orca/2.3.2-oto34s4/index.html":       "<!doctype html>pristine",
		"orca/2.3.2-oto34s4/orcaslicer.wasm":  "\x00asm\x01\x00\x00\x00",
		"orca/2.3.2-oto34s4/orcaslicer.js":    "pristine();",
		"orca/2.3.2-oto34s4/orcaslicer.data":  "\x00\xff\x01",
		"orca/2.3.2-oto34s4/files/a.drc":      "\x00leading bytes retained",
		"orca/resources/web/guide/index.html": "guide",
		"orca/resources/image.svg":            "<svg/>",
		"orca/wxwebview-sw.js":                "serviceWorker();",
	} {
		target := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(body))
		objects = append(objects, map[string]any{"path": name, "size": len(body), "sha256": hex.EncodeToString(sum[:])})
	}
	lock := filepath.Join(t.TempDir(), "lock.json")
	body, _ := json.Marshal(map[string]any{"version": "2.3.2-oto34s4", "origin": "https://slicers.boolean3d.com", "objects": objects})
	if err := os.WriteFile(lock, body, 0600); err != nil {
		t.Fatal(err)
	}
	return dir, lock
}
func TestServePristineLayout(t *testing.T) {
	dir, lock := fixture(t)
	h, err := Open(dir, lock)
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	for _, tc := range []struct{ path, body, mime, cache string }{
		{"/orca/2.3.2-oto34s4/", "<!doctype html>pristine", "text/html", "no-cache"},
		{"/orca/2.3.2-oto34s4/orcaslicer.wasm", "\x00asm\x01\x00\x00\x00", "application/wasm", "public, max-age=31536000, immutable"},
		{"/orca/2.3.2-oto34s4/orcaslicer.data", "\x00\xff\x01", "application/octet-stream", "public, max-age=31536000, immutable"},
		{"/orca/2.3.2-oto34s4/orcaslicer.js", "pristine();", "text/javascript", "public, max-age=31536000, immutable"},
		{"/orca/2.3.2-oto34s4/files/a.drc", "\x00leading bytes retained", "application/octet-stream", "public, max-age=31536000, immutable"},
		{"/orca/resources/web/guide/index.html", "guide", "text/html", "no-cache"},
		{"/orca/resources/image.svg", "<svg/>", "image/svg+xml", "no-cache"},
		{"/orca/wxwebview-sw.js", "serviceWorker();", "text/javascript", "no-cache"},
	} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", tc.path, nil))
		if r.Code != 200 || r.Body.String() != tc.body || !strings.HasPrefix(r.Header().Get("Content-Type"), tc.mime) || r.Header().Get("Cache-Control") != tc.cache || r.Header().Get("Content-Encoding") != "" {
			t.Fatalf("%s: %d %q %v", tc.path, r.Code, r.Body.String(), r.Header())
		}
		tag := r.Header().Get("ETag")
		if tag == "" {
			t.Fatal("missing artifact ETag")
		}
		req := httptest.NewRequest("GET", tc.path, nil)
		req.Header.Set("If-None-Match", tag)
		cached := httptest.NewRecorder()
		h.ServeHTTP(cached, req)
		if cached.Code != 304 {
			t.Fatal(cached)
		}
	}
	for _, path := range []string{"/orca/2.3.2-oto34s4/missing.wasm", "/orca/resources/no-such.html", "/api/v1/config", "/orca/2.3.2-oto34s4/files/", "/../outside", "/orca//wxwebview-sw.js"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", path, nil))
		if r.Code != 404 || strings.Contains(r.Body.String(), "pristine") {
			t.Fatal(path, r)
		}
	}
}
func TestRejectsIncompleteCorruptAndEscapingArtifacts(t *testing.T) {
	for _, kind := range []string{"missing", "changed", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			dir, lock := fixture(t)
			name := filepath.Join(dir, "orca/2.3.2-oto34s4/orcaslicer.wasm")
			switch kind {
			case "changed":
				if err := os.WriteFile(name, []byte("changed!"), 0600); err != nil {
					t.Fatal(err)
				}
			case "missing", "symlink":
				// Rename the fixture rather than deleting a computed path.
				if err := os.Rename(name, name+".original"); err != nil {
					t.Fatal(err)
				}
				if kind == "symlink" {
					outside := filepath.Join(t.TempDir(), "private")
					if err := os.WriteFile(outside, []byte("\x00asm\x01\x00\x00\x00"), 0600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(outside, name); err != nil {
						t.Fatal(err)
					}
				}
			}
			if h, err := Open(dir, lock); err == nil {
				h.Close()
				t.Fatal("accepted " + kind + " artifact")
			}
		})
	}
	dir, lock := fixture(t)
	bad := `{"version":"2.3.2-oto34s4","objects":[{"path":"../escape","size":0,"sha256":"` + strings.Repeat("a", 64) + `"}]}`
	if err := os.WriteFile(lock, []byte(bad), 0600); err != nil {
		t.Fatal(err)
	}
	if h, err := Open(dir, lock); err == nil {
		h.Close()
		t.Fatal("accepted escaping lock")
	}
}

func TestArtifactErrorsNeverRetainImmutableCacheOrETag(t *testing.T) {
	for _, kind := range []string{"changed-size", "missing", "directory"} {
		t.Run(kind, func(t *testing.T) {
			dir, lock := fixture(t)
			h, err := Open(dir, lock)
			if err != nil {
				t.Fatal(err)
			}
			defer h.Close()
			target := filepath.Join(dir, "orca/2.3.2-oto34s4/orcaslicer.wasm")
			if err := os.Rename(target, target+".original"); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "changed-size":
				if err := os.WriteFile(target, []byte("short"), 0600); err != nil {
					t.Fatal(err)
				}
			case "directory":
				if err := os.Mkdir(target, 0700); err != nil {
					t.Fatal(err)
				}
			}
			response := httptest.NewRecorder()
			h.ServeHTTP(response, httptest.NewRequest("GET", Entry+"orcaslicer.wasm", nil))
			if response.Code != 500 {
				t.Fatal(response)
			}
			if cache := response.Header().Get("Cache-Control"); cache != "no-cache" && cache != "no-store" {
				t.Fatalf("cached error: %v", response.Header())
			}
			if response.Header().Get("ETag") != "" {
				t.Fatal("artifact ETag on error", response.Header())
			}
		})
	}
}
