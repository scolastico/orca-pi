// Package apppath validates external mounts and accepts stripped or preserved proxy paths.
package apppath

import (
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

var segment = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)

// Parse returns a leading-slash path without a trailing slash. Empty and root
// retain automatic browser URL detection. Encoded and ambiguous paths fail closed.
func Parse(value string) (string, error) {
	if value == "" || value == "/" {
		return "", nil
	}
	invalid := func() (string, error) {
		return "", fmt.Errorf("invalid ORCA_PATH_PREFIX %q: use slash-separated URL-safe path segments, without URL, encoding, query, fragment or traversal", value)
	}
	if strings.HasPrefix(value, "//") {
		return invalid()
	}
	normalized := strings.TrimSuffix(strings.TrimPrefix(value, "/"), "/")
	for part := range strings.SplitSeq(normalized, "/") {
		if part == "." || part == ".." || !segment.MatchString(part) {
			return invalid()
		}
	}
	return "/" + normalized, nil
}

func hostRoute(path string) bool {
	return path == "/" || path == "/files.js" || path == "/api" || path == "/host" || path == "/orca" || strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/host/") || strings.HasPrefix(path, "/orca/")
}

// Mount accepts both proxy forwarding styles. Strip only a complete mount and
// one known host route: mounts such as /orca must also accept stripped /orca/...
// runtime requests. It leaves Host, forwarded headers, query and origin intact.
func Mount(prefix string, next http.Handler) http.Handler {
	if prefix == "" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rest, ok := strings.CutPrefix(r.URL.Path, prefix); ok && (rest == "" || hostRoute(rest)) {
			r = r.Clone(r.Context())
			r.URL.Path = rest
			r.URL.RawPath = ""
		}
		next.ServeHTTP(w, r)
	})
}
