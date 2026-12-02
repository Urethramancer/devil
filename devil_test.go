package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLoadEnv(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.env")
	content := "# comment\n; semicolon comment\n\n  FOO = bar  \nURL=postgres://user:pass@localhost/db\nINVALID_LINE\n"
	if err := os.WriteFile(p, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}

	got, err := LoadEnv(p)
	if err != nil {
		t.Fatalf("LoadEnv failed: %v", err)
	}
	want := []string{"FOO=bar", "URL=postgres://user:pass@localhost/db"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("got[%d] = %q, want %q", i, got[i], want[i])
		}
	}

	if _, err := LoadEnv(filepath.Join(dir, "missing.env")); err == nil {
		t.Error("expected error for missing env file")
	}
}

func TestLogBufferAndWriter(t *testing.T) {
	lb := NewLogBuffer(0)
	lb.Add("one")
	lb.Add("two")
	lines := lb.Lines(10)
	if len(lines) != 1 || lines[0].Line != "two" {
		t.Fatalf("expected [two], got %+v", lines)
	}

	lb = NewLogBuffer(3)
	ch := lb.Subscribe()
	defer lb.Unsubscribe(ch)

	var out bytes.Buffer
	w := lb.NewStdoutWriter(&out)
	if _, err := w.Write([]byte("hel")); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("lo\r\nworld\n3\n4\n")); err != nil {
		t.Fatal(err)
	}

	lines = lb.Lines(10)
	if len(lines) != 3 {
		t.Fatalf("expected 3 lines, got %d", len(lines))
	}
	want := []string{"world", "3", "4"}
	for i, w := range want {
		if lines[i].Line != w {
			t.Errorf("line[%d] = %q, want %q", i, lines[i].Line, w)
		}
	}

	select {
	case evt := <-ch:
		if evt.Type != "log" || evt.Line != "hello" {
			t.Errorf("unexpected first SSE event: %+v", evt)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for SSE event")
	}
}

func TestEnvHelpers(t *testing.T) {
	if !isSensitive("API_TOKEN") || !isSensitive("db_password") {
		t.Error("expected sensitive keys to be detected")
	}
	if isSensitive("PORT") {
		t.Error("did not expect PORT to be sensitive")
	}
	if got := obfuscateURL("postgres://alice:secret@localhost/db"); got != "postgres://***:***@localhost/db" {
		t.Errorf("unexpected obfuscated URL: %q", got)
	}
	if got := obfuscateURL("http://localhost:8080"); got != "http://localhost:8080" {
		t.Errorf("unexpected non-credential URL: %q", got)
	}

	dir := t.TempDir()
	app, err := NewApp(filepath.Join(dir, "nonexistent-bin"), nil, []string{"A=1"}, NewLogBuffer(10))
	if err != nil {
		t.Fatalf("NewApp failed for missing binary: %v", err)
	}
	defer app.w.Close()

	app.AddPendingEnv("A", "2")
	app.AddPendingEnv("B", "3")
	pending := app.PendingEnv()
	if len(pending) != 2 || pending[0] != "A=2" || pending[1] != "B=3" {
		t.Fatalf("unexpected pending env: %v", pending)
	}
	app.RemovePendingEnv("A")
	pending = app.PendingEnv()
	if len(pending) != 1 || pending[0] != "B=3" {
		t.Fatalf("unexpected pending env after remove: %v", pending)
	}
}

func TestAppProcessLifecycle(t *testing.T) {
	lb := NewLogBuffer(50)
	app, err := NewApp("/bin/sleep", []string{"5"}, []string{}, lb)
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}
	defer app.w.Close()

	if err := app.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if st := app.Status(); st["running"] != true || st["pid"] == 0 {
		t.Fatalf("expected running status, got %+v", st)
	}

	app.Stop()
	if st := app.Status(); st["running"] != false || st["pid"] != 0 {
		t.Fatalf("expected stopped status, got %+v", st)
	}

	// Verify natural exit updates running state.
	app2, err := NewApp("/bin/sh", []string{"-c", "exit 0"}, []string{}, lb)
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}
	defer app2.w.Close()
	if err := app2.Start(); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if app2.Status()["running"] == false {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("expected running=false after child process exited")
}

func TestHTTPHandlersAndCSRF(t *testing.T) {
	dir := t.TempDir()
	app, err := NewApp(filepath.Join(dir, "app"), nil, []string{"PORT=8080"}, NewLogBuffer(10))
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}
	defer app.w.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/status", handleStatus(app))
	mux.HandleFunc("/api/env", handleEnv(app))
	mux.HandleFunc("/api/restart", handleRestart(app))
	h := csrfMiddleware(mux)

	// Missing X-Requested-With should be rejected on POST.
	req := httptest.NewRequest(http.MethodPost, "/api/restart", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without X-Requested-With, got %d", rec.Code)
	}

	// Mismatched Origin should be rejected.
	req = httptest.NewRequest(http.MethodPost, "/api/restart", nil)
	req.Host = "127.0.0.1:48128"
	req.Header.Set("Origin", "http://evil.example")
	req.Header.Set("X-Requested-With", "devil")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign Origin, got %d", rec.Code)
	}

	// Valid GET /api/status.
	req = httptest.NewRequest(http.MethodGet, "/api/status", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /api/status, got %d", rec.Code)
	}
	var status map[string]interface{}
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatalf("invalid JSON response: %v", err)
	}

	// Valid PUT /api/env.
	req = httptest.NewRequest(http.MethodPut, "/api/env", bytes.NewBufferString(`{"vars":["FOO=bar"]}`))
	req.Host = "127.0.0.1:48128"
	req.Header.Set("Origin", "http://127.0.0.1:48128")
	req.Header.Set("X-Requested-With", "devil")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on PUT /api/env, got %d: %s", rec.Code, rec.Body.String())
	}
}
