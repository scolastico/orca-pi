package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"orca-pi/internal/store"
)

func setup(t *testing.T, limit int64) (http.Handler, *store.Store) {
	t.Helper()
	s, err := store.Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return New(s, http.NotFoundHandler(), limit), s
}
func TestPrinterLinkRouteKeepsAPIIsolationHeaders(t *testing.T) {
	_, workspace := setup(t, 4096)
	bridge := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(202)
		io.WriteString(w, r.URL.RawQuery)
	})
	h := New(workspace, http.NotFoundHandler(), 4096, bridge)
	for _, path := range []string{"/api/v1/printer-link?to=printer:80", "/api/v1/printer-link/status"} {
		result := request(h, "GET", path, nil, nil)
		if result.Code != 202 || result.Header().Get("Cross-Origin-Embedder-Policy") != "require-corp" || result.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("bridge route: %d %v", result.Code, result.Header())
		}
	}
	if result := request(h, "GET", "/api/v1/config", nil, nil); result.Code != 200 {
		t.Fatal("existing API route changed")
	}
}
func request(h http.Handler, method, url string, body io.Reader, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, url, body)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	result := httptest.NewRecorder()
	h.ServeHTTP(result, req)
	return result
}
func decode[T any](t *testing.T, result *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(result.Body.Bytes(), &v); err != nil {
		t.Fatal(err, result.Body.String())
	}
	return v
}
func upload(t *testing.T, h http.Handler, names, contents []string) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for i, name := range names {
		part, err := form.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(part, contents[i])
	}
	form.Close()
	return request(h, "POST", "/api/v1/files", &body, map[string]string{"Content-Type": form.FormDataContentType()})
}
func TestConfigHTTP(t *testing.T) {
	h, _ := setup(t, 4096)
	fresh := request(h, "GET", "/api/v1/config", nil, nil)
	if fresh.Code != 200 {
		t.Fatal(fresh)
	}
	snapshot := decode[store.Snapshot](t, fresh)
	if snapshot.Revision != "config-0" || fresh.Header().Get("ETag") != snapshot.ETag() || fresh.Body.String() == "" {
		t.Fatal(fresh)
	}
	body := `{"files":[{"path":".OrcaSlicer/OrcaSlicer.conf","dataBase64":"AP8NCg==","mode":420,"mtimeMs":1796240000000}],"storage":{"k":"v"},"fileBindings":{}}`
	saved := request(h, "PUT", "/api/v1/config", strings.NewReader(body), map[string]string{"If-Match": snapshot.ETag(), "Content-Type": "application/json"})
	if saved.Code != 200 || saved.Header().Get("ETag") == snapshot.ETag() {
		t.Fatal(saved)
	}
	for _, tag := range []string{snapshot.ETag(), "", "*", `W/"config-1"`} {
		conflict := request(h, "PUT", "/api/v1/config", strings.NewReader(body), map[string]string{"If-Match": tag})
		if conflict.Code != 412 {
			t.Fatal(conflict)
		}
		assertError(t, conflict, "conflict")
	}
	loaded := decode[store.Snapshot](t, request(h, "GET", "/api/v1/config", nil, nil))
	if !bytes.Equal(loaded.Files[0].Data, []byte{0, 255, 13, 10}) {
		t.Fatal(loaded)
	}
	for _, bad := range []string{`{"files":[{"path":"../escape"}]}`, `{"storage":{"key":5}}`, `{"storage":{"key":null}}`, `{"fileBindings":{"Uploads/a":null}}`, `{"files":[{"path":".config/a","dataBase64":"bad!"}]}`, `{} {}`, `{"unknown":true}`} {
		result := request(h, "PUT", "/api/v1/config", strings.NewReader(bad), map[string]string{"If-Match": loaded.ETag()})
		if result.Code != 400 {
			t.Fatal(bad, result)
		}
		assertError(t, result, "invalid_path")
	}
}
func TestFileHTTPBatchAndContent(t *testing.T) {
	h, _ := setup(t, 8192)
	result := upload(t, h, []string{"same.stl", "same.stl"}, []string{"\x00\xff\n", "second"})
	if result.Code != 201 {
		t.Fatal(result)
	}
	response := decode[struct {
		Files []store.File `json:"files"`
	}](t, result)
	if len(response.Files) != 2 || response.Files[0].RuntimeName == response.Files[1].RuntimeName {
		t.Fatal(response)
	}
	listing := decode[struct {
		Files []store.File `json:"files"`
	}](t, request(h, "GET", "/api/v1/files?accept=.3mf,.STL", nil, nil))
	if len(listing.Files) != 2 {
		t.Fatal(listing)
	}
	listing = decode[struct {
		Files []store.File `json:"files"`
	}](t, request(h, "GET", "/api/v1/files?accept=.3mf", nil, nil))
	if len(listing.Files) != 0 {
		t.Fatal(listing)
	}
	url := "/api/v1/files/" + response.Files[0].ID + "/content"
	original := request(h, "GET", url, nil, nil)
	if original.Code != 200 || !bytes.Equal(original.Body.Bytes(), []byte{0, 255, 10}) || original.Header().Get("Content-Length") != "3" {
		t.Fatal(original)
	}
	head := request(h, "HEAD", url, nil, nil)
	if head.Code != 200 || head.Body.Len() != 0 || head.Header().Get("Content-Length") != "3" {
		t.Fatal(head)
	}
	updated := request(h, "PUT", url, strings.NewReader("changed"), map[string]string{"If-Match": original.Header().Get("ETag"), "Content-Type": "application/octet-stream"})
	if updated.Code != 200 {
		t.Fatal(updated)
	}
	meta := decode[store.File](t, updated)
	if meta.ID != response.Files[0].ID || updated.Header().Get("ETag") != meta.ETag() {
		t.Fatal(meta, updated)
	}
	conflict := request(h, "PUT", url, strings.NewReader("bad"), map[string]string{"If-Match": original.Header().Get("ETag"), "Content-Type": "application/octet-stream"})
	if conflict.Code != 412 {
		t.Fatal(conflict)
	}
	if got := request(h, "GET", url, nil, nil).Body.String(); got != "changed" {
		t.Fatal(got)
	}
	invalid := upload(t, h, []string{"valid.stl", "../bad.stl"}, []string{"ok", "bad"})
	if invalid.Code != 400 {
		t.Fatal(invalid)
	}
	all := decode[struct {
		Files []store.File `json:"files"`
	}](t, request(h, "GET", "/api/v1/files", nil, nil))
	if len(all.Files) != 2 {
		t.Fatal(all)
	}
}
func TestErrorsHeadersAndLimits(t *testing.T) {
	h, s := setup(t, 512)
	for _, url := range []string{"/api/v1/no-such-route", "/api/v1/files/f_missing/content", "/orca/missing.wasm", "/api/v1/config/", "/api/v1/files/anything"} {
		r := request(h, "GET", url, nil, nil)
		if r.Code != 404 {
			t.Fatal(url, r)
		}
		for k, v := range map[string]string{"Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin", "Document-Isolation-Policy": "isolate-and-require-corp", "X-Content-Type-Options": "nosniff"} {
			if r.Header().Get(k) != v {
				t.Fatal(k, r.Header())
			}
		}
		if strings.HasPrefix(url, "/api/") {
			if r.Header().Get("Cache-Control") != "no-store" {
				t.Fatal(r)
			}
			assertError(t, r, "not_found")
		}
	}
	tooLarge := upload(t, h, []string{"large.stl"}, []string{strings.Repeat("x", 1024)})
	if tooLarge.Code != 413 {
		t.Fatal(tooLarge)
	}
	assertError(t, tooLarge, "too_large")
	if len(s.Files("")) != 0 {
		t.Fatal("oversized batch visible")
	}
	tooLarge = request(h, "PUT", "/api/v1/config", strings.NewReader(strings.Repeat(" ", 1024)), map[string]string{"If-Match": `"config-0"`})
	if tooLarge.Code != 413 {
		t.Fatal(tooLarge)
	}
	s.Close()
	r := request(h, "POST", "/api/v1/files", strings.NewReader("invalid multipart"), nil)
	if r.Code != 400 {
		t.Fatal(r)
	}
	// A real persistence failure must surface as storage_error, not success.
	r = request(h, "PUT", "/api/v1/config", strings.NewReader(`{}`), map[string]string{"If-Match": `"config-0"`})
	if r.Code != 500 {
		t.Fatal(r)
	}
	assertError(t, r, "storage_error")
}
func assertError(t *testing.T, r *httptest.ResponseRecorder, code string) {
	t.Helper()
	var e struct {
		Error struct{ Code, Message string }
	}
	if err := json.Unmarshal(r.Body.Bytes(), &e); err != nil || e.Error.Code != code || e.Error.Message == "" {
		t.Fatal(fmt.Sprint(err), r.Body.String())
	}
}

