package training

import (
	"fmt"
	"math/rand"
	"strings"
	"testing"
	"time"
)

func f(x float64) *float64 { return &x }

var t0 = time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)

// cand builds a candidate whose conversation is built from `q` and `a` (different texts = different examples).
func cand(id int, q, a, useCase string, score *float64, rating string, age int) Candidate {
	return Candidate{Score: score, Rating: rating, Sample: Sample{
		RequestID: fmt.Sprintf("req_%024x", id), CreatedAt: t0.Add(-time.Duration(age) * time.Hour), UseCase: useCase, Model: "gpt-5-mini",
		PromptTokens: 10, CompletionTokens: 20, Messages: []Message{{Role: "system", Content: "Be terse."}, {Role: "user", Content: q}}, Answer: a,
	}}
}

func opts() Opts {
	return Opts{MaxItems: 1000, Dedupe: true, NearDedupe: true, Similarity: 0.9, DropThumbsDown: true, Balance: true, HeldOut: true}
}

func TestReportAddsUp(t *testing.T) {
	var in []Candidate
	for i := 0; i < 30; i++ {
		in = append(in, cand(i, fmt.Sprintf("question number %d about refunds and shipping", i), fmt.Sprintf("answer %d with details about the order", i), "qa", f(0.9), "", i))
	}
	in = append(in, cand(100, "a thumbs down question here", "bad answer", "qa", nil, "down", 1))
	in = append(in, cand(101, "question number 3 about refunds and shipping", "answer 3 with details about the order", "qa", f(0.5), "", 5)) // exact duplicate of #3, lower score
	items, r := Build(in, opts())
	if r.Read != 32 || r.Kept != 30 || len(items) != 30 || r.Removed[RemThumbsDown] != 1 || r.Removed[RemDuplicate] != 1 {
		t.Fatalf("%+v", r)
	}
	sum := r.Kept
	for _, n := range r.Removed {
		sum += n
	}
	if sum != r.Read {
		t.Fatalf("read %d != kept + removed %d", r.Read, sum)
	}
	if r.Train+r.HeldOut != r.Kept || r.HeldOut < 1 || r.AvgScore == nil || *r.AvgScore != 0.9 || r.Scored != 30 {
		t.Fatalf("%+v", r)
	}
	if r.Tokens.Total != 30*30 || r.Tokens.P50 != 30 || r.Tokens.P95 != 30 || r.Models["gpt-5-mini"] != 30 || r.UseCases["qa"] != 30 {
		t.Fatalf("%+v", r)
	}
	for _, it := range items {
		if it.Sample.RequestID == fmt.Sprintf("req_%024x", 101) {
			t.Fatal("the lower-scored duplicate must be the one that goes")
		}
	}
}

func TestScoreAndThumbRules(t *testing.T) {
	in := []Candidate{
		cand(1, "alpha one two", "x y z one", "", f(0.95), "up", 1),
		cand(2, "beta three four", "x y z two", "", f(0.50), "", 2),
		cand(3, "gamma five six", "x y z three", "", nil, "", 3),
		cand(4, "delta seven eight", "x y z four", "", f(0.99), "down", 4),
	}
	o := opts()
	o.MinScore = f(0.8)
	_, r := Build(in, o)
	if r.Removed[RemLowScore] != 1 || r.Removed[RemThumbsDown] != 1 || r.Kept != 2 || r.Removed[RemNoScore] != 0 {
		t.Fatalf("min score keeps unscored samples: %+v", r)
	}
	o.RequireScore = true
	_, r = Build(in, o)
	if r.Removed[RemNoScore] != 1 || r.Kept != 1 {
		t.Fatalf("require a score: %+v", r)
	}
	o = opts()
	o.OnlyThumbsUp, o.DropThumbsDown = true, false
	items, r := Build(in, o)
	if r.Kept != 1 || items[0].Rating != "up" || r.Removed[RemNotThumbsUp] != 3 {
		t.Fatalf("only thumbs up: %+v", r)
	}
}

