// orca-host serves a verified OrcaSlicer distribution and one durable workspace.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"orca-pi/internal/artifacts"
	"orca-pi/internal/httpapi"
	"orca-pi/internal/overlay"
	"orca-pi/internal/store"
)

func main() {
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}
func run() error {
	listen := flag.String("listen", "127.0.0.1:8080", "HTTP listen address (use an HTTPS reverse proxy for remote access)")
	data := flag.String("data", "data", "private persistent workspace directory")
	assets := flag.String("artifacts", "artifacts", "decoded upstream artifact directory")
	lock := flag.String("lock", "upstream.lock.json", "verified upstream SHA-256 lock")
	maxBytes := flag.Int64("max-body-bytes", 512<<20, "maximum upload/replacement request bytes (config also capped at 64 MiB)")
	check := flag.Bool("check", false, "verify artifacts and open durable workspace, then exit without listening")
	flag.Parse()
	if *maxBytes <= 0 || *maxBytes >= 1<<63-1 {
		return errors.New("max-body-bytes must be positive and below MaxInt64")
	}
	hosted, err := artifacts.Open(*assets, *lock)
	if err != nil {
		return fmt.Errorf("verify artifacts (run python3 scripts/acquire.py first): %w", err)
	}
	defer hosted.Close()
	workspace, err := store.Open(*data)
	if err != nil {
		return fmt.Errorf("open workspace: %w", err)
	}
	defer workspace.Close()
	if *check {
		log.Print("artifact verification and workspace check passed")
		return nil
	}
	server := &http.Server{Addr: *listen, Handler: httpapi.New(workspace, overlay.New(hosted), *maxBytes), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	stopped := make(chan error, 1)
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		stopped <- server.Shutdown(shutdown)
	}()
	log.Printf("serving %s at http://%s%s", artifacts.Version, *listen, artifacts.Entry)
	err = server.ListenAndServe()
	stop()
	shutdownErr := <-stopped
	if !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return shutdownErr
}
