package overlay

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"orca-pi/internal/apppath"
	"orca-pi/internal/artifacts"
	"orca-pi/internal/httpapi"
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
	for _, p := range []string{"/host/server-overlay.js", "/host/server-core.js", "/host/server-files.js", "/host/server-draft.js", "/host/server-overlay.css"} {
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

func TestConfiguredPrefixSerializationAndRedirects(t *testing.T) {
	for _, prefix := range []string{"", "/apps/orca", "/orca/apps/orca"} {
		h := New(http.NotFoundHandler(), prefix)
		for _, path := range []string{"/", artifacts.Entry, "/host/", "/host/index.html", "/orca/wxwebview-sw.js"} {
			out := httptest.NewRecorder()
			h.ServeHTTP(out, httptest.NewRequest("GET", path, nil))
			value := "null"
			if prefix != "" {
				value = `"` + prefix + `"`
			}
			if out.Code != 200 || !strings.Contains(out.Body.String(), "/*ORCA_PATH_PREFIX*/"+value) {
				t.Errorf("prefix %q path %s not serialized: %s", prefix, path, out.Body.String())
			}
			if out.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("configured content must not be cached")
			}
		}
		for _, path := range []string{"/orca/", strings.TrimSuffix(artifacts.Entry, "/"), "/orca/2.3.2-oto34"} {
			out := httptest.NewRecorder()
			h.ServeHTTP(out, httptest.NewRequest("GET", path+"?keep=yes", nil))
			want := prefix + artifacts.Entry + "?keep=yes"
			if prefix == "" {
				want = artifacts.Version + "/?keep=yes"
			}
			if out.Code != 307 || out.Header().Get("Location") != want {
				t.Errorf("redirect: %s %d %v", path, out.Code, out.Header())
			}
		}
	}
}

func TestConfiguredResponsesKeepMethodAndIsolationContracts(t *testing.T) {
	h := New(http.NotFoundHandler(), "/apps/orca")
	for _, path := range []string{"/orca/", "/orca/wxwebview-sw.js", "/host/server-worker.js"} {
		out := httptest.NewRecorder()
		h.ServeHTTP(out, httptest.NewRequest("POST", path, nil))
		if out.Code != 405 {
			t.Errorf("POST %s = %d", path, out.Code)
		}
		out = httptest.NewRecorder()
		h.ServeHTTP(out, httptest.NewRequest("HEAD", path, nil))
		if out.Body.Len() != 0 {
			t.Errorf("HEAD %s returned body", path)
		}
	}
}

func TestPrefixCannotEscapeScriptSerialization(t *testing.T) {
	h := New(http.NotFoundHandler(), `/<script></script>&"`)
	out := httptest.NewRecorder()
	h.ServeHTTP(out, httptest.NewRequest("GET", "/", nil))
	if strings.Contains(out.Body.String(), `/*ORCA_PATH_PREFIX*/"/<script>`) || !strings.Contains(out.Body.String(), `\u003cscript\u003e`) {
		t.Fatal("prefix is not HTML-safe JSON")
	}
}

func TestMountedRedirectsRetainIsolationHeadersAndQuery(t *testing.T) {
	h := apppath.Mount("/apps/orca", httpapi.New(nil, New(http.NotFoundHandler(), "/apps/orca"), 512<<20))
	for _, path := range []string{"/apps/orca", "/apps/orca/orca/", "/apps/orca/orca/2.3.2-oto34s4"} {
		out := httptest.NewRecorder()
		h.ServeHTTP(out, httptest.NewRequest("GET", path+"?view=1", nil))
		want := "/apps/orca" + artifacts.Entry + "?view=1"
		if path == "/apps/orca" {
			want = "/apps/orca/?view=1"
		}
		if out.Code != 307 || out.Header().Get("Location") != want {
			t.Errorf("%s: %d %v", path, out.Code, out.Header())
		}
		if out.Header().Get("Cross-Origin-Opener-Policy") != "same-origin" || out.Header().Get("Cross-Origin-Embedder-Policy") != "require-corp" {
			t.Fatalf("redirect lost isolation headers: %v", out.Header())
		}
	}
}

func TestRuntimeThreadScriptWrapsPristineProgram(t *testing.T) {
	var requested []string
	h := New(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested = append(requested, r.URL.Path)
		w.Write([]byte("pristine-program"))
	}))
	for _, p := range []string{"/orca/2.3.2-oto34s4/server-thread.js", "/orca/2.3.2-oto34/server-thread.js"} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest("GET", p, nil))
		if r.Code != 200 || !strings.Contains(r.Body.String(), "importScripts('./orcaslicer.js')") || r.Header().Get("Cache-Control") != "no-store" || !strings.HasPrefix(r.Header().Get("Content-Type"), "text/javascript") {
			t.Fatalf("thread script %s: %d %v %s", p, r.Code, r.Header(), r.Body.String())
		}
	}
	r := httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("POST", "/orca/2.3.2-oto34s4/server-thread.js", nil))
	if r.Code != http.StatusMethodNotAllowed || r.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("thread script method: %d %v", r.Code, r.Header())
	}
	r = httptest.NewRecorder()
	h.ServeHTTP(r, httptest.NewRequest("GET", "/orca/2.3.2-oto34s4/orcaslicer.js", nil))
	if len(requested) != 1 || requested[0] != "/orca/2.3.2-oto34s4/orcaslicer.js" || r.Body.String() != "pristine-program" {
		t.Fatalf("original program must pass through unchanged: %v %s", requested, r.Body.String())
	}
}
