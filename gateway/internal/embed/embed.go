// Package embed turns text into vectors for the platform's own features (module 3.1b): the semantic cache (3.4), the
// use-case classifier (3.11) and the auto router (3.13). It calls the catalog's embedding model through the normal
// provider adapters with the PLATFORM's credentials (never a tenant's BYOK key), in route priority order (Azure first).
//
// It never fails a customer request: anything that goes wrong (no route, provider error, the time budget running out,
// Redis down) makes Embed report ok=false, and the caller simply skips the feature.
//
// Vectors are cached in Redis by sha256(text) for 30 days, so an agent's repeated system prompt costs one call.
// The provider cost is the platform's, not the tenant's: it is added to a daily Redis counter (Usage) instead of the
// request log, so it never shows up in a customer's own usage numbers.
package embed

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/chat"
	"github.com/selva/ai-gateway/gateway/internal/providers"
)

const (
	DefaultModel      = "text-embedding-3-small"
	DefaultDimensions = 512
	DefaultTimeout    = 300 * time.Millisecond
	DefaultCacheTTL   = 30 * 24 * time.Hour
	maxTextBytes      = 24 << 10 // ~6k tokens: well inside the model's 8,191-token input limit
	maxBatch          = 64
)

// ModelResolver finds the embedding model's routes (catalog.Manager implements it).
type ModelResolver interface {
	Resolve(orgID, name string) (*catalog.Model, bool)
}

type Embedder struct {
	Models     ModelResolver
	Providers  *providers.Registry
	Creds      providers.CredentialResolver
	RDB        *redis.Client // optional: no cache and no cost counter without it
	Log        *slog.Logger
	Model      string        // default DefaultModel
	Dimensions int           // default DefaultDimensions
	Timeout    time.Duration // whole call budget, default DefaultTimeout
	CacheTTL   time.Duration // default DefaultCacheTTL

	Calls, CacheHits, Skips atomic.Int64 // provider calls made, texts served from cache, Embed calls that gave up
}

// Fingerprint names the embedding model and size, so anything derived from its vectors (such as the use-case centroids) is never
// reused with another model.
func (e *Embedder) Fingerprint() string { return e.model() + ":" + strconv.Itoa(e.dims()) }

func (e *Embedder) model() string { return or(e.Model, DefaultModel) }
func (e *Embedder) dims() int     { return orInt(e.Dimensions, DefaultDimensions) }
func (e *Embedder) budget() time.Duration {
	if e.Timeout > 0 {
		return e.Timeout
	}
	return DefaultTimeout
}

