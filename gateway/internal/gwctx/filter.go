package gwctx

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
)

// FilterNote collects what the provider's own content filter (Azure) did to one request: it blocked the prompt ("input") or
// filtered the answer ("output"), and in which categories. The provider adapters write to it, the request log reads it once the
// response is complete. It is a small mutable holder because an adapter runs several layers below the code that owns the log
// record, and a failover or a stream can note more than once.
type FilterNote struct {
	mu         sync.Mutex
	where      string
	categories map[string]string
}

type filterKey struct{}

// WithFilterNote returns ctx carrying a new, empty note, and the note.
func WithFilterNote(ctx context.Context) (context.Context, *FilterNote) {
	n := &FilterNote{}
	return context.WithValue(ctx, filterKey{}, n), n
}

// NoteFilter records that the provider filtered this request. where is "input" or "output"; categories maps a category (hate,
// violence, jailbreak, ...) to its severity ("low".."high") or "detected". A no-op when ctx carries no note (tests, workers).
func NoteFilter(ctx context.Context, where string, categories map[string]string) {
	n, _ := ctx.Value(filterKey{}).(*FilterNote)
	if n == nil || where == "" {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.where != "output" { // an answer that was filtered outranks a prompt note
		n.where = where
	}
	if n.categories == nil {
		n.categories = map[string]string{}
	}
	for k, v := range categories {
		n.categories[k] = v
	}
}

// FilterFrom returns the note of ctx (nil if none).
func FilterFrom(ctx context.Context) *FilterNote {
	n, _ := ctx.Value(filterKey{}).(*FilterNote)
	return n
}

// Get returns where ("" when nothing was filtered) and the categories as compact JSON with sorted keys, e.g. {"hate":"high"}.
func (n *FilterNote) Get() (where, detail string) {
	if n == nil {
		return "", ""
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.where == "" {
		return "", ""
	}
	keys := make([]string, 0, len(n.categories))
	for k := range n.categories {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	b := []byte{'{'}
	for i, k := range keys {
		if i > 0 {
			b = append(b, ',')
		}
		kb, _ := json.Marshal(k)
		vb, _ := json.Marshal(n.categories[k])
		b = append(append(append(b, kb...), ':'), vb...)
	}
	return n.where, string(append(b, '}'))
}
