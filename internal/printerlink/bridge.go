// Package printerlink supervises the private upstream helper and exposes only
// its same-origin WebSocket protocol through the host's existing HTTP listener.
package printerlink

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const Path = "/api/v1/printer-link"

type Bridge struct {
	cmd   *exec.Cmd
	input io.WriteCloser
	done  chan struct{}
	err   error
	proxy *httputil.ReverseProxy
	once  sync.Once
}

func Start(node, script, data string) (*Bridge, error) {
	file, err := filepath.Abs(filepath.Join(data, "printer-link.json"))
	if err != nil {
		return nil, err
	}
	return startCommand(exec.Command(node, script, file))
}

func startCommand(cmd *exec.Cmd) (*Bridge, error) {
	credential := make([]byte, 32)
	if _, err := rand.Read(credential); err != nil {
		return nil, err
	}
	secret := hex.EncodeToString(credential)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	// Do not copy upstream stderr: pairing codes, access codes and tokens must
	// never enter host logs. Process failures are reported without their output.
	if err = cmd.Start(); err != nil {
		input.Close()
		return nil, fmt.Errorf("start Printer Link (install Node and acquire helper source): %w", err)
	}
	b := &Bridge{cmd: cmd, input: input, done: make(chan struct{})}
	go func() { b.err = cmd.Wait(); close(b.done) }()
	ready := make(chan int, 1)
	go func() {
		var result struct {
			Port int `json:"port"`
		}
		line, err := bufio.NewReader(io.LimitReader(stdout, 4096)).ReadBytes('\n')
		if err == nil && json.Unmarshal(line, &result) == nil {
			ready <- result.Port
		} else {
			ready <- 0
		}
	}()
	if err = json.NewEncoder(input).Encode(map[string]string{"secret": secret}); err != nil {
		b.Close()
		return nil, errors.New("Printer Link startup input failed")
	}
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	var port int
	select {
	case port = <-ready:
	case <-b.done:
	case <-timer.C:
	}
	if port <= 0 || port > 65535 {
		b.Close()
		return nil, errors.New("Printer Link startup failed before readiness; check helper installation and private settings")
	}
	target, _ := url.Parse("http://127.0.0.1:" + strconv.Itoa(port))
	b.proxy = &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.URL.Path = "/"
			// Browser tokens and arbitrary helper options never cross this boundary.
			query := url.Values{}
			if pr.In.URL.Query().Has("to") {
				query.Set("to", pr.In.URL.Query().Get("to"))
			}
			pr.Out.URL.RawQuery = query.Encode()
			pr.Out.Header.Set("Origin", "http://orca-host.internal")
			pr.Out.Header.Set("Authorization", "Bearer "+secret)
			pr.Out.Header.Del("Cookie")
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			http.Error(w, "Printer Link is unavailable.", http.StatusBadGateway)
		},
	}
	return b, nil
}

func (b *Bridge) Done() <-chan struct{} { return b.done }
func (b *Bridge) Err() error            { <-b.done; return b.err }
func (b *Bridge) Close() error {
	b.once.Do(func() {
		b.input.Close()
		_ = syscall.Kill(-b.cmd.Process.Pid, syscall.SIGTERM)
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		select {
		case <-b.done:
		case <-timer.C:
			_ = syscall.Kill(-b.cmd.Process.Pid, syscall.SIGKILL)
			<-b.done
		}
	})
	return nil
}

func (b *Bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == Path+"/status" && (r.Method == "GET" || r.Method == "HEAD") {
		select {
		case <-b.done:
			http.Error(w, "Printer Link stopped.", 503)
		default:
			w.Header().Set("Content-Type", "application/json")
			if r.Method != "HEAD" {
				io.WriteString(w, `{"ready":true}`)
			}
		}
		return
	}
	if r.URL.Path != Path {
		http.NotFound(w, r)
		return
	}
	// Browsers cannot set forwarded headers on a WebSocket handshake. A proxy
	// which rewrites Host must overwrite X-Forwarded-Host with the original host,
	// and X-Forwarded-Proto with the external scheme (never append client values).
	// For a WebSocket handshake some proxies (Traefik) write that scheme as "wss" or
	// "ws"; the page, and so its Origin, is https or http.
	origin, err := url.Parse(r.Header.Get("Origin"))
	host := r.Host
	if forwarded := r.Header.Get("X-Forwarded-Host"); forwarded != "" {
		host = forwarded
	}
	scheme := "http"
	switch strings.ToLower(r.Header.Get("X-Forwarded-Proto")) {
	case "https", "wss":
		scheme = "https"
	}
	if r.TLS != nil {
		scheme = "https"
	}
	if err != nil || origin.Scheme != scheme || origin.Host != host || origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		http.Error(w, "Printer Link requires a same-origin request.", 403)
		return
	}
	if r.Method != "GET" || !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		w.Header().Set("Upgrade", "websocket")
		http.Error(w, "Printer Link requires WebSocket.", 426)
		return
	}
	select {
	case <-b.done:
		http.Error(w, "Printer Link stopped.", 503)
		return
	default:
	}
	b.proxy.ServeHTTP(w, r)
}