// Embed returns one unit-length vector per text, or ok=false (skip the feature). It never returns an error on purpose.
func (e *Embedder) Embed(ctx context.Context, texts []string) (vecs [][]float32, ok bool) {
	if e == nil || len(texts) == 0 || len(texts) > maxBatch {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(ctx, e.budget())
	defer cancel()
	vecs = make([][]float32, len(texts))
	keys := make([]string, len(texts))
	for i, t := range texts {
		keys[i] = e.cacheKey(clipText(t))
	}
	e.fromCache(ctx, keys, vecs)
	var missIdx []int
	var missText []string
	for i, v := range vecs {
		if v == nil {
			missIdx = append(missIdx, i)
			missText = append(missText, clipText(texts[i]))
		}
	}
	if len(missIdx) > 0 {
		got, err := e.call(ctx, missText)
		if err != nil {
			e.Skips.Add(1)
			e.logger().Debug("embedding skipped", "err", err)
			return nil, false
		}
		for j, i := range missIdx {
			vecs[i] = got[j]
		}
		e.toCache(keys, missIdx, got)
	}
	return vecs, true
}

// Embed1 is Embed for a single text.
func (e *Embedder) Embed1(ctx context.Context, text string) ([]float32, bool) {
	v, ok := e.Embed(ctx, []string{text})
	if !ok {
		return nil, false
	}
	return v[0], true
}

var errNoRoute = errors.New("no usable embedding route")

// call asks the providers, in route order, until one answers inside the budget.
func (e *Embedder) call(ctx context.Context, texts []string) ([][]float32, error) {
	if e.Models == nil || e.Providers == nil || e.Creds == nil {
		return nil, errNoRoute
	}
	m, found := e.Models.Resolve("", e.model())
	if !found || !m.Capabilities.Embeddings {
		return nil, errNoRoute
	}
	body, _ := json.Marshal(map[string]any{"model": e.model(), "input": texts, "dimensions": e.dims(), "encoding_format": "float"})
	req, err := chat.ParseEmbeddingsRequest(body)
	if err != nil {
		return nil, err
	}
	lastErr := errNoRoute
	for _, rt := range m.Routes {
		emb, isEmb := e.Providers.Get(rt.Provider).(providers.Embedder)
		if !isEmb || !emb.SupportsEmbeddings() {
			continue
		}
		for _, c := range e.Creds.Resolve(ctx, providers.Tenant{Mode: "platform"}, rt.Provider) {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			e.Calls.Add(1)
			res, err := emb.Embeddings(ctx, providers.EmbeddingsCall{Req: req, Route: rt, Cred: c.Cred, RequestID: "internal-embed"})
			if err != nil {
				lastErr = err
				continue
			}
			vecs, perr := parseVectors(res.Body, len(texts))
			if perr != nil {
				lastErr = perr
				continue
			}
			e.addUsage(rt, res.Usage)
			return vecs, nil
		}
	}
	return nil, lastErr
}

// parseVectors reads an OpenAI-shaped embeddings body (float encoding) and normalises each vector.
func parseVectors(body []byte, n int) ([][]float32, error) {
	var out struct {
		Data []struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	if len(out.Data) != n {
		return nil, errors.New("embedding count mismatch")
	}
	vecs := make([][]float32, n)
	for _, d := range out.Data {
		if d.Index < 0 || d.Index >= n || len(d.Embedding) == 0 || vecs[d.Index] != nil {
			return nil, errors.New("bad embedding index")
		}
		vecs[d.Index] = Normalize(d.Embedding)
	}
	return vecs, nil
}

// ---- cache ----

func (e *Embedder) cacheKey(text string) string {
	sum := sha256.Sum256([]byte(text))
	return "gw:emb:" + e.model() + ":" + strconv.Itoa(e.dims()) + ":" + hex.EncodeToString(sum[:16])
}

func (e *Embedder) fromCache(ctx context.Context, keys []string, into [][]float32) {
	if e.RDB == nil {
		return
	}
	vals, err := e.RDB.MGet(ctx, keys...).Result()
	if err != nil {
		return // Redis down: just a miss
	}
	for i, v := range vals {
		if s, ok := v.(string); ok {
			if vec := decode(s, e.dims()); vec != nil {
				into[i] = vec
				e.CacheHits.Add(1)
			}
		}
	}
}

// toCache writes in the background: the caller already has its vectors.
func (e *Embedder) toCache(keys []string, idx []int, vecs [][]float32) {
	if e.RDB == nil {
		return
	}
	ttl := e.CacheTTL
	if ttl <= 0 {
		ttl = DefaultCacheTTL
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		pipe := e.RDB.Pipeline()
		for j, i := range idx {
			pipe.Set(ctx, keys[i], encode(vecs[j]), ttl)
		}
		_, _ = pipe.Exec(ctx)
	}()
}

func encode(v []float32) []byte {
	b := make([]byte, 4*len(v))
	for i, f := range v {
		binary.LittleEndian.PutUint32(b[4*i:], math.Float32bits(f))
	}
	return b
}

func decode(s string, dim int) []float32 {
	if len(s) != 4*dim {
		return nil
	}
	v := make([]float32, dim)
	for i := range v {
		v[i] = math.Float32frombits(binary.LittleEndian.Uint32([]byte(s[4*i : 4*i+4])))
	}
	return v
}

// ---- platform cost counter ----

// UsageKey is the Redis hash holding one UTC day's internal embedding usage: fields calls, tokens, cost_micros.
func UsageKey(day time.Time) string { return "gw:internal:embed:" + day.UTC().Format("2006-01-02") }

func (e *Embedder) addUsage(rt catalog.Route, u chat.Usage) {
	if e.RDB == nil {
		return
	}
	micros := int64(math.Round(providers.Cost(rt, u) * 1e6))
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		k := UsageKey(time.Now())
		pipe := e.RDB.Pipeline()
		pipe.HIncrBy(ctx, k, "calls", 1)
		pipe.HIncrBy(ctx, k, "tokens", int64(u.PromptTokens))
		pipe.HIncrBy(ctx, k, "cost_micros", micros)
		pipe.Expire(ctx, k, 400*24*time.Hour)
		_, _ = pipe.Exec(ctx)
	}()
}

// ---- math ----

// Normalize returns v scaled to unit length (a zero vector stays zero).
func Normalize(v []float32) []float32 {
	var n float64
	for _, x := range v {
		n += float64(x) * float64(x)
	}
	out := make([]float32, len(v))
	if n == 0 {
		return out
	}
	n = math.Sqrt(n)
	for i, x := range v {
		out[i] = float32(float64(x) / n)
	}
	return out
}

// Cosine similarity of two vectors (0 when either is zero or the sizes differ).
func Cosine(a, b []float32) float64 {
	if len(a) != len(b) {
		return 0
	}
	var d, na, nb float64
	for i := range a {
		d += float64(a[i]) * float64(b[i])
		na += float64(a[i]) * float64(a[i])
		nb += float64(b[i]) * float64(b[i])
	}
	if na == 0 || nb == 0 {
		return 0
	}
	return d / math.Sqrt(na*nb)
}

func clipText(s string) string {
	if len(s) <= maxTextBytes {
		return s
	}
	cut := maxTextBytes
	for cut > 0 && s[cut]&0xC0 == 0x80 { // do not split a UTF-8 character
		cut--
	}
	return s[:cut]
}

func (e *Embedder) logger() *slog.Logger {
	if e.Log != nil {
		return e.Log
	}
	return slog.Default()
}

func or(s, d string) string {
	if s != "" {
		return s
	}
	return d
}

func orInt(n, d int) int {
	if n > 0 {
		return n
	}
	return d
}
