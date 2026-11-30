package guard

import (
	"container/list"
	"context"
	"crypto/sha256"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
	"github.com/selva/ai-gateway/gateway/internal/sidecar"
)

// Personal data found by a MODEL (Phase 4, G9): person names and street addresses, which no rule can recognise (a regular expression finds an email
// address or a card number by its shape; "Maria Garcia, Calle de Alcalá 45" has none). The sidecar's `pii` detector returns spans; this file turns
// them into verdicts and into text with placeholders. It belongs to the same guardrail as the rules (`pii`), so one switch and one mode cover both.

// Kinds the model finds (the sidecar's span labels) and the names used in events and placeholders.
const (
	spanName    = "NAME"
	spanAddress = "ADDRESS"
	piiDetector = "pii"
	// maxPiece is how many characters one text sent to the sidecar may have (its limit is 8,192); longer strings are cut at a space.
	maxPiece = 8000
	// sidecarBatch is how many pieces one sidecar call takes (its limit is 64).
	sidecarBatch = 48
)

// DefaultPIIThreshold is the lowest span score used when the project has set none (the model's own calibrated value).
const DefaultPIIThreshold = 0.5

// Entity is a name or an address inside one text. Offsets are in runes (characters), like the sidecar's.
type Entity struct {
	Label      string // NAME | ADDRESS
	Start, End int
	Score      float64
}

// kindWord is the word used in events and error messages: "name", "address".
func (e Entity) kindWord() string { return strings.ToLower(e.Label) }

// PIIFinder asks the sidecar for names and addresses and remembers what it was told about a text, so the same text is not sent twice (a chat repeats
// its whole history in every request). Safe for concurrent use.
type PIIFinder struct {
	c     Classifier
	mu    sync.Mutex
	cache map[[16]byte]*list.Element
	order *list.List
	max   int
}

type cacheEntry struct {
	key  [16]byte
	ents []Entity
}

// NewPIIFinder: capacity is how many distinct texts are remembered (default 2048).
func NewPIIFinder(c Classifier, capacity int) *PIIFinder {
	if capacity <= 0 {
		capacity = 2048
	}
	return &PIIFinder{c: c, cache: map[[16]byte]*list.Element{}, order: list.New(), max: capacity}
}

func keyOf(s string) [16]byte {
	h := sha256.Sum256([]byte(s))
	var k [16]byte
	copy(k[:], h[:16])
	return k
}

func (f *PIIFinder) get(s string) ([]Entity, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if el, ok := f.cache[keyOf(s)]; ok {
		f.order.MoveToFront(el)
		return el.Value.(*cacheEntry).ents, true
	}
	return nil, false
}

func (f *PIIFinder) put(s string, ents []Entity) {
	f.mu.Lock()
	defer f.mu.Unlock()
	k := keyOf(s)
	if el, ok := f.cache[k]; ok {
		el.Value.(*cacheEntry).ents = ents
		f.order.MoveToFront(el)
		return
	}
	f.cache[k] = f.order.PushFront(&cacheEntry{k, ents})
	for f.order.Len() > f.max {
		last := f.order.Back()
		f.order.Remove(last)
		delete(f.cache, last.Value.(*cacheEntry).key)
	}
}

// piece is a part of one input text sent on its own.
type piece struct {
	text   string
	text_i int // which input text
	offset int // where in that text (runes)
}

// pieces cuts a text into parts of at most maxPiece runes, at a space when there is one near the end.
func pieces(s string, textIdx int) []piece {
	r := []rune(s)
	if len(r) <= maxPiece {
		return []piece{{s, textIdx, 0}}
	}
	var out []piece
	for start := 0; start < len(r); {
		end := min(start+maxPiece, len(r))
		if end < len(r) {
			for cut := end; cut > start+maxPiece/2; cut-- { // look for a space in the last half
				if unicode.IsSpace(r[cut-1]) {
					end = cut
					break
				}
			}
		}
		out = append(out, piece{string(r[start:end]), textIdx, start})
		start = end
	}
	return out
}

// Find returns the names and addresses of each text (same order), keeping spans with a score of at least minScore. Texts it already knows are not sent.
// `within` is the time the whole call may take; an error means the answer is not complete and the caller must not rely on it.
func (f *PIIFinder) Find(ctx context.Context, texts []string, within time.Duration, minScore float64) ([][]Entity, time.Duration, error) {
	t0 := time.Now()
	deadline := t0.Add(within)
	out := make([][]Entity, len(texts))
	var todo []piece
	known := make([]bool, len(texts))
	for i, t := range texts {
		if strings.TrimSpace(t) == "" {
			known[i] = true
			continue
		}
		if ents, ok := f.get(t); ok {
			out[i], known[i] = ents, true
			continue
		}
		todo = append(todo, pieces(t, i)...)
	}
	found := map[int][]Entity{} // text index -> entities of all its pieces, in rune offsets of the text
	for len(todo) > 0 {
		n := min(sidecarBatch, len(todo))
		batch := todo[:n]
		todo = todo[n:]
		left := time.Until(deadline)
		if left <= 0 {
			return nil, time.Since(t0), sidecar.ErrTimeout
		}
		items := make([]sidecar.Item, len(batch))
		for i, p := range batch {
			items[i] = sidecar.Item{ID: strconv.Itoa(i), Text: p.text}
		}
		resp, err := f.c.ClassifyWithin(ctx, left, []string{piiDetector}, items)
		if err != nil {
			return nil, time.Since(t0), err
		}
		for _, r := range resp.Results {
			i, err := strconv.Atoi(r.ID)
			if err != nil || i < 0 || i >= len(batch) || r.Detector != piiDetector {
				continue
			}
			size := len([]rune(batch[i].text))
			for _, sp := range r.Spans {
				if (sp.Label != spanName && sp.Label != spanAddress) || sp.Start < 0 || sp.End > size || sp.End-sp.Start < 1 {
					continue
				}
				found[batch[i].text_i] = append(found[batch[i].text_i], Entity{Label: sp.Label, Start: batch[i].offset + sp.Start, End: batch[i].offset + sp.End, Score: clampScore(sp.Score)})
			}
		}
	}
	for i, t := range texts {
		if known[i] {
			continue
		}
		ents := found[i]
		sort.Slice(ents, func(a, b int) bool { return ents[a].Start < ents[b].Start })
		f.put(t, ents) // remembered with every score; the threshold is applied below, so a stricter project can reuse it
		out[i] = ents
	}
	for i := range out {
		out[i] = above(out[i], minScore)
	}
	return out, time.Since(t0), nil
}

