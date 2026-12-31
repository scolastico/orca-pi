// Package httpapi exposes the shared workspace contract outside the slicer's
// /orca/ service-worker scope. It also applies isolation headers to all routes.
package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"orca-pi/internal/printerlink"
	"orca-pi/internal/store"
)

const ConfigLimit int64 = 64 << 20

type server struct {
	store     *store.Store
	artifacts http.Handler
	maxBytes  int64
}

// New accepts a separately owned artifact handler so the host-owned entry shell
// can later be overlaid without changing program/data/resource bytes.
func New(workspace *store.Store, artifacts http.Handler, maxBytes int64, printerLink ...http.Handler) http.Handler {
	s := &server{store: workspace, artifacts: artifacts, maxBytes: maxBytes}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		// COOP/COEP only isolate a top-level page. An embedding application such as a Home Assistant
		// ingress panel shows the app in an iframe of its own, non-isolated page; this header isolates
		// the document itself there (Chromium 137+), so SharedArrayBuffer and WASM threads stay available.
		w.Header().Set("Document-Isolation-Policy", "isolate-and-require-corp")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if len(printerLink) > 0 && (r.URL.Path == printerlink.Path || strings.HasPrefix(r.URL.Path, printerlink.Path+"/")) {
				printerLink[0].ServeHTTP(w, r)
				return
			}
			s.api(w, r)
		} else {
			artifacts.ServeHTTP(w, r)
		}
	})
}
func (s *server) api(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	switch {
	case p == "/api/v1/config":
		switch r.Method {
		case "GET", "HEAD":
			snapshot := s.store.Config()
			w.Header().Set("ETag", snapshot.ETag())
			if r.Method == "HEAD" {
				w.Header().Set("Content-Type", "application/json")
				return
			}
			writeJSON(w, 200, snapshot)
		case "PUT":
			limit := min(ConfigLimit, s.maxBytes)
			r.Body = http.MaxBytesReader(w, r.Body, limit)
			var snapshot *store.Snapshot
			decoder := json.NewDecoder(r.Body)
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&snapshot); err != nil {
				writeError(w, decodeError(err))
				return
			}
			if snapshot == nil {
				writeError(w, store.ErrInvalidPath)
				return
			}
			var extra any
			if err := decoder.Decode(&extra); err != io.EOF {
				if err == nil {
					err = store.ErrInvalidPath
				}
				writeError(w, decodeError(err))
				return
			}
			revision, err := s.store.ReplaceConfig(*snapshot, r.Header.Get("If-Match"))
			if err != nil {
				writeError(w, err)
				return
			}
			w.Header().Set("ETag", `"`+revision+`"`)
			writeJSON(w, 200, map[string]string{"revision": revision})
		default:
			methodError(w, "GET, HEAD, PUT")
		}
	case p == "/api/v1/files":
		switch r.Method {
		case "GET":
			if r.URL.Query().Has("parentId") {
				s.listFolder(w, r, r.URL.Query().Get("parentId"))
			} else {
				writeJSON(w, 200, map[string]any{"files": s.store.Files(r.URL.Query().Get("accept"))})
			}
		case "POST":
			s.upload(w, r)
		default:
			methodError(w, "GET, POST")
		}
	case p == "/api/v1/folders":
		s.createFolder(w, r)
	case strings.HasPrefix(p, "/api/v1/folders/"):
		s.manageEntry(w, r, strings.TrimPrefix(p, "/api/v1/folders/"), true)
	case strings.HasPrefix(p, "/api/v1/files/") && strings.HasSuffix(p, "/content"):
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/api/v1/files/"), "/content")
		if id == "" || strings.Contains(id, "/") {
			writeError(w, store.ErrNotFound)
			return
		}
		switch r.Method {
		case "GET", "HEAD":
			content, meta, err := s.store.Content(id)
			if err != nil {
				writeError(w, err)
				return
			}
			defer content.Close()
			contentType := mime.TypeByExtension(extension(meta.Name))
			if contentType == "" {
				contentType = "application/octet-stream"
			}
			w.Header().Set("Content-Type", contentType)
			w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
			w.Header().Set("ETag", meta.ETag())
			if r.Method == "GET" {
				_, _ = io.Copy(w, content)
			}
		case "PUT":
			contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || contentType != "application/octet-stream" {
				writeError(w, store.ErrInvalidPath)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, s.maxBytes)
			meta, err := s.store.ReplaceContent(id, r.Body, r.Header.Get("If-Match"), s.maxBytes)
			if err != nil {
				writeError(w, err)
				return
			}
			w.Header().Set("ETag", meta.ETag())
			writeJSON(w, 200, meta)
		default:
			methodError(w, "GET, HEAD, PUT")
		}
	case strings.HasPrefix(p, "/api/v1/drafts/"):
		s.draft(w, r, strings.TrimPrefix(p, "/api/v1/drafts/"))
	case strings.HasPrefix(p, "/api/v1/files/"):
		s.manageEntry(w, r, strings.TrimPrefix(p, "/api/v1/files/"), false)
	default:
		writeError(w, store.ErrNotFound)
	}
}

