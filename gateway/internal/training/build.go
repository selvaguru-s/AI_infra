package training

import (
	"hash/fnv"
	"math"
	"sort"
	"strings"
	"unicode"
)

// The training-dataset builder's pure logic (Phase 5, module F5): from masked samples to a clean, balanced list of examples with a
// stable held-out test split and a health report. No database, no clock, no randomness: the same input always gives the same output.

// Candidate is one collected sample with what we know about its quality.
type Candidate struct {
	Sample Sample
	Score  *float64 // average judge score 0-1, nil = never scored
	Rating string   // the user's thumb: "up", "down" or ""
	Weak   bool     // kept only to be rewritten by a teacher model (a thumbs-down or a low score while Opts.Relabel is on)
}

// Opts says how to build. Zero values are NOT defaults: callers (ParseParams) fill them.
type Opts struct {
	MaxItems       int
	MinScore       *float64 // drop scored samples below this
	RequireScore   bool     // drop samples that were never scored
	DropThumbsDown bool
	OnlyThumbsUp   bool
	Dedupe         bool    // exact duplicates (same conversation and answer)
	NearDedupe     bool    // near-duplicates (shingle similarity)
	Similarity     float64 // near-duplicate threshold, 0.5 to 1
	Balance        bool    // take use cases in turns instead of newest first
	HeldOut        bool    // hold back about 10% for testing
	Relabel        bool    // keep the answers that would be dropped for a thumbs-down or a low score, marked Weak, so a teacher can rewrite them
}

// Item is one example that made it into the dataset.
type Item struct {
	Candidate
	HeldOut     bool
	Rewritten   string // the teacher's answer (F6); empty = the collected answer is the example's answer
	RewrittenBy string // the teacher model
}

// Removal reasons (the keys of Report.Removed).
const (
	RemThumbsDown    = "thumbs_down"
	RemNotThumbsUp   = "not_thumbs_up"
	RemLowScore      = "low_score"
	RemNoScore       = "no_score"
	RemDuplicate     = "duplicate"
	RemNearDuplicate = "near_duplicate"
	RemOverLimit     = "over_limit"
	RemRelabelFailed = "relabel_failed" // the teacher gave no usable answer
	RemRelabelBudget = "relabel_budget" // the budget cap (or the credit) ran out before this one
)

// Report is the health report stored on the dataset and the build. read = kept + the sum of removed.
type Report struct {
	Read     int            `json:"read"`
	Kept     int            `json:"kept"`
	Train    int            `json:"train"`
	HeldOut  int            `json:"held_out"`
	Removed  map[string]int `json:"removed"`
	Masked   map[string]int `json:"masked,omitempty"`
	Tokens   TokenStats     `json:"tokens"`
	UseCases map[string]int `json:"use_cases"`
	Models   map[string]int `json:"models"`
	AvgScore *float64       `json:"avg_score"`
	Scored   int            `json:"scored"`
	From     string         `json:"from,omitempty"`
	To       string         `json:"to,omitempty"`
	Warnings []string       `json:"warnings"`
	Options  Opts           `json:"options"`
	Relabel  *RelabelReport `json:"relabel,omitempty"`
}

type TokenStats struct {
	P50   int `json:"p50"`
	P95   int `json:"p95"`
	Total int `json:"total"`
}

// NotLabelled is the use-case name of samples the classifier did not label.
const NotLabelled = "not labelled"

// Build selects the examples. Order of the steps: thumbs, score, exact duplicates, near-duplicates, balance and limit, held-out split.
// Candidates are ranked best first (scored above unscored, higher score, newer, request id), so when two samples are duplicates the
// better one survives and the result does not depend on the input order.
func Build(in []Candidate, o Opts) ([]Item, Report) {
	items, rep := Select(in, o)
	fillReport(&rep, items)
	return items, rep
}

