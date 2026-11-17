// Package usecase labels what a request is FOR (module 3.11): tool use, vision, extraction, classification, code, creative writing,
// question answering, reasoning, rewriting, summarization, translation. The labels drive routing advice (3.12/3.13) and the Usage
// breakdowns.
//
// It works in three cheap steps and never on the request's hot path (3.11b calls it after the response):
//  1. RULES, free and exact: tools present -> tool_use; an image -> vision; response_format json -> extraction.
//  2. NEAREST CENTROID: the last user message is embedded (our own gateway embedder, platform-paid) and compared with one
//     centroid per task type, each the mean of ~30 shipped example prompts (seed.json). The best centroid wins unless it is too
//     weak (label "other").
//  3. A result CACHE keyed by the system prompt's hash: agents reuse one system prompt for one job, so a label learnt once is
//     reused without another embedding.
//
// Difficulty (1-5) and language are computed for every request from the text itself.
//
// The classifier never fails a request: with no embedder, no vectors or a failing provider the label is "" (unavailable).
package usecase

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

//go:embed seed.json
var seedJSON []byte

// The labels a request can get. Rule labels come from the request's shape; the others from the nearest centroid.
const (
	ToolUse        = "tool_use"
	Vision         = "vision"
	Extraction     = "extraction"
	Other          = "other"       // nothing is close enough
	Unavailable    = ""            // could not be classified (no embedder / provider error)
	DefaultMinSim  = 0.12          // the best centroid must be at least this similar (cosine) to count
	resultCacheTTL = 24 * time.Hour
)

// Embedder turns texts into vectors (embed.Embedder implements it). ok=false means "skip the feature".
type Embedder interface {
	Embed(ctx context.Context, texts []string) ([][]float32, bool)
}

// fingerprinter lets the embedder name its model + size, so centroids made with another model are never reused.
type fingerprinter interface{ Fingerprint() string }

// Result is one classification.
type Result struct {
	UseCase    string
	Confidence float64 // cosine similarity to the winning centroid; 1 for rules and cached labels learnt from a rule-free request
	Difficulty int     // 1-5
	Language   string  // ISO code, or "und"
	Source     string  // rule | centroid | cache | none
}

type Classifier struct {
	Embedder      Embedder
	RDB           *redis.Client // optional: caches centroids (30 days) and labels by system prompt (24 h)
	Log           *slog.Logger
	MinSimilarity float64 // default DefaultMinSim

	mu        sync.Mutex
	centroids map[string][]float32
	dim       int
	fp        string
	Embeds    int64 // embedding calls made (tests and metrics)
}

type seedFile struct {
	Version string              `json:"version"`
	Labels  map[string][]string `json:"labels"`
}

// Labels lists the task types the seed set covers, sorted.
func Labels() []string {
	var s seedFile
	_ = json.Unmarshal(seedJSON, &s)
	out := make([]string, 0, len(s.Labels))
	for l := range s.Labels {
		out = append(out, l)
	}
	sort.Strings(out)
	return out
}

func seedHash() string {
	h := sha256.Sum256(seedJSON)
	return hex.EncodeToString(h[:8])
}

func (c *Classifier) log() *slog.Logger {
	if c.Log != nil {
		return c.Log
	}
	return slog.Default()
}

func (c *Classifier) minSim() float64 {
	if c.MinSimilarity > 0 {
		return c.MinSimilarity
	}
	return DefaultMinSim
}

// Warm builds the task centroids now (from Redis, or by embedding the seed set once), so the first request does not pay for it.
// It reports whether they are ready; call it at start-up and retry until true.
func (c *Classifier) Warm(ctx context.Context) bool {
	if c.Embedder == nil {
		return false
	}
	cents, _ := c.loadCentroids(ctx)
	return len(cents) > 0
}

