package training

import (
	"context"
	"encoding/json"
	"strings"
	"sync"

	"github.com/selva/ai-gateway/gateway/internal/evals"
)

// Rewriting weak answers with a teacher model (Phase 5, F6). The customer confirmed a teacher, a budget cap and an estimate; this runs the calls through the gateway as the
// project's key (billed and logged like any traffic) and never lets the cost pass the cap by more than the one call that was already running.

// RelabelReport is what the health report says about a rewrite.
type RelabelReport struct {
	Model          string  `json:"model"`
	CapUSD         float64 `json:"cap_usd"`
	EstimateUSD    float64 `json:"estimate_usd"`
	CostUSD        float64 `json:"cost_usd"` // what the customer was charged: the provider's cost plus the platform markup
	Weak           int     `json:"weak"`     // answers that were sent to the teacher
	Rewritten      int     `json:"rewritten"`
	Failed         int     `json:"failed"`                    // the teacher gave no usable answer: the example is left out
	SkippedBudget  int     `json:"skipped_budget"`            // never sent: the cap (or the credit) ran out first: the example is left out
	StoppedBecause string  `json:"stopped_because,omitempty"` // "budget" or "credit"
}

// Teacher is one rewrite job.
type Teacher struct {
	Gateway     evals.Gateway
	Secret      string // the project's system key
	Model       string
	BuildID     string  // the tag relabel=<build id> on every call
	MarkupPct   float64 // the org's markup: the cap is compared with what the customer pays, not with the provider's cost
	CapUSD      float64
	EstimateUSD float64
	Workers     int // calls at the same time (default 4); the first call always runs alone, so the cap is never judged without knowing what a call costs
	MaxTokens   int // the longest rewritten answer (default 1024)
}

// Rewrite sends every Weak item to the teacher and returns the items to write: the ones that were not weak as they are, the weak ones with the teacher's answer, and no
// weak item that could not be rewritten. Order is kept.
func (t Teacher) Rewrite(ctx context.Context, items []Item) ([]Item, RelabelReport) {
	rep := RelabelReport{Model: t.Model, CapUSD: t.CapUSD, EstimateUSD: t.EstimateUSD}
	var weak []int
	for i, it := range items {
		if it.Weak {
			weak = append(weak, i)
		}
	}
	rep.Weak = len(weak)
	if len(weak) == 0 {
		return items, rep
	}
	workers, maxTok := t.Workers, t.MaxTokens
	if workers <= 0 {
		workers = 4
	}
	if maxTok <= 0 {
		maxTok = 1024
	}
	type outcome struct {
		answer    string
		attempted bool
	}
	out := make([]outcome, len(items))
	var mu sync.Mutex
	var spent, inflight, maxCall float64
	stopped := ""

	// reserve takes room for one more call: what is spent and in flight plus the dearest call seen so far must stay within the cap
	reserve := func() (float64, bool) {
		mu.Lock()
		defer mu.Unlock()
		if stopped != "" {
			return 0, false
		}
		if spent+inflight+maxCall > t.CapUSD {
			stopped = "budget"
			return 0, false
		}
		inflight += maxCall
		return maxCall, true
	}
	one := func(i int) {
		held, ok := reserve()
		if !ok {
			return
		}
		msgs, _ := json.Marshal(items[i].Sample.Messages)
		reply := t.Gateway.Chat(ctx, t.Secret, t.BuildID, t.Model, msgs, maxTok)
		billed := reply.CostUSD * (1 + t.MarkupPct/100)
		mu.Lock()
		inflight -= held
		spent += billed
		if billed > maxCall {
			maxCall = billed
		}
		if reply.Fatal && stopped == "" { // no credit, or the key is refused: every further call would fail too
			stopped = "credit"
			if reply.Status != 402 {
				stopped = "key"
			}
		}
		mu.Unlock()
		out[i].attempted = true
		if reply.Err == "" {
			if a := strings.TrimSpace(reply.Answer); a != "" {
				out[i].answer = a
			}
		}
	}
	// the first call runs alone: until one has been paid for, the cap cannot be judged
	one(weak[0])
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				if ctx.Err() == nil {
					one(i)
				}
			}
		}()
	}
	for _, i := range weak[1:] {
		jobs <- i
	}
	close(jobs)
	wg.Wait()

	kept := make([]Item, 0, len(items))
	for i, it := range items {
		if !it.Weak {
			kept = append(kept, it)
			continue
		}
		switch {
		case out[i].answer != "":
			it.Rewritten, it.RewrittenBy = out[i].answer, t.Model
			kept = append(kept, it)
			rep.Rewritten++
		case out[i].attempted:
			rep.Failed++
		default:
			rep.SkippedBudget++
		}
	}
	rep.CostUSD = spent
	rep.StoppedBecause = stopped
	return kept, rep
}
