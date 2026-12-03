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
	handler := httpapi.New(workspace, overlay.New(assets), 512<<20, bridge)
	prefix := os.Getenv("ORCA_BASE_PATH")
	if prefix != "" {
		handler = http.StripPrefix(prefix, handler)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	fmt.Println(server.URL + prefix)
	_, err = io.Copy(io.Discard, os.Stdin)
	return err
}
