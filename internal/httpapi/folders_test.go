package httpapi

import (
	"bytes"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"

	"orca-pi/internal/store"
)

func listing(t *testing.T, h http.Handler, id string) (*http.Response, store.FolderListing) {
	t.Helper()
	r := request(h, "GET", "/api/v1/folders/"+id, nil, nil)
	if r.Code != 200 {
		t.Fatal(r.Code, r.Body.String())
	}
	view := decode[store.FolderListing](t, r)
	if r.Header().Get("ETag") != view.ETag() {
		t.Fatal("listing ETag", r.Header(), view)
	}
	return r.Result(), view
}
func createFolderHTTP(t *testing.T, h http.Handler, parent, name string) store.Folder {
	t.Helper()
	r, _ := listing(t, h, parent)
	result := request(h, "POST", "/api/v1/folders", strings.NewReader(`{"parentId":"`+parent+`","name":"`+name+`"}`), map[string]string{"If-Match": r.Header.Get("ETag")})
	if result.Code != 201 {
		t.Fatal(result.Code, result.Body.String())
	}
	return decode[store.Folder](t, result)
}
func TestFolderManagementHTTP(t *testing.T) {
	h, s := setup(t, 8192)
	root, view := listing(t, h, store.RootID)
	if len(view.Folders) != 0 || len(view.Files) != 0 || len(view.Breadcrumbs) != 1 || view.Folder.ParentID != "" {
		t.Fatal(view)
	}
	parent := createFolderHTTP(t, h, "root", "Models")
	child := createFolderHTTP(t, h, parent.ID, "Child")
	oldTag := root.Header.Get("ETag")
	current, _ := listing(t, h, parent.ID)
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	for _, item := range []struct{ name, content string }{{"chosen.stl", "\x00mesh"}, {"another.3mf", "project"}} {
		part, err := form.CreateFormFile("files", item.name)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(part, item.content)
	}
	form.Close()
	result := request(h, "POST", "/api/v1/files?parentId="+parent.ID, &body, map[string]string{"Content-Type": form.FormDataContentType(), "If-Match": current.Header.Get("ETag")})
	if result.Code != 201 {
		t.Fatal(result.Code, result.Body.String())
	}
	uploaded := decode[struct {
		Files []store.File `json:"files"`
	}](t, result).Files
	if len(uploaded) != 2 || uploaded[0].Name != "chosen.stl" || uploaded[0].ParentID != parent.ID {
		t.Fatal(uploaded)
	}
	current, view = listing(t, h, parent.ID)
	if len(view.Files) != 2 || len(view.Folders) != 1 || view.Folders[0].ID != child.ID {
		t.Fatal(view)
	}
	filtered := request(h, "GET", "/api/v1/files?parentId="+parent.ID+"&accept=.STL", nil, nil)
	filteredView := decode[store.FolderListing](t, filtered)
	if filtered.Code != 200 || len(filteredView.Files) != 1 || len(filteredView.Folders) != 1 || len(filteredView.Breadcrumbs) != 2 {
		t.Fatal(filteredView)
	}
	snapshot := s.Config()
	snapshot.FileBindings = store.StringMap{"Uploads/" + uploaded[0].RuntimeName: uploaded[0].ID}
	if _, err := s.ReplaceConfig(snapshot, snapshot.ETag()); err != nil {
		t.Fatal(err)
	}
	staleConfig := s.Config()
	result = request(h, "PATCH", "/api/v1/files/"+uploaded[0].ID, strings.NewReader(`{"parentId":"`+child.ID+`","name":"renamed.stl"}`), map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 200 {
		t.Fatal(result.Code, result.Body.String())
	}
	moved := decode[store.File](t, result)
	if moved.ID != uploaded[0].ID || moved.RuntimeName != uploaded[0].RuntimeName || moved.SHA256 != uploaded[0].SHA256 || moved.ParentID != child.ID {
		t.Fatal(moved)
	}
	current, _ = listing(t, h, "root")
	result = request(h, "PATCH", "/api/v1/folders/"+parent.ID, strings.NewReader(`{"parentId":"root","name":"Renamed"}`), map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 200 {
		t.Fatal(result.Code, result.Body.String())
	}
	current, view = listing(t, h, child.ID)
	if view.Breadcrumbs[1].Name != "Renamed" || len(view.Files) != 1 {
		t.Fatal(view)
	}
	for _, tag := range []string{oldTag, "", "*", `W/` + current.Header.Get("ETag")} {
		result = request(h, "DELETE", "/api/v1/files/"+moved.ID, nil, map[string]string{"If-Match": tag})
		if result.Code != 412 {
			t.Fatal(result.Code, result.Body.String())
		}
		assertError(t, result, "conflict")
	}
	result = request(h, "DELETE", "/api/v1/folders/"+child.ID, nil, map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 409 {
		t.Fatal(result.Code, result.Body.String())
	}
	assertError(t, result, "folder_not_empty")
	result = request(h, "DELETE", "/api/v1/files/"+moved.ID, nil, map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 204 || result.Body.Len() != 0 || len(s.Config().FileBindings) != 0 {
		t.Fatal(result, s.Config())
	}
	contentURL := "/api/v1/files/" + moved.ID + "/content"
	if result = request(h, "GET", contentURL, nil, nil); result.Code != 404 {
		t.Fatal(result)
	}
	result = request(h, "PUT", contentURL, strings.NewReader("stale"), map[string]string{"Content-Type": "application/octet-stream", "If-Match": moved.ETag()})
	if result.Code != 412 {
		t.Fatal(result.Code, result.Body.String())
	}
	assertError(t, result, "conflict")
	result = request(h, "PUT", "/api/v1/config", strings.NewReader(`{"fileBindings":{"Uploads/stale":"`+moved.ID+`"}}`), map[string]string{"If-Match": staleConfig.ETag()})
	if result.Code != 412 {
		t.Fatal(result.Code, result.Body.String())
	}
	current, _ = listing(t, h, child.ID)
	result = request(h, "DELETE", "/api/v1/folders/"+child.ID, nil, map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 204 {
		t.Fatal(result.Code, result.Body.String())
	}
}
func TestFolderMutationHTTPValidationAndUploadAtomicity(t *testing.T) {
	h, s := setup(t, 8192)
	parent := createFolderHTTP(t, h, "root", "Models")
	current, _ := listing(t, h, "root")
	for _, body := range []string{"null", "[]", `{}`, `{"parentId":"root"}`, `{"name":"x"}`, `{"parentId":null,"name":"x"}`, `{"parentId":"root","name":null}`, `{"parentId":"root","name":"x","unknown":true}`, `{"parentId":"root","name":"a/b"}`, `{"parentId":"root","name":"x"} {}`} {
		result := request(h, "POST", "/api/v1/folders", strings.NewReader(body), map[string]string{"If-Match": current.Header.Get("ETag")})
		if result.Code != 400 {
			t.Fatal(body, result.Code, result.Body.String())
		}
		assertError(t, result, "invalid_path")
	}
	result := request(h, "POST", "/api/v1/folders", strings.NewReader(`{"parentId":"root","name":"Models"}`), map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 409 {
		t.Fatal(result.Code, result.Body.String())
	}
	assertError(t, result, "name_conflict")
	result = request(h, "PATCH", "/api/v1/folders/"+parent.ID, strings.NewReader(`{"parentId":"`+parent.ID+`","name":"cycle"}`), map[string]string{"If-Match": current.Header.Get("ETag")})
	if result.Code != 400 {
		t.Fatal(result.Code, result.Body.String())
	}
	for _, names := range [][]string{{"new", "Models"}, {"same", "same"}, {"valid", "../invalid"}} {
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		for _, name := range names {
			p, e := form.CreateFormFile("files", name)
			if e != nil {
				t.Fatal(e)
			}
			io.WriteString(p, "mesh")
		}
		form.Close()
		result = request(h, "POST", "/api/v1/files?parentId=root", &body, map[string]string{"Content-Type": form.FormDataContentType(), "If-Match": current.Header.Get("ETag")})
		want := 409
		if names[1] == "../invalid" {
			want = 400
		}
		if result.Code != want || len(s.Files("")) != 0 {
			t.Fatal(names, result.Code, result.Body.String(), s.Files(""))
		}
	}
	for _, url := range []string{"/api/v1/folders/missing", "/api/v1/files?parentId=missing", "/api/v1/files?parentId="} {
		result = request(h, "GET", url, nil, nil)
		if result.Code != 404 {
			t.Fatal(url, result.Code, result.Body.String())
		}
	}
	for _, url := range []string{"/api/v1/folders/" + parent.ID, "/api/v1/files/f_missing"} {
		result = request(h, "PATCH", url, strings.NewReader(`null`), map[string]string{"If-Match": current.Header.Get("ETag")})
		if result.Code != 400 {
			t.Fatal(url, result.Code, result.Body.String())
		}
	}
}

func TestUnboundDeletePreservesAutosaveAndRejectsStaleBindings(t *testing.T) {
	h, s := setup(t, 8192)
	files, err := s.Add([]store.Upload{{Name: "old.stl", Reader: strings.NewReader("mesh")}}, 100)
	if err != nil {
		t.Fatal(err)
	}
	before := request(h, "GET", "/api/v1/config", nil, nil)
	configTag := before.Header().Get("ETag")
	current, _ := listing(t, h, "root")
	removed := request(h, "DELETE", "/api/v1/files/"+files[0].ID, nil, map[string]string{"If-Match": current.Header.Get("ETag")})
	if removed.Code != 204 {
		t.Fatal(removed.Code, removed.Body.String())
	}
	after := request(h, "GET", "/api/v1/config", nil, nil)
	if after.Header().Get("ETag") != configTag {
		t.Fatal("unbound delete broke autosave revision", configTag, after.Header().Get("ETag"))
	}
	// An unacknowledged binding must conflict even though the config did not change.
	stale := request(h, "PUT", "/api/v1/config", strings.NewReader(`{"fileBindings":{"Uploads/stale.stl":"`+files[0].ID+`"}}`), map[string]string{"If-Match": configTag})
	if stale.Code != 412 {
		t.Fatal("stale binding", stale.Code, stale.Body.String())
	}
	assertError(t, stale, "conflict")
	if s.Config().ETag() != configTag || len(s.Config().FileBindings) != 0 {
		t.Fatal("stale binding mutated config", s.Config())
	}
	saved := request(h, "PUT", "/api/v1/config", strings.NewReader(`{"storage":{"after-delete":"saved"}}`), map[string]string{"If-Match": configTag})
	if saved.Code != 200 || s.Config().Storage["after-delete"] != "saved" {
		t.Fatal("autosave after delete", saved.Code, saved.Body.String())
	}
}

func TestMissingBindingWithCurrentRevisionIsActionable(t *testing.T) {
	h, s := setup(t, 8192)
	files, err := s.Add([]store.Upload{{Name: "old.stl", Reader: strings.NewReader("mesh")}}, 100)
	if err != nil {
		t.Fatal(err)
	}
	current, _ := listing(t, h, "root")
	removed := request(h, "DELETE", "/api/v1/files/"+files[0].ID, nil, map[string]string{"If-Match": current.Header.Get("ETag")})
	if removed.Code != 204 {
		t.Fatal(removed.Code, removed.Body.String())
	}
	fresh := request(h, "GET", "/api/v1/config", nil, nil)
	stale := request(h, "PUT", "/api/v1/config", strings.NewReader(`{"fileBindings":{"Uploads/stale.stl":"`+files[0].ID+`"}}`), map[string]string{"If-Match": fresh.Header().Get("ETag")})
	if stale.Code != 412 {
		t.Fatal(stale.Code, stale.Body.String())
	}
	assertError(t, stale, "conflict")
}
