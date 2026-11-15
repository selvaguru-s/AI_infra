// Package cache is the exact-match response cache (Redis).
//
// A key is namespaced by org AND project (both taken from the authenticated API key, never from the
// request), so tenants can never see each other's entries: gw:cache:<org>:<project>:<sha256>.
// The hash covers the endpoint, the resolved model and the request body with fields that do not
// change the answer (stream flags, user ids, metadata) removed and object keys sorted, so the same
// question asked with different key order, an alias, or stream on/off shares one entry.
package cache

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// Entry is one cached response.
type Entry struct {
	Body             string    `json:"body"`  // the exact JSON returned to the caller (in the caller's API format)
	Model            string    `json:"model"` // canonical model that produced it
	Provider         string    `json:"provider"`
	PromptTokens     int       `json:"prompt_tokens"`
	CompletionTokens int       `json:"completion_tokens"`
	CachedTokens     int       `json:"cached_tokens"`
	CostUSD          float64   `json:"cost_usd"` // what the original call cost: the money a hit saves
	CreatedAt        time.Time `json:"created_at"`
}

// Store is what the gateway needs; *Redis implements it.
type Store interface {
	// Get returns (nil, nil) on a miss.
	Get(ctx context.Context, key string) (*Entry, error)
	Set(ctx context.Context, key string, e *Entry, ttl time.Duration) error
	// Purge deletes every entry of a project and returns how many were removed.
	Purge(ctx context.Context, orgID, projectID string) (int, error)
}

// ignoredFields do not change what the model answers.
var ignoredFields = []string{"stream", "stream_options", "user", "metadata", "store", "service_tier", "prompt_cache_key", "safety_identifier"}

// Prefix is the namespace of one project's entries.
func Prefix(orgID, projectID string) string { return "gw:cache:" + orgID + ":" + projectID + ":" }

// Key derives the cache key. model must be the CANONICAL model name (aliases already resolved).
func Key(orgID, projectID, endpoint, model string, body []byte) (string, error) {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber() // keep numbers exactly as written: no float rounding
	var m map[string]any
	if err := dec.Decode(&m); err != nil || m == nil {
		return "", fmt.Errorf("cache: body is not a JSON object")
	}
	for _, f := range ignoredFields {
		delete(m, f)
	}
	m["model"] = model
	canon, err := json.Marshal(m) // map keys are marshalled in sorted order at every depth
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(append([]byte(endpoint+"\x00"), canon...))
	return Prefix(orgID, projectID) + hex.EncodeToString(sum[:]), nil
}

type Redis struct{ rdb *redis.Client }

func NewRedis(rdb *redis.Client) *Redis { return &Redis{rdb: rdb} }

func (r *Redis) Get(ctx context.Context, key string) (*Entry, error) {
	raw, err := r.rdb.Get(ctx, key).Bytes()
	if err == redis.Nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var e Entry
	if json.Unmarshal(raw, &e) != nil {
		return nil, nil // a corrupt entry is just a miss
	}
	return &e, nil
}

func (r *Redis) Set(ctx context.Context, key string, e *Entry, ttl time.Duration) error {
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	return r.rdb.Set(ctx, key, raw, ttl).Err()
}

func (r *Redis) Purge(ctx context.Context, orgID, projectID string) (int, error) {
	if orgID == "" || projectID == "" || strings.ContainsAny(orgID+projectID, "*?[") {
		return 0, fmt.Errorf("cache: purge needs a concrete org and project")
	}
	n := 0
	iter := r.rdb.Scan(ctx, 0, Prefix(orgID, projectID)+"*", 500).Iterator()
	for iter.Next(ctx) {
		if err := r.rdb.Del(ctx, iter.Val()).Err(); err != nil {
			return n, err
		}
		n++
	}
	return n, iter.Err()
}