// Select is Build without the closing statistics: the worker may rewrite weak answers between the two (F6), then call fillReport on what is left.
func Select(in []Candidate, o Opts) ([]Item, Report) {
	rep := Report{Read: len(in), Removed: map[string]int{}, UseCases: map[string]int{}, Models: map[string]int{}, Warnings: []string{}, Options: o}
	cands := append([]Candidate(nil), in...)
	sort.SliceStable(cands, func(i, j int) bool { return better(cands[i], cands[j]) })

	var keep []Candidate
	for _, c := range cands {
		switch {
		case o.DropThumbsDown && c.Rating == "down" && o.Relabel:
			c.Weak = true
			keep = append(keep, c)
		case o.DropThumbsDown && c.Rating == "down":
			rep.Removed[RemThumbsDown]++
		case o.OnlyThumbsUp && c.Rating != "up":
			rep.Removed[RemNotThumbsUp]++
		case o.RequireScore && c.Score == nil:
			rep.Removed[RemNoScore]++
		case o.MinScore != nil && c.Score != nil && *c.Score < *o.MinScore && o.Relabel:
			c.Weak = true
			keep = append(keep, c)
		case o.MinScore != nil && c.Score != nil && *c.Score < *o.MinScore:
			rep.Removed[RemLowScore]++
		default:
			keep = append(keep, c)
		}
	}
	if o.Dedupe {
		seen := make(map[string]bool, len(keep))
		var next []Candidate
		for _, c := range keep {
			k := exactKey(c.Sample)
			if seen[k] {
				rep.Removed[RemDuplicate]++
				continue
			}
			seen[k] = true
			next = append(next, c)
		}
		keep = next
	}
	if o.NearDedupe {
		var dropped int
		keep, dropped = nearDedupe(keep, o.Similarity)
		if dropped > 0 {
			rep.Removed[RemNearDuplicate] += dropped
		}
	}
	chosen := choose(keep, o)
	if over := len(keep) - len(chosen); over > 0 {
		rep.Removed[RemOverLimit] += over
	}
	items := make([]Item, len(chosen))
	for i, c := range chosen {
		items[i] = Item{Candidate: c}
	}
	if o.HeldOut {
		markHeldOut(items)
	}
	return items, rep
}

// better: scored above unscored, higher score first, then newer, then request id (a total order, so the result is stable).
func better(a, b Candidate) bool {
	switch {
	case (a.Score != nil) != (b.Score != nil):
		return a.Score != nil
	case a.Score != nil && *a.Score != *b.Score:
		return *a.Score > *b.Score
	case !a.Sample.CreatedAt.Equal(b.Sample.CreatedAt):
		return a.Sample.CreatedAt.After(b.Sample.CreatedAt)
	}
	return a.Sample.RequestID < b.Sample.RequestID
}

// choose takes at most MaxItems. With Balance it takes one example per use case in turns (use cases in alphabetical order), best first
// inside each; without it, simply the best first overall. The result keeps the best-first order.
func choose(keep []Candidate, o Opts) []Candidate {
	if o.MaxItems <= 0 || len(keep) <= o.MaxItems {
		return keep
	}
	if !o.Balance {
		return keep[:o.MaxItems]
	}
	groups := map[string][]int{}
	var names []string
	for i, c := range keep {
		g := useCaseOf(c.Sample)
		if _, ok := groups[g]; !ok {
			names = append(names, g)
		}
		groups[g] = append(groups[g], i)
	}
	sort.Strings(names)
	picked := make([]bool, len(keep))
	n := 0
	for round := 0; n < o.MaxItems; round++ {
		progressed := false
		for _, g := range names {
			if round < len(groups[g]) && n < o.MaxItems {
				picked[groups[g][round]] = true
				n++
				progressed = true
			}
		}
		if !progressed {
			break
		}
	}
	out := make([]Candidate, 0, n)
	for i, c := range keep {
		if picked[i] {
			out = append(out, c)
		}
	}
	return out
}

func useCaseOf(s Sample) string {
	if s.UseCase == "" {
		return NotLabelled
	}
	return s.UseCase
}

