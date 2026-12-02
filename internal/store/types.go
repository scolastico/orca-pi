// Package store owns the single durable server workspace. Virtual home paths are
// metadata only: configuration paths are never used as host filesystem paths.
package store

import (
	"encoding/json"
	"errors"
	"io"
)

var (
	ErrInvalidPath = errors.New("invalid path or metadata")
	ErrNotFound    = errors.New("not found")
	ErrConflict    = errors.New("revision conflict")
	ErrTooLarge    = errors.New("request too large")
)

type ConfigFile struct {
	Path    string `json:"path"`
	Data    []byte `json:"dataBase64"`
	Mode    uint32 `json:"mode"`
	MtimeMs int64  `json:"mtimeMs"`
}
type Snapshot struct {
	Revision     string       `json:"revision"`
	Files        []ConfigFile `json:"files"`
	Storage      StringMap    `json:"storage"`
	FileBindings StringMap    `json:"fileBindings"`
}

func (s Snapshot) ETag() string { return `"` + s.Revision + `"` }

type File struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	RuntimeName string `json:"runtimeName"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
	ModifiedAt  string `json:"modifiedAt"`
}

func (f File) ETag() string { return `"sha256-` + f.SHA256 + `"` }

type Upload struct {
	Name   string
	Reader io.Reader
}

// StringMap rejects JSON null values instead of silently turning them into empty
// strings. An omitted or null collection still represents an empty collection.
type StringMap map[string]string

func (m *StringMap) UnmarshalJSON(body []byte) error {
	var values map[string]*string
	if err := json.Unmarshal(body, &values); err != nil {
		return err
	}
	if values == nil {
		*m = nil
		return nil
	}
	result := make(StringMap, len(values))
	for key, value := range values {
		if value == nil {
			return ErrInvalidPath
		}
		result[key] = *value
	}
	*m = result
	return nil
}
