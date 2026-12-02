package server

import (
	"errors"
	"time"

	"github.com/selva/ai-gateway/gateway/internal/guard"
	"github.com/selva/ai-gateway/gateway/internal/keystore"
	"github.com/selva/ai-gateway/gateway/internal/reqlog"
)

// Streaming hold-back (Phase 4, G12). With the project's "check streamed answers before showing them" switch on and at least one guardrail set to REFUSE
// that applies to answers, a stream is not forwarded as it arrives. Events wait in a queue, the text so far is checked, and an event is released only after a
// LATER check has passed too. That second look is what catches a pattern split across two windows: the check that finds "sk-abc|defgh" sees both halves
// while the first half is still held. When a check fails the queue is dropped, the caller gets one clear error event in their own format and the
// upstream request is closed (no more tokens are paid for).
//
// What it checks: the guardrails that are RULES (secrets and personal data patterns, the harmful-content phrases, dangerous tool calls, prompt leaks, images
// and links to strangers), in block mode. What it does not: the two model checks (names, toxicity) stay watched after the stream ends, because waiting for the
// sidecar in every window would stall the stream; a guardrail in mask mode cannot rewrite what is held and stays watched too. Only the first maxSecBody bytes of a
// stream are held and checked; beyond that the rest is passed on unchecked (and says so in the trace).
//
// Cost: the first words reach the caller about two windows late (a window is holdWindow bytes of events, or holdMaxWait, whichever comes first).
const (
	holdWindow  = 512                    // bytes of events between two checks
	holdMaxWait = 250 * time.Millisecond // a slow stream is checked at least this often (when the next event arrives)
	holdCutCode = "blocked_by_security_policy"
)

var errHeldCut = errors.New("stream cut by the security policy")

type streamHold struct {
	api      string // the guard name of the caller's format
	now      func() time.Time
	rules    guard.Modes          // block-mode rule guardrails on answers
	harm     bool                 // the harmful-content phrases are in block mode on answers
	agent    guard.Modes          // block-mode agent guardrails
	topics   []keystore.TopicRule // the topic rules that refuse; a "replace" rule cannot rewrite a held stream and only watches
	ac       guard.AgentContext
	queue    [][]byte // events not yet sent
	prev     int      // how many events at the front of the queue were already covered by a check
	all      []byte   // everything seen so far (sent and held), what a check reads
	since    int      // bytes added since the last check
	last     time.Time
	off      bool // checking stopped (the stream was longer than we hold): everything now passes
	cut      bool
	checks   int
	verdicts []reqlog.Verdict // what the cutting check found
}

// newStreamHold returns nil when this request should not be held: no policy, the switch is off, or no guardrail would refuse.
func newStreamHold(key *keystore.KeyInfo, rec *reqlog.Record, kind string, now func() time.Time) *streamHold {
	if key == nil || key.Security == nil || !key.Security.HoldBack {
		return nil
	}
	api := guardAPI(kind)
	if api == "" {
		return nil
	}
	h := &streamHold{api: api, now: now, last: now()}
	for id, mode := range guard.ModesFor(key.Security, guard.Out) {
		if mode == keystore.ModeBlock {
			if h.rules == nil {
				h.rules = guard.Modes{}
			}
			h.rules[id] = mode
		}
	}
	if g, ok := guard.HarmPolicy(key.Security, guard.Out); ok && g.Mode == keystore.ModeBlock {
		h.harm = true
	}
	for id, mode := range guard.AgentModes(key.Security) {
		if mode == keystore.ModeBlock {
			if h.agent == nil {
				h.agent = guard.Modes{}
			}
			h.agent[id] = mode
		}
	}
	for _, r := range guard.TopicRulesFor(key.Security, guard.Out) {
		if r.Action == "block" {
			h.topics = append(h.topics, r)
		}
	}
	if len(h.rules) == 0 && !h.harm && len(h.agent) == 0 && len(h.topics) == 0 {
		return nil
	}
	if rec != nil {
		h.ac = guard.AgentContext{System: rec.AgentSystem, Hosts: rec.AgentHosts}.WithTools(key.Security)
	}
	return h
}

// add queues one event and runs a check when a window is full or the stream is slow.
func (h *streamHold) add(s *sseWriter, buf []byte) error {
	if h.off { // checking is over (a longer stream, or the end): events go straight out, including the final error event after a cut
		return s.write(buf)
	}
	if h.cut {
		return errHeldCut
	}
	h.queue = append(h.queue, buf)
	h.all = append(h.all, buf...)
	h.since += len(buf)
	if len(h.all) > maxSecBody { // too long to keep checking: release what is held and let the rest through
		h.off = true
		return h.release(s, len(h.queue))
	}
	if h.since >= holdWindow || h.now().Sub(h.last) >= holdMaxWait {
		return h.step(s, false)
	}
	return nil
}

// step checks everything so far. If it passes, the events covered by the PREVIOUS check are sent (or all of them at the end).
func (h *streamHold) step(s *sseWriter, final bool) error {
	h.since, h.last = 0, h.now()
	h.checks++
	if vs := h.check(); len(vs) > 0 {
		h.cut, h.verdicts = true, vs
		h.queue = nil
		return errHeldCut
	}
	n := h.prev
	if final {
		n = len(h.queue)
	}
	if err := h.release(s, n); err != nil {
		return err
	}
	h.prev = len(h.queue)
	return nil
}

func (h *streamHold) release(s *sseWriter, n int) error {
	for _, b := range h.queue[:n] {
		if err := s.write(b); err != nil {
			return err
		}
	}
	h.queue = h.queue[n:]
	if h.prev > n {
		h.prev -= n
	} else {
		h.prev = 0
	}
	return nil
}

// finish runs the last check and sends what is left. It reports whether the stream was cut.
func (h *streamHold) finish(s *sseWriter) bool {
	if !h.cut && !h.off && len(h.queue) > 0 {
		_ = h.step(s, true) // sets h.cut when the last window fails
	}
	h.off = true // the error event, if any, and anything after it is written directly
	return h.cut
}

// check runs the rule guardrails on the whole stream so far and returns the findings that ask for a refusal.
func (h *streamHold) check() []reqlog.Verdict {
	var vs []reqlog.Verdict
	text := guard.AnswerText(h.api, true, h.all)
	if len(h.rules) > 0 && text != "" {
		run := guard.NewRun(h.rules, guard.Out)
		run.Text(text)
		vs = append(vs, run.Verdicts(0)...)
	}
	if h.harm && text != "" {
		vs = append(vs, guard.HarmRuleVerdicts([]string{text}, guard.Block, guard.Out)...)
	}
	if len(h.agent) > 0 {
		vs = append(vs, guard.CheckAgentHeld(h.api, h.all, h.ac, h.agent)...)
	}
	if len(h.topics) > 0 && text != "" {
		vs = append(vs, guard.TopicVerdicts(h.topics, guard.Out, []string{text})...)
	}
	return keepBlocks(vs)
}

func keepBlocks(vs []reqlog.Verdict) []reqlog.Verdict {
	out := vs[:0]
	for _, v := range vs {
		if v.Action == guard.Block {
			out = append(out, v)
		}
	}
	return out
}

// message is what the caller reads in the error event. It names the kind of finding, never what was found.
func (h *streamHold) message() string {
	return "The answer was stopped by your organization's security policy because it contains " + guard.Summary(h.verdicts, guard.Block) + "."
}

// note says, for the trace, whether the whole stream was checked.
func (h *streamHold) note() string {
	if h.off && len(h.all) > maxSecBody {
		return "stream longer than the held window"
	}
	return ""
}
