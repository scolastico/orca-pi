package printerlink

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestBridgeProcess(t *testing.T) {
	if os.Getenv("ORCA_TEST_HELPER") != "1" {
		return
	}
	var config struct {
		Secret string `json:"secret"`
	}
	input := bufio.NewReader(os.Stdin)
	line, _ := input.ReadBytes('\n')
	_ = json.Unmarshal(line, &config)
	if os.Getenv("ORCA_TEST_FAIL") == "1" {
		os.Exit(3)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		os.Exit(2)
	}
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+config.Secret || r.Header.Get("Origin") != "http://orca-host.internal" || r.URL.Query().Has("token") {
			http.Error(w, "private credential mismatch", 403)
			return
		}
		conn, rw, _ := w.(http.Hijacker).Hijack()
		defer conn.Close()
		digest := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
		fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: %s\r\n\r\n", base64.StdEncoding.EncodeToString(digest[:]))
		rw.Flush()
		_, _ = io.Copy(conn, rw)
	})
	go http.Serve(listener, nil)
	fmt.Printf("{\"port\":%d}\n", listener.Addr().(*net.TCPAddr).Port)
	_, _ = io.Copy(io.Discard, input)
	os.Exit(0)
}
func child(fail bool) *exec.Cmd {
	cmd := exec.Command(os.Args[0], "-test.run=^TestBridgeProcess$")
	cmd.Env = append(os.Environ(), "ORCA_TEST_HELPER=1")
	if fail {
		cmd.Env = append(cmd.Env, "ORCA_TEST_FAIL=1")
	}
	return cmd
}
func TestProxyAndLifecycle(t *testing.T) {
	b, err := startCommand(child(false))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { b.Close() })
	s := httptest.NewServer(http.StripPrefix("/mounted", b))
	defer s.Close()
	address := strings.TrimPrefix(s.URL, "http://")
	conn, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprintf(conn, "GET /mounted/api/v1/printer-link?to=127.0.0.1:7125&token=browser-token HTTP/1.1\r\nHost: %s\r\nOrigin: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n", address, s.URL)
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != 101 {
		t.Fatalf("upgrade: %d", response.StatusCode)
	}
	data := []byte{0x82, 3, 0, 255, 42}
	if _, err = conn.Write(data); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(data))
	if _, err = io.ReadFull(reader, got); err != nil {
		t.Fatal(err)
	}
	if string(got) != string(data) {
		t.Fatalf("binary exchange: %x", got)
	}
	if err = b.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err = reader.ReadByte(); err == nil {
		t.Fatal("helper shutdown left tunnel open")
	}
	select {
	case <-b.Done():
	default:
		t.Fatal("helper still running after Close")
	}
}
func TestOriginAndUpgradeBoundary(t *testing.T) {
	b, err := startCommand(child(false))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	for _, origin := range []string{"", "null", "https://evil.example", "http://example.test.evil"} {
		r := httptest.NewRequest("GET", "http://example.test/api/v1/printer-link", nil)
		r.Header.Set("Origin", origin)
		r.Header.Set("Upgrade", "websocket")
		r.Header.Set("Connection", "Upgrade")
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("origin %q: %d", origin, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "http://example.test/api/v1/printer-link", nil)
	r.Header.Set("Origin", "http://example.test")
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	if w.Code != 426 {
		t.Fatalf("non websocket: %d", w.Code)
	}
}
func TestStartupFailureIsReported(t *testing.T) {
	if _, err := startCommand(child(true)); err == nil {
		t.Fatal("startup failure hidden")
	}
}

func TestProxyPreservesExternalOriginWhenHostIsRewritten(t *testing.T) {
	b, err := startCommand(child(false))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	for _, scheme := range []string{"http", "https"} {
		r := httptest.NewRequest("GET", "http://internal:8080/api/v1/printer-link", nil)
		r.Header.Set("Origin", scheme+"://slicer.example")
		r.Header.Set("X-Forwarded-Host", "slicer.example")
		r.Header.Set("X-Forwarded-Proto", scheme)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != 426 {
			t.Fatalf("matching external origin: %d", w.Code)
		}
		r.Header.Set("Origin", "https://foreign.example")
		w = httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatalf("foreign external origin: %d", w.Code)
		}
	}
}

// Some reverse proxies (Traefik) announce a WebSocket handshake as "ws" or "wss" in
// X-Forwarded-Proto. That is the page's http or https, and the Origin is still checked against it.
func TestProxyAnnouncingWebSocketSchemeKeepsOriginCheck(t *testing.T) {
	b, err := startCommand(child(false))
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	for _, c := range []struct {
		forwarded, origin string
		code              int
	}{
		{"wss", "https://slicer.example", 426},
		{"ws", "http://slicer.example", 426},
		{"WSS", "https://slicer.example", 426},
		{"wss", "http://slicer.example", 403},
		{"ws", "https://slicer.example", 403},
		{"wss", "https://foreign.example", 403},
	} {
		r := httptest.NewRequest("GET", "http://internal:8080/api/v1/printer-link", nil)
		r.Header.Set("Origin", c.origin)
		r.Header.Set("X-Forwarded-Host", "slicer.example")
		r.Header.Set("X-Forwarded-Proto", c.forwarded)
		w := httptest.NewRecorder()
		b.ServeHTTP(w, r)
		if w.Code != c.code {
			t.Fatalf("X-Forwarded-Proto %s with origin %s: %d, want %d", c.forwarded, c.origin, w.Code, c.code)
		}
	}
}