// markHeldOut holds back about 10% by a stable hash of the request id; with 10 or more examples at least one is held out.
func markHeldOut(items []Item) {
	if len(items) < 10 {
		return
	}
	minH, minI, any := uint32(math.MaxUint32), 0, false
	for i := range items {
		h := hash32(items[i].Sample.RequestID)
		if h%100 < 10 {
			items[i].HeldOut, any = true, true
		}
		if h < minH {
			minH, minI = h, i
		}
	}
	if !any {
		items[minI].HeldOut = true
	}
}

func hash32(s string) uint32 {
	h := fnv.New32a()
	_, _ = h.Write([]byte(s))
	return h.Sum32()
}

func fillReport(rep *Report, items []Item) {
	rep.Kept = len(items)
	var toks []int
	var scoreSum float64
	for _, it := range items {
		s := it.Sample
		if it.HeldOut {
			rep.HeldOut++
		}
		rep.UseCases[useCaseOf(s)]++
		rep.Models[s.Model]++
		if it.Score != nil {
			scoreSum += *it.Score
			rep.Scored++
		}
		for k, v := range s.MaskCounts {
			if rep.Masked == nil {
				rep.Masked = map[string]int{}
			}
			rep.Masked[k] += v
		}
		t := s.PromptTokens + s.CompletionTokens
		toks = append(toks, t)
		rep.Tokens.Total += t
		ts := s.CreatedAt.UTC().Format("2006-01-02")
		if rep.From == "" || ts < rep.From {
			rep.From = ts
		}
		if ts > rep.To {
			rep.To = ts
		}
	}
	rep.Train = rep.Kept - rep.HeldOut
	if rep.Scored > 0 {
		avg := math.Round(scoreSum/float64(rep.Scored)*1000) / 1000
		rep.AvgScore = &avg
	}
	sort.Ints(toks)
	if n := len(toks); n > 0 {
		rep.Tokens.P50 = toks[(n-1)*50/100]
		rep.Tokens.P95 = toks[(n-1)*95/100]
	}
	switch {
	case rep.Kept == 0:
		rep.Warnings = append(rep.Warnings, "Nothing is left after cleaning. Widen the time range or loosen the filters.")
	case rep.Kept < 100:
		rep.Warnings = append(rep.Warnings, "Fewer than 100 examples: usually too few to fine-tune a model well. Collect more traffic first.")
	}
	if rep.Kept > 0 && rep.Options.HeldOut && rep.HeldOut == 0 {
		rep.Warnings = append(rep.Warnings, "Fewer than 10 examples, so nothing was held back for testing.")
	}
	if rep.Kept > 0 && len(rep.UseCases) == 1 && rep.Kept >= 100 {
		rep.Warnings = append(rep.Warnings, "Every example is the same kind of request. The model will be good at that and little else.")
	}
}

// ---------------------------------------------------------------- duplicates

// words lower-cases and splits on anything that is not a letter or digit.
func words(s string) []string {
	return strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
}

func lastUser(s Sample) string {
	for i := len(s.Messages) - 1; i >= 0; i-- {
		if s.Messages[i].Role == "user" {
			return s.Messages[i].Content
		}
	}
	return ""
}

// exactKey: the whole conversation and the answer, case and spacing ignored.
func exactKey(s Sample) string {
	var b strings.Builder
	for _, m := range s.Messages {
		b.WriteString(m.Role)
		b.WriteByte(':')
		b.WriteString(strings.Join(words(m.Content), " "))
		b.WriteByte('\n')
	}
	b.WriteString("=>")
	b.WriteString(strings.Join(words(s.Answer), " "))
	return b.String()
}

// shingles of three words (or the whole text when it is shorter) over the last user message and the answer, as a sorted list of hashes.
func shingles(s Sample) []uint64 {
	w := words(lastUser(s) + " " + s.Answer)
	if len(w) == 0 {
		return nil
	}
	var out []uint64
	if len(w) < 3 {
		out = []uint64{hash64(strings.Join(w, " "))}
	} else {
		out = make([]uint64, 0, len(w)-2)
		for i := 0; i+3 <= len(w); i++ {
			out = append(out, hash64(w[i]+" "+w[i+1]+" "+w[i+2]))
		}
		sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
		u := out[:1]
		for _, x := range out[1:] {
			if x != u[len(u)-1] {
				u = append(u, x)
			}
		}
		out = u
	}
	return out
}

