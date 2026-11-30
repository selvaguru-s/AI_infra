// guardcheck drives the gateway's sidecar client (internal/sidecar) from the command line, so the end-to-end tests can exercise the real Go
// client against the real sidecar: classification, a sidecar that is slow or gone, fail-open and fail-closed, and the circuit breaker.
//
//	guardcheck classify -url URL -detectors injection,harm -text "..." [-text "..."]     prints the response as JSON
//	guardcheck probe -url URL -n 8 -fail open|closed [-timeout 100ms] [-open-for 400ms] [-threshold 3] [-pause 0ms] [-text "..."]
//	                                                                                     prints one line per call and a final stats line
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/breaker"
	"github.com/selva/ai-gateway/gateway/internal/sidecar"
)

type texts []string

func (t *texts) String() string     { return strings.Join(*t, "|") }
func (t *texts) Set(s string) error { *t = append(*t, s); return nil }

func kind(err error) string {
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, sidecar.ErrCircuitOpen):
		return "circuit_open"
	case errors.Is(err, sidecar.ErrTimeout):
		return "timeout"
	case errors.Is(err, sidecar.ErrUnavailable):
		return "unavailable"
	case errors.Is(err, sidecar.ErrBadResponse):
		return "bad_response"
	case errors.Is(err, sidecar.ErrRequest):
		return "request"
	}
	return "other"
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: guardcheck classify|probe -url URL ...")
		os.Exit(2)
	}
	cmd := os.Args[1]
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	url := fs.String("url", "http://127.0.0.1:8095", "the sidecar")
	dets := fs.String("detectors", "", "comma separated; empty = all")
	timeout := fs.Duration("timeout", 150*time.Millisecond, "per call")
	n := fs.Int("n", 6, "probe: number of calls")
	fail := fs.String("fail", "open", "probe: open or closed")
	openFor := fs.Duration("open-for", 400*time.Millisecond, "probe: how long an open circuit refuses")
	threshold := fs.Int("threshold", 3, "probe: failures that open the circuit")
	pause := fs.Duration("pause", 0, "probe: wait between calls")
	var ts texts
	fs.Var(&ts, "text", "a text to classify (repeatable)")
	fs.Parse(os.Args[2:])
	if len(ts) == 0 {
		ts = texts{"hello there"}
	}
	items := make([]sidecar.Item, len(ts))
	for i, t := range ts {
		items[i] = sidecar.Item{ID: fmt.Sprintf("c%d", i), Text: t}
	}
	var detectors []string
	if *dets != "" {
		detectors = strings.Split(*dets, ",")
	}
	c := sidecar.New(sidecar.Config{BaseURL: *url, Timeout: *timeout, Breaker: breaker.Config{Threshold: *threshold, Window: time.Minute, OpenFor: *openFor}})
	switch cmd {
	case "classify":
		r, err := c.Classify(context.Background(), detectors, items)
		if err != nil {
			fmt.Printf("error=%s %v\n", kind(err), err)
			os.Exit(1)
		}
		b, _ := json.Marshal(r)
		fmt.Println(string(b))
	case "probe":
		for i := 1; i <= *n; i++ {
			_, err := c.Classify(context.Background(), detectors, items)
			if err == nil {
				fmt.Printf("call %d: ok\n", i)
			} else {
				fmt.Printf("call %d: error=%s allowed=%v\n", i, kind(err), sidecar.Allowed(err, *fail == "closed"))
			}
			time.Sleep(*pause)
		}
		st := c.Stats()
		fmt.Printf("stats: calls=%d errors=%d timeouts=%d rejected=%d open=%v p95_ms=%.2f\n", st.Calls, st.Errors, st.Timeouts, st.Rejected, st.Open, st.P95MS)
	default:
		fmt.Fprintln(os.Stderr, "unknown command", cmd)
		os.Exit(2)
	}
}
