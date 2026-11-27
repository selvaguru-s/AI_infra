package main

import (
	"encoding/json"
	"strings"
	"testing"
)

const hdr = "### EVALUATION REQUEST\nQuestion: [[mock:judge]] [[mock:words=5]] hello\n"

func TestJudgeReply(t *testing.T) {
	if _, ok := judgeReply("[[mock:judge]] hello"); ok {
		t.Fatal("a candidate call that only contains the directive is not a judge request")
	}
	if _, ok := judgeReply("### EVALUATION REQUEST\nno directive here"); ok {
		t.Fatal("no directive: answered like any chat")
	}
	r, ok := judgeReply(hdr)
	var out map[string]any
	if !ok || json.Unmarshal([]byte(r), &out) != nil || out["score"].(float64) < 0.5 || out["score"].(float64) > 0.99 {
		t.Fatalf("%q", r)
	}
	if _, has := out["verdict"]; has {
		t.Fatal("no verdict unless the prompt asks for one")
	}
	r2, _ := judgeReply(hdr)
	if r != r2 {
		t.Fatal("repeatable")
	}
	r3, _ := judgeReply(hdr + `Reply with {"score": .., "verdict": "win|tie|loss"}`)
	json.Unmarshal([]byte(r3), &out)
	if v, _ := out["verdict"].(string); v != "win" && v != "tie" && v != "loss" {
		t.Fatalf("verdict asked for: %q", r3)
	}
	r4, _ := judgeReply("### EVALUATION REQUEST\n[[mock:judge=0.75]]")
	json.Unmarshal([]byte(r4), &out)
	if out["score"].(float64) != 0.75 {
		t.Fatal(r4)
	}
	if r5, _ := judgeReply("### EVALUATION REQUEST\n[[mock:judge=bad]]"); json.Valid([]byte(r5)) {
		t.Fatal("bad is never JSON")
	}
	once, _ := judgeReply("### EVALUATION REQUEST\n[[mock:judge=badonce]]")
	if json.Valid([]byte(once)) {
		t.Fatal("badonce starts with garbage")
	}
	again, _ := judgeReply("### EVALUATION REQUEST\n[[mock:judge=badonce]]\nREPLY WITH JSON ONLY")
	if !json.Valid([]byte(again)) || !strings.Contains(again, "score") {
		t.Fatal("badonce succeeds on the retry marker:", again)
	}
}

func TestJudgeWeakScoresTheMarkedAnswerLow(t *testing.T) {
	hdr := "### EVALUATION REQUEST\nQUESTION: [[mock:judge=weak]] what?\nANSWER: "
	score := func(answer string) float64 {
		r, ok := judgeReply(hdr + answer)
		var out map[string]any
		if !ok || json.Unmarshal([]byte(r), &out) != nil {
			t.Fatalf("%q", r)
		}
		return out["score"].(float64)
	}
	if score("Mock reply to: what?") != 0.9 || score("Mock reply to: what? [weak]") != 0.3 {
		t.Fatal("a normal answer scores 0.9, an answer from the weak mock scores 0.3")
	}
}