func TestMultipartTailCannotBypassBodyLimit(t *testing.T) {
	for _, chunked := range []bool{false, true} {
		t.Run(fmt.Sprint("chunked=", chunked), func(t *testing.T) {
			h, s := setup(t, 1024)
			var body bytes.Buffer
			form := multipart.NewWriter(&body)
			part, err := form.CreateFormFile("files", "part.stl")
			if err != nil {
				t.Fatal(err)
			}
			io.WriteString(part, "model")
			form.Close()
			body.WriteString(strings.Repeat("x", 2048))
			var input io.Reader = bytes.NewReader(body.Bytes())
			if chunked {
				input = struct{ io.Reader }{input}
			}
			req := httptest.NewRequest("POST", "/api/v1/files", input)
			req.Header.Set("Content-Type", form.FormDataContentType())
			if chunked {
				req.TransferEncoding = []string{"chunked"}
				req.ContentLength = -1
			}
			result := httptest.NewRecorder()
			h.ServeHTTP(result, req)
			if result.Code != 413 {
				t.Fatalf("oversized multipart tail accepted: %d %s", result.Code, result.Body.String())
			}
			assertError(t, result, "too_large")
			if len(s.Files("")) != 0 {
				t.Fatal("oversized batch became visible")
			}
		})
	}
}

func TestConfigRejectsNonObjectWithoutDeletingState(t *testing.T) {
	h, s := setup(t, 4096)
	_, err := s.ReplaceConfig(store.Snapshot{Storage: map[string]string{"keep": "state"}}, s.Config().ETag())
	if err != nil {
		t.Fatal(err)
	}
	before := s.Config()
	for _, body := range []string{"null", " \n null \t", "[]", `"text"`, "17", "true"} {
		result := request(h, "PUT", "/api/v1/config", strings.NewReader(body), map[string]string{"If-Match": before.ETag()})
		if result.Code != 400 {
			t.Fatalf("non-object %q returned %d", body, result.Code)
		}
		assertError(t, result, "invalid_path")
		if after := s.Config(); after.Revision != before.Revision || after.Storage["keep"] != "state" {
			t.Fatal("invalid body changed snapshot", after)
		}
	}
	// Omission inside an explicit object still deletes the old collections.
	result := request(h, "PUT", "/api/v1/config", strings.NewReader(`{}`), map[string]string{"If-Match": before.ETag()})
	if result.Code != 200 || len(s.Config().Storage) != 0 {
		t.Fatal(result, s.Config())
	}
}
