package apppath

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestParse(t *testing.T) {
	for input, want := range map[string]string{"": "", "/": "", "apps/orca": "/apps/orca", "/apps/orca/": "/apps/orca", "orca/apps/orca": "/orca/apps/orca", "/a-b_c.d~e/": "/a-b_c.d~e"} {
		got, err := Parse(input)
		if err != nil || got != want {
			t.Errorf("Parse(%q) = %q, %v; want %q", input, got, err, want)
		}
	}
	for _, input := range []string{"https://host/apps", "//host/apps", "///", "/a//b", "/a/../b", "/a/./b", "/a?b", "/a#b", "/a%2fb", "/a\\b", "/a b", " /a", "/a\n", "/a/<script>", "/a/\"", "/a:b"} {
		if got, err := Parse(input); err == nil {
			t.Errorf("accepted %q as %q", input, got)
		}
	}
}

func TestMountStripsExactlyOnceAndKeepsStrippedRoutes(t *testing.T) {
	for _, prefix := range []string{"/apps/orca", "/orca", "/orca/apps/orca", "/api", "/host"} {
		next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(r.URL.Path + "?" + r.URL.RawQuery)) })
		handler := Mount(prefix, next)
		for _, path := range []string{"/", "/api/v1/config", "/api/v1/printer-link", "/host/server-core.js", "/orca/2.3.2-oto34s4/orcaslicer.wasm", "/orca/resources/web/homepage/index.html", "/orca/wxwebview-sw.js", "/files.js"} {
			for _, incoming := range []string{path, prefix + path} {
				out := httptest.NewRecorder()
				handler.ServeHTTP(out, httptest.NewRequest("GET", incoming+"?key=value", nil))
				if out.Body.String() != path+"?key=value" {
					t.Errorf("prefix %s incoming %s: %s", prefix, incoming, out.Body.String())
				}
			}
		}
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, httptest.NewRequest("GET", prefix+"?key=value", nil))
		if out.Code != 200 || out.Body.String() != "?key=value" {
			t.Errorf("mount root: %d %v", out.Code, out.Header())
		}
	}
}