// draft serves the automatic copy of a project that was never saved. It is
// addressed by the id its tab chose and appears in no listing.
func (s *server) draft(w http.ResponseWriter, r *http.Request, id string) {
	switch r.Method {
	case "GET", "HEAD":
		content, size, err := s.store.Draft(id)
		if err != nil {
			writeError(w, err)
			return
		}
		defer content.Close()
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
		if r.Method == "GET" {
			_, _ = io.Copy(w, content)
		}
	case "PUT":
		contentType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || contentType != "application/octet-stream" {
			writeError(w, store.ErrInvalidPath)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, s.maxBytes)
		if err := s.store.PutDraft(id, r.Body, s.maxBytes); err != nil {
			writeError(w, err)
			return
		}
		w.WriteHeader(204)
	case "DELETE":
		if err := s.store.DeleteDraft(id); err != nil {
			writeError(w, err)
			return
		}
		w.WriteHeader(204)
	default:
		methodError(w, "GET, HEAD, PUT, DELETE")
	}
}
func extension(name string) string {
	if i := strings.LastIndexByte(name, '.'); i >= 0 {
		return strings.ToLower(name[i:])
	}
	return ""
}
func (s *server) upload(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, s.maxBytes)
	reader, err := r.MultipartReader()
	if err != nil {
		writeError(w, store.ErrInvalidPath)
		return
	}
	uploads := []store.Upload{}
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			writeError(w, decodeError(err))
			return
		}
		// Part.FileName normalizes path separators; validate the original name instead.
		_, params, err := mime.ParseMediaType(part.Header.Get("Content-Disposition"))
		if err != nil || part.FormName() != "files" || params["filename"] == "" {
			writeError(w, store.ErrInvalidPath)
			return
		}
		body, err := io.ReadAll(part)
		if err != nil {
			writeError(w, decodeError(err))
			return
		}
		uploads = append(uploads, store.Upload{Name: params["filename"], Reader: bytes.NewReader(body)})
	}
	// Multipart EOF marks the final boundary, not the end of the HTTP body.
	// Consume the epilogue too, before any file becomes visible.
	if _, err := io.Copy(io.Discard, r.Body); err != nil {
		writeError(w, decodeError(err))
		return
	}
	var files []store.File
	if r.URL.Query().Has("parentId") {
		files, err = s.store.AddTo(r.URL.Query().Get("parentId"), uploads, s.maxBytes, r.Header.Get("If-Match"))
	} else {
		files, err = s.store.Add(uploads, s.maxBytes)
	}
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, 201, map[string]any{"files": files})
}
func decodeError(err error) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return store.ErrTooLarge
	}
	return store.ErrInvalidPath
}
func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func writeError(w http.ResponseWriter, err error) {
	status, code, message := 500, "storage_error", "The server could not persist or read workspace data."
	var tooLarge *http.MaxBytesError
	switch {
	case errors.Is(err, store.ErrInvalidPath):
		status, code, message = 400, "invalid_path", "Invalid path, metadata, or request body."
	case errors.Is(err, store.ErrNotFound):
		status, code, message = 404, "not_found", "The requested resource does not exist."
	case errors.Is(err, store.ErrConflict):
		status, code, message = 412, "conflict", "The revision changed or the file was deleted; preserve pending work and reload before retrying."
	case errors.Is(err, store.ErrNameConflict):
		status, code, message = 409, "name_conflict", "The destination already contains that name; choose another name or folder."
	case errors.Is(err, store.ErrNotEmpty):
		status, code, message = 409, "folder_not_empty", "The folder contains files or folders; move or delete its children first."
	case errors.Is(err, store.ErrTooLarge) || errors.As(err, &tooLarge):
		status, code, message = 413, "too_large", "The request exceeds the configured size limit."
	}
	writeJSON(w, status, map[string]any{"error": map[string]string{"code": code, "message": message}})
}
func methodError(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeJSON(w, 405, map[string]any{"error": map[string]string{"code": "invalid_path", "message": "Method not allowed."}})
}
