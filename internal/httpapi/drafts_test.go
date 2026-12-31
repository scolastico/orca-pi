package httpapi

import (
	"strings"
	"testing"
)

func TestDraftRouteStoresReplacesAndDeletesWithoutListingIt(t *testing.T) {
	h, _ := setup(t, 16)
	const url = "/api/v1/drafts/d_0123456789abcdef0123456789abcdef"
	binary := map[string]string{"Content-Type": "application/octet-stream"}
	if result := request(h, "GET", url, nil, nil); result.Code != 404 {
		t.Fatalf("missing draft: %d", result.Code)
	}
	if result := request(h, "PUT", url, strings.NewReader("one"), binary); result.Code != 204 {
		t.Fatalf("put: %d %s", result.Code, result.Body)
	}
	if result := request(h, "PUT", url, strings.NewReader("two"), binary); result.Code != 204 {
		t.Fatalf("replace: %d %s", result.Code, result.Body)
	}
	result := request(h, "GET", url, nil, nil)
	if result.Code != 200 || result.Body.String() != "two" || result.Header().Get("Cache-Control") != "no-store" || result.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("get: %d %q %v", result.Code, result.Body, result.Header())
	}
	// The file browser and the native pickers read these listings.
	for _, listing := range []string{"/api/v1/files", "/api/v1/folders/root"} {
		if result := request(h, "GET", listing, nil, nil); result.Code != 200 || strings.Contains(result.Body.String(), "d_0123456789abcdef0123456789abcdef") {
			t.Fatalf("%s shows the draft: %d %s", listing, result.Code, result.Body)
		}
	}
	if result := request(h, "PUT", url, strings.NewReader(strings.Repeat("x", 17)), binary); result.Code != 413 {
		t.Fatalf("oversized: %d", result.Code)
	}
	if result := request(h, "PUT", url, strings.NewReader("x"), map[string]string{"Content-Type": "text/plain"}); result.Code != 400 {
		t.Fatalf("wrong type: %d", result.Code)
	}
	if result := request(h, "GET", url, nil, nil); result.Body.String() != "two" {
		t.Fatalf("a refused put replaced the draft: %q", result.Body)
	}
	for _, bad := range []string{"/api/v1/drafts/", "/api/v1/drafts/nope", "/api/v1/drafts/d_0123456789abcdef0123456789abcdef/content", "/api/v1/drafts/..%2Fmanifest.json"} {
		if result := request(h, "GET", bad, nil, nil); result.Code != 400 {
			t.Fatalf("%s: %d", bad, result.Code)
		}
	}
	if result := request(h, "POST", url, nil, nil); result.Code != 405 {
		t.Fatalf("post: %d", result.Code)
	}
	if result := request(h, "DELETE", url, nil, nil); result.Code != 204 {
		t.Fatalf("delete: %d", result.Code)
	}
	if result := request(h, "DELETE", url, nil, nil); result.Code != 204 {
		t.Fatalf("delete again: %d", result.Code)
	}
	if result := request(h, "GET", url, nil, nil); result.Code != 404 {
		t.Fatalf("deleted draft: %d", result.Code)
	}
}
