package server

import (
	"regexp"
	"testing"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

func TestPlaygroundSecretIsDerivedStableAndAValidKey(t *testing.T) {
	a := playgroundSecret("service-key", "11111111-1111-1111-1111-111111111111")
	if a != playgroundSecret("service-key", "11111111-1111-1111-1111-111111111111") {
		t.Fatal("derived, so the same project always gets the same key (nothing to store)")
	}
	if a == playgroundSecret("service-key", "22222222-2222-2222-2222-222222222222") || a == playgroundSecret("other-service-key", "11111111-1111-1111-1111-111111111111") {
		t.Fatal("different per project and per deployment secret")
	}
	if !regexp.MustCompile(`^gw_test_[0-9a-f]{48}$`).MatchString(a) || !plausibleKey(a) {
		t.Fatalf("must look like a gateway key: %s", a)
	}
	if len(keystore.HashKey(a)) != 64 {
		t.Fatal("hashes like any other key")
	}
}
