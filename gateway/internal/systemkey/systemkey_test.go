package systemkey

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"regexp"
	"testing"
)

const proj = "11111111-1111-1111-1111-111111111111"

func TestSecretPerPurposeProjectAndDeployment(t *testing.T) {
	seen := map[string]bool{}
	for _, p := range []string{Playground, Eval, Monitor} {
		s := Secret(p, "svc", proj)
		if s != Secret(p, "svc", proj) {
			t.Fatal("derived: stable for the same inputs")
		}
		if !regexp.MustCompile(`^gw_test_[0-9a-f]{48}$`).MatchString(s) {
			t.Fatalf("must look like a gateway key: %s", s)
		}
		if seen[s] {
			t.Fatal("each purpose gets a different key")
		}
		seen[s] = true
	}
	if Secret(Eval, "svc", proj) == Secret(Eval, "svc", "22222222-2222-2222-2222-222222222222") || Secret(Eval, "svc", proj) == Secret(Eval, "other", proj) {
		t.Fatal("different per project and per service key")
	}
}

func TestPlaygroundSecretUnchangedFromModule28(t *testing.T) {
	m := hmac.New(sha256.New, []byte("playground-key-v1:svc"))
	m.Write([]byte(proj))
	if want := "gw_test_" + hex.EncodeToString(m.Sum(nil))[:48]; Secret(Playground, "svc", proj) != want {
		t.Fatal("existing Playground keys must keep working")
	}
}

func TestEnsure(t *testing.T) {
	var got map[string]string
	rpc := func(_ context.Context, fn string, payload any) (int, []byte, error) {
		if fn != "system_key_ensure" {
			t.Fatalf("fn %s", fn)
		}
		got = payload.(map[string]string)
		return 200, []byte(`"id"`), nil
	}
	s, err := Ensure(context.Background(), rpc, "svc", Eval, "org", proj)
	if err != nil || s != Secret(Eval, "svc", proj) {
		t.Fatal(s, err)
	}
	if got["p_purpose"] != "eval" || got["p_hash"] != Hash(s) || got["p_prefix"] != s[:12] || got["p_project"] != proj {
		t.Fatalf("payload %v", got)
	}
	if _, err := Ensure(context.Background(), rpc, "svc", "admin", "org", proj); err == nil {
		t.Fatal("unknown purpose must fail before any call")
	}
	bad := func(context.Context, string, any) (int, []byte, error) { return 400, []byte("nope"), nil }
	if _, err := Ensure(context.Background(), bad, "svc", Eval, "org", proj); err == nil {
		t.Fatal("non-2xx is an error")
	}
	down := func(context.Context, string, any) (int, []byte, error) { return 0, nil, errors.New("down") }
	if _, err := Ensure(context.Background(), down, "svc", Eval, "org", proj); err == nil {
		t.Fatal("transport error is an error")
	}
}

func TestSource(t *testing.T) {
	for in, want := range map[string]string{"": "app", "eval": "eval", "playground": "playground", "monitor": "monitor", "bogus": "app"} {
		if Source(in) != want {
			t.Fatalf("%q -> %q", in, Source(in))
		}
	}
}
