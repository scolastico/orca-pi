// browserhost owns an isolated, ephemeral API workspace for focused browser checks.
package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"

	"orca-pi/internal/apppath"
	"orca-pi/internal/artifacts"
	"orca-pi/internal/httpapi"
	"orca-pi/internal/overlay"
	"orca-pi/internal/printerlink"
	"orca-pi/internal/store"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	root, err := filepath.Abs(".runtime")
	if err != nil {
		return err
	}
	if err = os.MkdirAll(root, 0700); err != nil {
		return err
	}
	directory, err := os.MkdirTemp(root, "browser-")
	if err != nil {
		return err
	}
	defer func() {
		// Computed test paths may be deleted only beneath our owned scratch root.
		absolute, err := filepath.Abs(directory)
		if err == nil && absolute != "" && filepath.IsAbs(absolute) && absolute != root && strings.HasPrefix(absolute, root+string(os.PathSeparator)) {
			os.RemoveAll(absolute)
		}
	}()
	assets, err := artifacts.Open("artifacts", "upstream.lock.json")
	if err != nil {
		return err
	}
	defer assets.Close()
	workspace, err := store.Open(directory)
	if err != nil {
		return err
	}
	defer workspace.Close()
	// Browser fixtures must never discover or contact actual network printers.
	if err = os.WriteFile(filepath.Join(directory, "printer-link.json"), []byte(`{"discovery":false,"search":false}`), 0600); err != nil {
		return err
	}
	bridge, err := printerlink.Start("node", "printer-link/run.mjs", directory)
	if err != nil {
		return err
	}
	defer bridge.Close()
	configured, err := apppath.Parse(os.Getenv("ORCA_PATH_PREFIX"))
	if err != nil {
		return err
	}
	handler := apppath.Mount(configured, httpapi.New(workspace, overlay.New(assets, configured), 512<<20, bridge))
	prefix := os.Getenv("ORCA_BASE_PATH")
	if prefix != "" {
		upstream := handler
		forwarded := upstream
		if os.Getenv("ORCA_PROXY_PRESERVE") != "1" {
			forwarded = http.StripPrefix(prefix, upstream)
		}
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" && os.Getenv("ORCA_TEST_ROOT_SHELL") == "1" {
				upstream.ServeHTTP(w, r)
				return
			}
			if r.URL.Path != prefix && !strings.HasPrefix(r.URL.Path, prefix+"/") {
				http.Error(w, "embedding application: slicer escaped its mount", 418)
				return
			}
			forwarded.ServeHTTP(w, r)
		})
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	fmt.Println(server.URL + prefix)
	_, err = io.Copy(io.Discard, os.Stdin)
	return err
}
