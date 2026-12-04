// Package overlay serves the host-owned shell around pristine runtime objects.
package overlay

import (
	"bytes"
	"embed"
	"encoding/json"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"orca-pi/internal/artifacts"
)

//go:embed web/*
var web embed.FS

// New embeds a validated external prefix, or null for automatic URL detection.
func New(pristine http.Handler, pathPrefix ...string) http.Handler {
	prefix := ""
	if len(pathPrefix) > 0 {
		prefix = pathPrefix[0]
	}
	configured := []byte("null")
	if prefix != "" {
		configured, _ = json.Marshal(prefix)
	}
	configure := func(body []byte) []byte {
		return bytes.ReplaceAll(body, []byte("/*ORCA_PATH_PREFIX*/null"), append([]byte("/*ORCA_PATH_PREFIX*/"), configured...))
	}
	assets, _ := fs.Sub(web, "web")
	files := http.FileServer(http.FS(assets))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		redirect := p == "/orca/" || p == strings.TrimSuffix(artifacts.Entry, "/") || p == "/orca/2.3.2-oto34" || (p == "" && prefix != "")
		worker := p == "/orca/wxwebview-sw.js" || p == "/host/server-worker.js"
		if (redirect || worker) && r.Method != "GET" && r.Method != "HEAD" {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if redirect {
			target := prefix + artifacts.Entry
			if prefix == "" {
				target = artifacts.Version + "/"
			}
			if p == "" {
				target = prefix + "/"
			}
			if r.URL.RawQuery != "" {
				target += "?" + r.URL.RawQuery
			}
			// Keep relative redirects relative: http.Redirect would expand them using
			// the stripped upstream URL and lose an automatically detected proxy mount.
			w.Header().Set("Location", target)
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusTemporaryRedirect)
			return
		}
		if worker {
			body, _ := web.ReadFile("web/server-worker.js")
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			http.ServeContent(w, r, "server-worker.js", time.Time{}, bytes.NewReader(configure(body)))
			return
		}
		if p == "/orca/pristine-wxwebview-sw.js" {
			r = r.Clone(r.Context())
			r.URL.Path = "/orca/wxwebview-sw.js"
			pristine.ServeHTTP(w, r)
			return
		}
		if p == "/files.js" {
			r = r.Clone(r.Context())
			r.URL.Path = artifacts.Entry + "files.js"
			p = r.URL.Path
		}
		if strings.HasPrefix(p, "/orca/2.3.2-oto34/") {
			r = r.Clone(r.Context())
			r.URL.Path = artifacts.Entry + strings.TrimPrefix(p, "/orca/2.3.2-oto34/")
			p = r.URL.Path
		}
		if p == artifacts.Entry+"server-thread.js" {
			if r.Method != "GET" && r.Method != "HEAD" {
				w.Header().Set("Allow", "GET, HEAD")
				http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
				return
			}
			// Runtime threads start here, beside the pristine program they import.
			body, _ := web.ReadFile("web/server-thread.js")
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			http.ServeContent(w, r, "server-thread.js", time.Time{}, bytes.NewReader(body))
			return
		}
		if p == "/" || p == "" || p == artifacts.Entry || p == artifacts.Entry+"index.html" || p == "/host/" || p == "/host/index.html" {
			if r.Method != "GET" && r.Method != "HEAD" {
				w.Header().Set("Allow", "GET, HEAD")
				http.Error(w, "Method not allowed", 405)
				return
			}
			body, _ := web.ReadFile("web/index.html")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != "HEAD" {
				w.Write(configure(body))
			}
			return
		}
		if strings.HasPrefix(p, "/host/") {
			w.Header().Set("Cache-Control", "no-store")
			http.StripPrefix("/host/", files).ServeHTTP(w, r)
			return
		}
		pristine.ServeHTTP(w, r)
	})
}
