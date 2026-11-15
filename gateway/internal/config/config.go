// Package config reads gateway settings from environment variables.
package config

import (
	"errors"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Addr                   string
	SupabaseURL            string
	SupabaseSecretKey      string
	RedisURL               string
	KeyCacheTTL            time.Duration  // how long a cached key is trusted before re-checking Supabase
	KeyCacheNegTTL         time.Duration  // how long an unknown key is remembered
	KeyCacheStaleMax       time.Duration  // how long a stale entry may be served if Supabase is down
	CatalogRefresh         time.Duration  // how often the model catalog is re-read from Supabase
	CredCacheTTL           time.Duration  // how long a decrypted BYOK key may be served from memory
	BudgetFailClosed       bool           // refuse requests when the spend store is down (default: allow, reconcile from logs)
	TrustedProxies         []netip.Prefix // peers whose X-Forwarded-For / CF-Connecting-IP are believed
	SupabasePublishableKey string         // for the admin API: forwarded with the signed-in user's JWT

	// Failover (spec defaults: 5 failures in 30s open a route for 60s; 60s budget; at most 3 routes)
	BreakerThreshold int
	BreakerWindow    time.Duration
	BreakerOpenFor   time.Duration
	RequestBudget    time.Duration
	AttemptTimeout   time.Duration
}

func Load() (*Config, error) {
	c := &Config{
		Addr:                   env("GATEWAY_ADDR", ":8080"),
		SupabaseURL:            os.Getenv("SUPABASE_URL"),
		SupabaseSecretKey:      os.Getenv("SUPABASE_SECRET_KEY"),
		RedisURL:               env("REDIS_URL", "redis://localhost:6379"),
		KeyCacheTTL:            seconds("KEY_CACHE_TTL_SECONDS", 60),
		KeyCacheNegTTL:         seconds("KEY_CACHE_NEG_TTL_SECONDS", 30),
		KeyCacheStaleMax:       seconds("KEY_CACHE_STALE_MAX_SECONDS", 24*3600),
		CatalogRefresh:         seconds("CATALOG_REFRESH_SECONDS", 60),
		CredCacheTTL:           seconds("CRED_CACHE_TTL_SECONDS", 60),
		SupabasePublishableKey: os.Getenv("SUPABASE_PUBLISHABLE_KEY"),
		BreakerThreshold:       integer("BREAKER_THRESHOLD", 5),
		BreakerWindow:          seconds("BREAKER_WINDOW_SECONDS", 30),
		BreakerOpenFor:         seconds("BREAKER_OPEN_SECONDS", 60),
		RequestBudget:          seconds("REQUEST_BUDGET_SECONDS", 60),
		AttemptTimeout:         seconds("ATTEMPT_TIMEOUT_SECONDS", 45),
	}
	c.BudgetFailClosed = os.Getenv("BUDGET_FAIL_CLOSED") == "true"
	for _, p := range strings.Split(os.Getenv("TRUSTED_PROXY_CIDRS"), ",") {
		if p = strings.TrimSpace(p); p == "" {
			continue
		}
		if pf, err := netip.ParsePrefix(p); err == nil {
			c.TrustedProxies = append(c.TrustedProxies, pf)
		} else if a, err := netip.ParseAddr(p); err == nil {
			c.TrustedProxies = append(c.TrustedProxies, netip.PrefixFrom(a, a.BitLen()))
		} else {
			return nil, errors.New("TRUSTED_PROXY_CIDRS: invalid entry " + p)
		}
	}
	if c.SupabaseURL == "" || c.SupabaseSecretKey == "" {
		return nil, errors.New("SUPABASE_URL and SUPABASE_SECRET_KEY are required")
	}
	return c, nil
}

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func integer(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return def
}

func seconds(k string, def int) time.Duration {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			return time.Duration(n) * time.Second
		}
	}
	return time.Duration(def) * time.Second
}
