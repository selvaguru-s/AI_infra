package routing

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/redis/go-redis/v9"
)

// SessionTTL is how long a conversation stays on its model (spec: 30 minutes, renewed on every request).
const SessionTTL = 30 * time.Minute

// Sessions remembers which model a session was routed to. Redis trouble means "no stickiness", never a failed request.
type Sessions interface {
	Get(ctx context.Context, key string) (string, bool)
	Set(ctx context.Context, key, model string)
}

// SessionKey scopes a session to the org, project, agent and goal, so one tenant's session id can never reach another's entry and a
// change of goal re-routes. id is the caller's session id or a hash of the conversation start.
func SessionKey(org, project, agent, goal, id string) string {
	h := sha256.Sum256([]byte(org + "\x00" + project + "\x00" + agent + "\x00" + goal + "\x00" + id))
	return "gw:auto:sess:" + hex.EncodeToString(h[:16])
}

// RedisSessions is the production store.
type RedisSessions struct {
	RDB *redis.Client
	TTL time.Duration
}

func (s *RedisSessions) ttl() time.Duration {
	if s.TTL > 0 {
		return s.TTL
	}
	return SessionTTL
}

func (s *RedisSessions) Get(ctx context.Context, key string) (string, bool) {
	ctx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer cancel()
	v, err := s.RDB.GetEx(ctx, key, s.ttl()).Result() // reading renews the 30 minutes
	if err != nil || v == "" {
		return "", false
	}
	return v, true
}

func (s *RedisSessions) Set(ctx context.Context, key, model string) {
	ctx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer cancel()
	_ = s.RDB.Set(ctx, key, model, s.ttl()).Err()
}
