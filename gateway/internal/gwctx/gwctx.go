// Package gwctx carries per-request values set by middleware (request id, authenticated key).
package gwctx

import (
	"context"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
)

type ctxKey int

const (
	requestIDKey ctxKey = iota
	keyInfoKey
)

func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, requestIDKey, id)
}

func RequestID(ctx context.Context) string {
	s, _ := ctx.Value(requestIDKey).(string)
	return s
}

// WithKey stores the authenticated key. org/project come ONLY from here, never from request fields.
func WithKey(ctx context.Context, k *keystore.KeyInfo) context.Context {
	return context.WithValue(ctx, keyInfoKey, k)
}

func Key(ctx context.Context) *keystore.KeyInfo {
	k, _ := ctx.Value(keyInfoKey).(*keystore.KeyInfo)
	return k
}