func above(ents []Entity, min float64) []Entity {
	var out []Entity
	for _, e := range ents {
		if e.Score >= min {
			out = append(out, e)
		}
	}
	return out
}

func clampScore(f float64) float64 {
	if f < 0 || f != f {
		return 0
	}
	if f > 1 {
		return 1
	}
	return f
}

// PIIVerdicts counts what was found, one verdict per kind ("name", "address"): the number of them and the highest score. mode is the guardrail's action.
func PIIVerdicts(found [][]Entity, mode, stage string, ms float64) []reqlog.Verdict {
	type agg struct {
		n   int
		max float64
	}
	by := map[string]*agg{}
	for _, ents := range found {
		for _, e := range ents {
			a := by[e.kindWord()]
			if a == nil {
				a = &agg{}
				by[e.kindWord()] = a
			}
			a.n++
			a.max = max(a.max, e.Score)
		}
	}
	var out []reqlog.Verdict
	for k, a := range by {
		out = append(out, reqlog.Verdict{Guardrail: PII, Source: SourceModel, Label: k, Action: mode, Stage: stage, Count: a.n, Score: a.max, LatencyMS: ms})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Label < out[j].Label })
	return out
}

// ---------------------------------------------------------------- placeholders

// Placeholders gives each distinct name or address of one request a numbered placeholder ([NAME_1], [ADDRESS_1], ...) and remembers what it stands for,
// so the answer can be put back together (Restore). The same text always gets the same placeholder inside one request. Not safe for concurrent use.
type Placeholders struct {
	ids     map[string]string
	n       map[string]int
	Restore map[string]string // placeholder -> the original text
}

func NewPlaceholders() *Placeholders {
	return &Placeholders{ids: map[string]string{}, n: map[string]int{}, Restore: map[string]string{}}
}

func (p *Placeholders) placeholder(label, original string) string {
	k := label + "\x00" + original
	if ph, ok := p.ids[k]; ok {
		return ph
	}
	p.n[label]++
	ph := "[" + label + "_" + strconv.Itoa(p.n[label]) + "]"
	p.ids[k] = ph
	p.Restore[ph] = original
	return ph
}

// Apply replaces the entities of one text with placeholders and returns the new text and how many it replaced. Offsets are runes. Overlapping entities are
// resolved in favour of the one that starts first (and, at the same start, the longer one).
func (p *Placeholders) Apply(text string, ents []Entity) (string, int) {
	if len(ents) == 0 {
		return text, 0
	}
	sorted := append([]Entity(nil), ents...)
	sort.SliceStable(sorted, func(i, j int) bool {
		if sorted[i].Start != sorted[j].Start {
			return sorted[i].Start < sorted[j].Start
		}
		return sorted[i].End > sorted[j].End
	})
	r := []rune(text)
	var b strings.Builder
	pos, n := 0, 0
	for _, e := range sorted {
		if e.Start < pos || e.End > len(r) || e.End <= e.Start {
			continue // overlaps the one before, or does not fit this text
		}
		b.WriteString(string(r[pos:e.Start]))
		b.WriteString(p.placeholder(e.Label, string(r[e.Start:e.End])))
		pos = e.End
		n++
	}
	b.WriteString(string(r[pos:]))
	return b.String(), n
}

// RestoreText puts the original names and addresses back where the answer uses their placeholders. Longer placeholders go first ([NAME_10] before [NAME_1]).
func RestoreText(text string, restore map[string]string) string {
	if len(restore) == 0 || !strings.Contains(text, "[") {
		return text
	}
	keys := make([]string, 0, len(restore))
	for k := range restore {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return len(keys[i]) > len(keys[j]) })
	pairs := make([]string, 0, 2*len(keys))
	for _, k := range keys {
		pairs = append(pairs, k, restore[k])
	}
	return strings.NewReplacer(pairs...).Replace(text)
}

// PIIPolicy returns the project's pii guardrail when it is on at the stage (the rules and the model share it).
func PIIPolicy(p *keystore.SecurityPolicy, stage string) (keystore.GuardrailPolicy, bool) {
	g, ok := p.Guardrail(PII)
	if !ok || (stage == In && !g.AppliesIn()) || (stage == Out && !g.AppliesOut()) {
		return keystore.GuardrailPolicy{}, false
	}
	return g, true
}

// PIIThreshold is the lowest span score that counts: the project's own value, else the model's calibrated one.
func PIIThreshold(g keystore.GuardrailPolicy) float64 {
	if g.Threshold != nil {
		return *g.Threshold
	}
	return DefaultPIIThreshold
}
