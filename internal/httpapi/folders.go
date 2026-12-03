package httpapi

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"orca-pi/internal/store"
)

// Location is a complete new metadata location, allowing rename and move in a
// single atomic request. Root is explicit; omitted and null fields are invalid.
type location struct {
	ParentID string `json:"parentId"`
	Name     string `json:"name"`
}

func (s *server) readLocation(w http.ResponseWriter, r *http.Request) (location, error) {
	r.Body = http.MaxBytesReader(w, r.Body, min(ConfigLimit, s.maxBytes))
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	var value *location
	if err := decoder.Decode(&value); err != nil {
		return location{}, decodeError(err)
	}
	if value == nil || value.ParentID == "" || value.Name == "" {
		return location{}, store.ErrInvalidPath
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return location{}, decodeError(err)
	}
	return *value, nil
}
func (s *server) listFolder(w http.ResponseWriter, r *http.Request, id string) {
	view, err := s.store.ListFolder(id, r.URL.Query().Get("accept"))
	if err != nil {
		writeError(w, err)
		return
	}
	w.Header().Set("ETag", view.ETag())
	writeJSON(w, 200, view)
}
func (s *server) createFolder(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" {
		methodError(w, "POST")
		return
	}
	value, err := s.readLocation(w, r)
	if err != nil {
		writeError(w, err)
		return
	}
	folder, err := s.store.CreateFolder(value.ParentID, value.Name, r.Header.Get("If-Match"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, 201, folder)
}
func (s *server) manageEntry(w http.ResponseWriter, r *http.Request, id string, isFolder bool) {
	if id == "" || strings.Contains(id, "/") {
		writeError(w, store.ErrNotFound)
		return
	}
	switch r.Method {
	case "GET":
		if !isFolder {
			writeError(w, store.ErrNotFound)
			return
		}
		s.listFolder(w, r, id)
	case "PATCH":
		value, err := s.readLocation(w, r)
		if err != nil {
			writeError(w, err)
			return
		}
		var result any
		if isFolder {
			result, err = s.store.MoveFolder(id, value.ParentID, value.Name, r.Header.Get("If-Match"))
		} else {
			result, err = s.store.MoveFile(id, value.ParentID, value.Name, r.Header.Get("If-Match"))
		}
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, 200, result)
	case "DELETE":
		var err error
		if isFolder {
			err = s.store.DeleteFolder(id, r.Header.Get("If-Match"))
		} else {
			err = s.store.DeleteFile(id, r.Header.Get("If-Match"))
		}
		if err != nil {
			writeError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	default:
		allow := "PATCH, DELETE"
		if isFolder {
			allow = "GET, PATCH, DELETE"
		}
		methodError(w, allow)
	}
}