func hash64(s string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(s))
	return h.Sum64()
}

// jaccardSorted is the exact Jaccard similarity of two sorted, duplicate-free lists. The similarity can never exceed min/max of the
// sizes, so lists of very different size are rejected without looking at them.
func jaccardSorted(a, b []uint64, atLeast float64) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	lo, hi := len(a), len(b)
	if lo > hi {
		lo, hi = hi, lo
	}
	if float64(lo)/float64(hi) < atLeast {
		return 0
	}
	inter, i, j := 0, 0, 0
	for i < len(a) && j < len(b) {
		switch {
		case a[i] == b[j]:
			inter++
			i++
			j++
		case a[i] < b[j]:
			i++
		default:
			j++
		}
	}
	return float64(inter) / float64(len(a)+len(b)-inter)
}

const (
	minhashes = 128
	bands     = 16 // 16 bands of 8 rows: two samples with similarity 0.9 share a band with probability above 99.9%, at 0.7 only about 60% share one
	rows      = minhashes / bands
	// maxChecks bounds the exact comparisons per sample. Templated traffic (one system prompt, similar questions) makes many candidates
	// collide; a near-duplicate collides in many bands, so it is found among the first few.
	maxChecks = 200
)

func mix(x uint64) uint64 { // splitmix64 finalizer
	x += 0x9e3779b97f4a7c15
	x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9
	x = (x ^ (x >> 27)) * 0x94d049bb133111eb
	return x ^ (x >> 31)
}

func signature(sh []uint64) [minhashes]uint64 {
	var sig [minhashes]uint64
	for i := range sig {
		sig[i] = math.MaxUint64
	}
	for _, s := range sh {
		for i := 0; i < minhashes; i++ {
			if h := mix(s ^ (uint64(i)+1)*0x9e3779b97f4a7c15); h < sig[i] {
				sig[i] = h
			}
		}
	}
	return sig
}

// nearDedupe drops a candidate when an EARLIER kept one (so a better one) has shingle similarity >= threshold. MinHash with banding finds
// the candidates fast; the exact Jaccard confirms them, so a drop is never a guess.
func nearDedupe(in []Candidate, threshold float64) ([]Candidate, int) {
	if threshold < 0.5 || threshold > 1 {
		threshold = 0.9
	}
	type band struct {
		i int
		k [rows]uint64
	}
	buckets := map[band][]int32{}
	var kept []Candidate
	var keptSh [][]uint64
	var stamp []int32 // stamp[idx] = number of the sample that already compared against kept[idx] (each candidate is checked once)
	dropped := 0
	for n, c := range in {
		sh := shingles(c.Sample)
		if len(sh) == 0 {
			kept, keptSh, stamp = append(kept, c), append(keptSh, sh), append(stamp, -1)
			continue
		}
		sig := signature(sh)
		var keys [bands]band
		for b := 0; b < bands; b++ {
			keys[b].i = b
			copy(keys[b].k[:], sig[b*rows:(b+1)*rows])
		}
		dup, checks := false, 0
	scan:
		for b := 0; b < bands; b++ {
			for _, idx := range buckets[keys[b]] {
				if stamp[idx] == int32(n) {
					continue
				}
				stamp[idx] = int32(n)
				if checks++; checks > maxChecks {
					break scan
				}
				if jaccardSorted(sh, keptSh[idx], threshold) >= threshold {
					dup = true
					break scan
				}
			}
		}
		if dup {
			dropped++
			continue
		}
		idx := int32(len(kept))
		kept, keptSh, stamp = append(kept, c), append(keptSh, sh), append(stamp, -1)
		for b := 0; b < bands; b++ {
			buckets[keys[b]] = append(buckets[keys[b]], idx)
		}
	}
	return kept, dropped
}
