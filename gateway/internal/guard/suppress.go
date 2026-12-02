package guard

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

// The suppress list (M6). A finding of the injection or harm model is the model's opinion about one chunk of text. When an owner decides that opinion is wrong for
// that text ("never flag this again"), we remember a KEYED FINGERPRINT of the chunk: HMAC-SHA256 over the guardrail and the normalized text, with the organization's
// secret salt, cut to 16 bytes. The text itself is never stored. The same text gives the same fingerprint, so the next finding for it is dropped here, before it is
// counted, recorded or refused; any other text is judged as before.
//
// Limits to know: a fingerprint belongs to one way of cutting the text into chunks. The check that waits for the request cuts shorter pieces than the background
// check, so a long text can have different fingerprints in the two; short messages (one chunk) match everywhere. Changing one word changes the fingerprint.

type suppressKey struct{}

// WithSuppress returns a context that makes the model checks honor the list.
func WithSuppress(ctx context.Context, s *keystore.Suppress) context.Context {
	if s == nil || s.Salt == "" {
		return ctx
	}
	return context.WithValue(ctx, suppressKey{}, s)
}

// WithPolicySuppress is WithSuppress for the policy a request runs under (nil is fine).
func WithPolicySuppress(ctx context.Context, p *keystore.SecurityPolicy) context.Context {
	if p == nil {
		return ctx
	}
	return WithSuppress(ctx, p.Suppress)
}

func suppressOf(ctx context.Context) *keystore.Suppress {
	s, _ := ctx.Value(suppressKey{}).(*keystore.Suppress)
	return s
}

// normalizeChunk lower-cases and collapses white space, so that a different line break does not change the fingerprint.
func normalizeChunk(text string) string {
	return strings.Join(strings.Fields(strings.ToLower(text)), " ")
}

// ChunkHash is the fingerprint of a chunk for a guardrail, 32 hex characters.
func ChunkHash(salt, guardrail, text string) string {
	m := hmac.New(sha256.New, []byte(salt))
	m.Write([]byte(guardrail))
	m.Write([]byte{0})
	m.Write([]byte(normalizeChunk(text)))
	return hex.EncodeToString(m.Sum(nil)[:16])
}

// skipSuppressed fingerprints a chunk and reports whether the list silences this finding. It returns the fingerprint either way (empty when there is no salt).
func skipSuppressed(s *keystore.Suppress, guardrail, label, text string) (hash string, skip bool) {
	if s == nil || s.Salt == "" {
		return "", false
	}
	h := ChunkHash(s.Salt, guardrail, text)
	return h, s.Has(guardrail, label, h)
}