// Classify labels one request. It is safe for concurrent use.
func (c *Classifier) Classify(ctx context.Context, in Input) Result {
	res := Result{Difficulty: Difficulty(in), Language: Language(firstNonEmpty(in.User, in.Text)), Source: "none"}
	switch {
	case in.HasTools:
		res.UseCase, res.Confidence, res.Source = ToolUse, 1, "rule"
		return res
	case in.HasImages:
		res.UseCase, res.Confidence, res.Source = Vision, 1, "rule"
		return res
	case in.ResponseFormat != "":
		res.UseCase, res.Confidence, res.Source = Extraction, 1, "rule"
		return res
	}
	if uc, conf, ok := c.cached(ctx, in); ok {
		res.UseCase, res.Confidence, res.Source = uc, conf, "cache"
		return res
	}
	user := strings.TrimSpace(in.User)
	if user == "" {
		res.UseCase, res.Source = Other, "none"
		return res
	}
	if c.Embedder == nil {
		return res
	}
	cents, dim := c.loadCentroids(ctx)
	if len(cents) == 0 {
		return res // unavailable
	}
	vecs, ok := c.Embedder.Embed(ctx, []string{clip(user)})
	if !ok || len(vecs) != 1 || len(vecs[0]) != dim {
		return res
	}
	q := normalize(vecs[0])
	best, bestSim := "", -2.0
	for _, label := range sortedKeys(cents) { // deterministic on ties
		if s := dot(q, cents[label]); s > bestSim {
			best, bestSim = label, s
		}
	}
	res.Confidence, res.Source = bestSim, "centroid"
	if bestSim < c.minSim() {
		res.UseCase = Other
		return res
	}
	res.UseCase = best
	c.remember(ctx, in, best, bestSim)
	return res
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func clip(s string) string {
	if len(s) > 4000 {
		return s[:4000]
	}
	return s
}

func sortedKeys(m map[string][]float32) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// ---------------------------------------------------------------- result cache (by system prompt)

func (c *Classifier) resultKey(in Input) string {
	if c.RDB == nil || in.SystemHash == "" || in.OrgID == "" {
		return ""
	}
	return "gw:usecase:res:" + in.OrgID + ":" + in.SystemHash
}

func (c *Classifier) cached(ctx context.Context, in Input) (string, float64, bool) {
	k := c.resultKey(in)
	if k == "" {
		return "", 0, false
	}
	var v struct {
		UC   string  `json:"uc"`
		Conf float64 `json:"conf"`
	}
	b, err := c.RDB.Get(ctx, k).Bytes()
	if err != nil || json.Unmarshal(b, &v) != nil || v.UC == "" {
		return "", 0, false
	}
	return v.UC, v.Conf, true
}

func (c *Classifier) remember(ctx context.Context, in Input, uc string, conf float64) {
	if k := c.resultKey(in); k != "" {
		b, _ := json.Marshal(map[string]any{"uc": uc, "conf": conf})
		_ = c.RDB.Set(ctx, k, b, resultCacheTTL).Err()
	}
}

// ---------------------------------------------------------------- centroids

func (c *Classifier) fingerprint() string {
	if f, ok := c.Embedder.(fingerprinter); ok {
		return f.Fingerprint()
	}
	return "default"
}

// loadCentroids returns one unit vector per task type: from memory, else Redis, else computed by embedding the seed prompts once.
func (c *Classifier) loadCentroids(ctx context.Context) (map[string][]float32, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	fp := c.fingerprint()
	if c.centroids != nil && c.fp == fp {
		return c.centroids, c.dim
	}
	key := "gw:usecase:centroids:" + seedHash() + ":" + fp
	if c.RDB != nil {
		if b, err := c.RDB.Get(ctx, key).Bytes(); err == nil {
			if cents, dim, ok := decodeCentroids(b); ok {
				c.centroids, c.dim, c.fp = cents, dim, fp
				return cents, dim
			}
		}
	}
	var s seedFile
	if json.Unmarshal(seedJSON, &s) != nil {
		return nil, 0
	}
	cents := map[string][]float32{}
	dim := 0
	for _, label := range sortedStringKeys(s.Labels) {
		var all [][]float32
		for i := 0; i < len(s.Labels[label]); i += 64 {
			end := min(i+64, len(s.Labels[label]))
			c.Embeds++
			vecs, ok := c.Embedder.Embed(ctx, s.Labels[label][i:end])
			if !ok || len(vecs) != end-i {
				c.log().Warn("usecase: could not embed the seed set", "label", label)
				return nil, 0
			}
			all = append(all, vecs...)
		}
		if len(all) == 0 || len(all[0]) == 0 {
			return nil, 0
		}
		dim = len(all[0])
		mean := make([]float32, dim)
		for _, v := range all {
			if len(v) != dim {
				return nil, 0
			}
			for i, x := range normalize(v) {
				mean[i] += x
			}
		}
		cents[label] = normalize(mean)
	}
	c.centroids, c.dim, c.fp = cents, dim, fp
	if c.RDB != nil {
		_ = c.RDB.Set(ctx, key, encodeCentroids(cents, dim), 30*24*time.Hour).Err()
	}
	return cents, dim
}

func sortedStringKeys(m map[string][]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func encodeCentroids(cents map[string][]float32, dim int) []byte {
	m := map[string]string{}
	for l, v := range cents {
		buf := make([]byte, 4*len(v))
		for i, x := range v {
			binary.LittleEndian.PutUint32(buf[i*4:], math.Float32bits(x))
		}
		m[l] = base64.StdEncoding.EncodeToString(buf)
	}
	b, _ := json.Marshal(map[string]any{"dim": dim, "centroids": m})
	return b
}

func decodeCentroids(b []byte) (map[string][]float32, int, bool) {
	var v struct {
		Dim       int               `json:"dim"`
		Centroids map[string]string `json:"centroids"`
	}
	if json.Unmarshal(b, &v) != nil || v.Dim <= 0 || len(v.Centroids) == 0 {
		return nil, 0, false
	}
	out := map[string][]float32{}
	for l, s := range v.Centroids {
		raw, err := base64.StdEncoding.DecodeString(s)
		if err != nil || len(raw) != 4*v.Dim {
			return nil, 0, false
		}
		vec := make([]float32, v.Dim)
		for i := range vec {
			vec[i] = math.Float32frombits(binary.LittleEndian.Uint32(raw[i*4:]))
		}
		out[l] = vec
	}
	return out, v.Dim, true
}

func normalize(v []float32) []float32 {
	var n float64
	for _, x := range v {
		n += float64(x) * float64(x)
	}
	if n == 0 {
		return append([]float32(nil), v...)
	}
	inv := float32(1 / math.Sqrt(n))
	out := make([]float32, len(v))
	for i, x := range v {
		out[i] = x * inv
	}
	return out
}

func dot(a, b []float32) float64 {
	var s float64
	for i := range a {
		s += float64(a[i]) * float64(b[i])
	}
	return s
}