func TestExactDuplicatesIgnoreCaseAndSpacing(t *testing.T) {
	in := []Candidate{
		cand(1, "How do I   reset my PASSWORD?", "Click the link.", "", f(0.7), "", 1),
		cand(2, "how do i reset my password", "click the link", "", f(0.9), "", 2),
		cand(3, "how do i reset my password", "a different answer entirely", "", f(0.9), "", 3), // same question, other answer: kept
	}
	o := opts()
	o.NearDedupe = false
	items, r := Build(in, o)
	if r.Removed[RemDuplicate] != 1 || r.Kept != 2 {
		t.Fatalf("%+v", r)
	}
	for _, it := range items {
		if it.Sample.RequestID == fmt.Sprintf("req_%024x", 1) {
			t.Fatal("the better-scored copy (#2) must survive, not #1")
		}
	}
}

func TestNearDuplicates(t *testing.T) {
	base := "please summarise the quarterly sales report for the northern region and list the three biggest risks we should discuss with the board next week, then compare each region with the same quarter last year, highlight the products that grew fastest, explain any unusual discounts, and finish with a short list of actions for the sales team to take before the end of the month"
	in := []Candidate{
		cand(1, base, "the report shows steady growth", "", f(0.9), "", 1),
		cand(2, base+" thanks", "the report shows steady growth", "", f(0.8), "", 2),                                         // one extra word: near-duplicate
		cand(3, "translate this paragraph into french and keep the tone friendly", "voici la traduction", "", f(0.8), "", 3), // different
	}
	items, r := Build(in, opts())
	if r.Removed[RemNearDuplicate] != 1 || r.Kept != 2 {
		t.Fatalf("%+v", r)
	}
	for _, it := range items {
		if it.Sample.RequestID == fmt.Sprintf("req_%024x", 2) {
			t.Fatal("the near-duplicate with the lower score must go")
		}
	}
	o := opts()
	o.NearDedupe = false
	if _, r = Build(in, o); r.Kept != 3 {
		t.Fatalf("switched off: %+v", r)
	}
	o.NearDedupe, o.Similarity = true, 0.99
	if _, r = Build(in, o); r.Kept != 3 {
		t.Fatalf("a stricter threshold keeps both: %+v", r)
	}
}

func TestBalanceTakesUseCasesInTurns(t *testing.T) {
	var in []Candidate
	for i := 0; i < 40; i++ {
		in = append(in, cand(i, fmt.Sprintf("support question %d about invoices and payments", i), fmt.Sprintf("support answer %d", i), "support", f(0.9), "", i))
	}
	for i := 0; i < 6; i++ {
		in = append(in, cand(100+i, fmt.Sprintf("please translate sentence %d into german", i), fmt.Sprintf("german %d", i), "translation", f(0.8), "", i))
	}
	in = append(in, cand(200, "what is the capital of france and its size", "paris", "", f(0.7), "", 1))
	o := opts()
	o.MaxItems = 12
	items, r := Build(in, o)
	if r.Kept != 12 || r.UseCases["translation"] != 5 || r.UseCases[NotLabelled] != 1 || r.UseCases["support"] != 6 || r.Removed[RemOverLimit] != 35 {
		t.Fatalf("balanced: %+v", r)
	}
	o.Balance = false
	items2, r2 := Build(in, o)
	if r2.UseCases["support"] != 12 || len(items2) != 12 {
		t.Fatalf("unbalanced takes the best first: %+v", r2)
	}
	_ = items
}

func TestHeldOutIsStableAndAboutTenPercent(t *testing.T) {
	var in []Candidate
	for i := 0; i < 400; i++ {
		in = append(in, cand(i, fmt.Sprintf("distinct question %d with its own words %d %d", i, i*7, i*13), fmt.Sprintf("distinct answer %d %d", i, i*3), "", f(0.9), "", i))
	}
	items, r := Build(in, opts())
	if r.HeldOut < 20 || r.HeldOut > 60 || r.Train+r.HeldOut != 400 {
		t.Fatalf("about 10%% of 400: %+v", r)
	}
	// the split does not depend on the input order, and a rebuild marks the same samples
	rev := append([]Candidate(nil), in...)
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	items2, _ := Build(rev, opts())
	a, b := map[string]bool{}, map[string]bool{}
	for _, it := range items {
		a[it.Sample.RequestID] = it.HeldOut
	}
	for _, it := range items2 {
		b[it.Sample.RequestID] = it.HeldOut
	}
	for id, h := range a {
		if b[id] != h {
			t.Fatalf("held-out differs for %s", id)
		}
	}
	// a sample's split never depends on what else is in the set
	small, _ := Build(in[:50], opts())
	for _, it := range small {
		if hash32(it.Sample.RequestID)%100 < 10 && !it.HeldOut {
			t.Fatalf("hash says held out but not marked: %s", it.Sample.RequestID)
		}
	}
	o := opts()
	o.HeldOut = false
	if _, r = Build(in, o); r.HeldOut != 0 || r.Train != 400 {
		t.Fatalf("switched off: %+v", r)
	}
}

