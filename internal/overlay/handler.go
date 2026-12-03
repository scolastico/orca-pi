// Package overlay serves the host-owned shell around pristine runtime objects.
package overlay

import (
	"embed"
	"io/fs"
	"net/http"
	"strings"

	"orca-pi/internal/artifacts"
)

//go:embed web/*
var web embed.FS

func New(pristine http.Handler) http.Handler {
	assets, _ := fs.Sub(web, "web")
	files := http.FileServer(http.FS(assets))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/orca/pristine-wxwebview-sw.js" {
			r = r.Clone(r.Context())
			r.URL.Path = "/orca/wxwebview-sw.js"
			pristine.ServeHTTP(w, r)
			return
		}
		if p == "/orca/wxwebview-sw.js" {
			r = r.Clone(r.Context())
			r.URL.Path = "/host/server-worker.js"
			p = r.URL.Path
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
		if p == "/" || p == "" || p == artifacts.Entry || p == artifacts.Entry+"index.html" {
			if r.Method != "GET" && r.Method != "HEAD" {
				w.Header().Set("Allow", "GET, HEAD")
				http.Error(w, "Method not allowed", 405)
				return
			}
			body, _ := web.ReadFile("web/index.html")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != "HEAD" {
				w.Write(body)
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
