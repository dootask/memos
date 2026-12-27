package proxy

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDooTaskResolveUser(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/users/info", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "DooTask-Memos-Proxy/0.1.0" {
			t.Errorf("unexpected User-Agent: %q", r.Header.Get("User-Agent"))
		}
		switch r.Header.Get("Authorization") {
		case "Bearer valid-admin":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ret":1,"data":{"userid":7,"email":"admin@example.com","nickname":"Alice","userimg":"uploads/avatar.png","identity":["member","admin"]}}`))
		case "Bearer string-userid":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ret":1,"data":{"userid":"99","email":"","nickname":"","nickname_original":"BobOrig","userimg":"https://cdn.example.com/a.jpg","identity":[]}}`))
		case "Bearer fallback-nick":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ret":1,"data":{"userid":12,"userimg":"  "}}`))
		case "Bearer rejected":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ret":0,"msg":"token expired"}`))
		case "Bearer invalid-uid":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ret":1,"data":{"userid":0}}`))
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewDooTaskClient(srv.URL, 5000, NewLogger("silent", nil))
	ctx := context.Background()

	if u := client.ResolveUser(ctx, ""); u != nil {
		t.Fatalf("empty token should return nil")
	}

	u := client.ResolveUser(ctx, "valid-admin")
	if u == nil {
		t.Fatal("expected valid admin user")
	}
	if u.UserID != 7 || u.Email != "admin@example.com" || u.Nickname != "Alice" || u.Avatar != "/uploads/avatar.png" || !u.IsSystemAdmin {
		t.Fatalf("unexpected user: %+v", u)
	}

	u2 := client.ResolveUser(ctx, "string-userid")
	if u2 == nil || u2.UserID != 99 || u2.Nickname != "BobOrig" || u2.Avatar != "https://cdn.example.com/a.jpg" || u2.IsSystemAdmin {
		t.Fatalf("unexpected string-userid user: %+v", u2)
	}

	u3 := client.ResolveUser(ctx, "fallback-nick")
	if u3 == nil || u3.Nickname != "User 12" || u3.Avatar != "" {
		t.Fatalf("unexpected fallback-nick user: %+v", u3)
	}

	for _, tok := range []string{"rejected", "invalid-uid", "unknown"} {
		if got := client.ResolveUser(ctx, tok); got != nil {
			t.Fatalf("expected nil for token %q, got %+v", tok, got)
		}
	}
}

func TestDooTaskFetchAvatarDataUri(t *testing.T) {
	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}
	mux := http.NewServeMux()
	mux.HandleFunc("/uploads/avatar.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png; charset=binary")
		_, _ = w.Write(pngBytes)
	})
	mux.HandleFunc("/uploads/no-ct", func(w http.ResponseWriter, r *http.Request) {
		// Prevent Go from auto-sniffing Content-Type by setting empty header explicitly
		w.Header()["Content-Type"] = nil
		_, _ = w.Write(pngBytes)
	})
	mux.HandleFunc("/uploads/not-image.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("hello"))
	})
	mux.HandleFunc("/uploads/empty.png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/uploads/missing.png", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()

	client := NewDooTaskClient(srv.URL, 5000, NewLogger("silent", nil))
	ctx := context.Background()

	want := "data:image/png;base64," + base64.StdEncoding.EncodeToString(pngBytes)
	if got := client.FetchAvatarDataUri(ctx, "/uploads/avatar.png"); got != want {
		t.Fatalf("relative avatar mismatch:\ngot:  %s\nwant: %s", got, want)
	}
	if got := client.FetchAvatarDataUri(ctx, srv.URL+"/uploads/avatar.png"); got != want {
		t.Fatalf("absolute avatar mismatch:\ngot:  %s\nwant: %s", got, want)
	}
	if got := client.FetchAvatarDataUri(ctx, "/uploads/no-ct"); !strings.HasPrefix(got, "data:image/png;base64,") {
		t.Fatalf("expected default image/png, got %q", got)
	}
	for _, p := range []string{"", "/uploads/not-image.txt", "/uploads/empty.png", "/uploads/missing.png"} {
		if got := client.FetchAvatarDataUri(ctx, p); got != "" {
			t.Fatalf("expected empty string for %q, got %q", p, got)
		}
	}
}