func TestHeldOutSmallSets(t *testing.T) {
	mk := func(n int) []Candidate {
		var in []Candidate
		for i := 0; i < n; i++ {
			in = append(in, cand(i, fmt.Sprintf("unique question %d %d %d", i, i*5, i*11), fmt.Sprintf("unique answer %d %d", i, i*9), "", nil, "", i))
		}
		return in
	}
	if _, r := Build(mk(9), opts()); r.HeldOut != 0 || !strings.Contains(strings.Join(r.Warnings, " "), "nothing was held back") {
		t.Fatalf("under 10 examples nothing is held out: %+v", r)
	}
	if _, r := Build(mk(10), opts()); r.HeldOut < 1 {
		t.Fatalf("10 examples hold back at least one: %+v", r)
	}
}

func TestWarnings(t *testing.T) {
	_, r := Build(nil, opts())
	if r.Kept != 0 || len(r.Warnings) != 1 || !strings.Contains(r.Warnings[0], "Nothing is left") {
		t.Fatalf("%+v", r)
	}
	_, r = Build([]Candidate{cand(1, "one question here", "one answer here", "", nil, "", 1)}, opts())
	if !strings.Contains(strings.Join(r.Warnings, " "), "Fewer than 100") {
		t.Fatalf("%+v", r)
	}
}

func TestOrderOfInputDoesNotChangeTheResult(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	var in []Candidate
	for i := 0; i < 120; i++ {
		uc := []string{"a", "b", ""}[i%3]
		in = append(in, cand(i, fmt.Sprintf("question %d %d about topic %d", i, i*3, i%17), fmt.Sprintf("answer %d %d", i, i%11), uc, f(float64(i%10)/10), "", i%50))
	}
	o := opts()
	o.MaxItems = 60
	ids := func(items []Item) string {
		var s []string
		for _, it := range items {
			s = append(s, it.Sample.RequestID)
		}
		return strings.Join(s, ",")
	}
	first, _ := Build(in, o)
	for k := 0; k < 3; k++ {
		rng.Shuffle(len(in), func(i, j int) { in[i], in[j] = in[j], in[i] })
		again, _ := Build(in, o)
		if ids(first) != ids(again) {
			t.Fatal("the same samples must give the same dataset whatever order they arrive in")
		}
	}
}

func TestBuildIsFastOn20000Samples(t *testing.T) {
	if testing.Short() {
		t.Skip("speed check")
	}
	var in []Candidate
	for i := 0; i < 20000; i++ {
		in = append(in, cand(i, fmt.Sprintf("customer %d asks about order %d, shipping to zone %d and the refund policy for item %d", i, i*31, i%97, i%1013), fmt.Sprintf("answer for %d: your order %d will arrive soon, refund rules apply to item %d", i, i*31, i%1013), []string{"support", "sales", "qa", ""}[i%4], f(float64(i%100)/100), "", i%720))
	}
	start := time.Now()
	_, r := Build(in, Opts{MaxItems: 20000, Dedupe: true, NearDedupe: true, Similarity: 0.9, Balance: true, HeldOut: true})
	took := time.Since(start)
	t.Logf("20000 samples built in %v (kept %d, near-duplicates %d)", took, r.Kept, r.Removed[RemNearDuplicate])
	if took > 10*time.Second {
		t.Fatalf("too slow: %v", took)
	}
}
