package overlay

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"orca-pi/internal/artifacts"
)

func TestHostShellAndPristinePassThrough(t *testing.T) {
	var requested string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requested = r.URL.Path; w.Write([]byte("pristine")) })
	h := New(next)
	for _, p := range []string{"/", artifacts.Entry, artifacts.Entry + "index.html"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", p, nil))
		if r.Code != 200 || !strings.Contains(r.Body.String(), "server-overlay.js") || strings.Contains(r.Body.String(), "home-folder-sync.js") {
			t.Fatalf("host shell: %d %s", r.Code, r.Body.String())
		}
		if r.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("shell must be revalidated outside runtime caches")
		}
	}
	for _, p := range []string{artifacts.Entry + "orcaslicer.wasm", "/orca/resources/web/guide/index.html"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", p, nil))
		if requested != p || r.Body.String() != "pristine" {
			t.Fatal("runtime bytes must pass through")
		}
	}
	r := httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("GET", "/orca/2.3.2-oto34/files.js", nil))
	if requested != artifacts.Entry+"files.js" {
		t.Fatalf("worker label alias: %s", requested)
	}
	for _, p := range []string{"/host/server-overlay.js", "/host/server-core.js", "/host/server-files.js", "/host/server-overlay.css"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", p, nil))
		if r.Code != 200 || r.Body.Len() == 0 || r.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("overlay %s: %d", p, r.Code)
		}
	}
}

func TestWebviewWorkerWrapsPristineWorker(t *testing.T) {
	var requested string
	h := New(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested = r.URL.Path
		w.Write([]byte("pristine-worker"))
	}))
	r := httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("GET", "/orca/wxwebview-sw.js", nil))
	if r.Code != 200 || !strings.Contains(r.Body.String(), "importScripts('./pristine-wxwebview-sw.js')") || r.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("host worker: %d %s", r.Code, r.Body.String())
	}
	r = httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("GET", "/orca/pristine-wxwebview-sw.js", nil))
	if requested != "/orca/wxwebview-sw.js" || r.Body.String() != "pristine-worker" {
		t.Fatalf("original worker must pass through: %s %s", requested, r.Body.String())
	}
}

func TestRootRuntimeMetadataAlias(t *testing.T) {
	var requested string
	h := New(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requested = r.URL.Path }))
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/files.js", nil))
	if requested != artifacts.Entry+"files.js" {
		t.Fatalf("root install metadata alias: %s", requested)
	}
}
