package judge

import (
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Verdict is the judge's parsed reply.
type Verdict struct {
	Score   float64
	Reason  string
	Verdict string // win | tie | loss ("" when not asked for)
}

// Parse reads the judge's reply. It is strict about the content (a score in 0..1; a verdict when one was asked for) but tolerant
// about the wrapping: models often add a code fence or a sentence around the JSON, so the first {...} object is taken.
func Parse(reply string, wantVerdict bool) (Verdict, error) {
	obj, ok := firstObject(reply)
	if !ok {
		return Verdict{}, errors.New("no JSON object in the reply")
	}
	var raw struct {
		Score   json.RawMessage `json:"score"`
		Reason  json.RawMessage `json:"reason"`
		Verdict json.RawMessage `json:"verdict"`
	}
	if err := json.Unmarshal([]byte(obj), &raw); err != nil {
		return Verdict{}, errors.New("the JSON could not be read")
	}
	var v Verdict
	score, err := number(raw.Score)
	if err != nil {
		return Verdict{}, fmt.Errorf("score: %w", err)
	}
	if score < 0 || score > 1 {
		return Verdict{}, fmt.Errorf("score %v is outside 0..1", score)
	}
	v.Score = score
	var reason string
	if len(raw.Reason) > 0 && json.Unmarshal(raw.Reason, &reason) == nil {
		v.Reason = strings.TrimSpace(reason)
	}
	if wantVerdict {
		var verdict string
		if json.Unmarshal(raw.Verdict, &verdict) != nil {
			return Verdict{}, errors.New("verdict is missing")
		}
		verdict = strings.ToLower(strings.TrimSpace(verdict))
		if verdict != "win" && verdict != "tie" && verdict != "loss" {
			return Verdict{}, fmt.Errorf("verdict %q is not win, tie or loss", verdict)
		}
		v.Verdict = verdict
	}
	return v, nil
}

// number reads a JSON number, or a string holding one ("0.8"): both appear in practice.
func number(raw json.RawMessage) (float64, error) {
	if len(raw) == 0 || strings.TrimSpace(string(raw)) == "null" {
		return 0, errors.New("missing")
	}
	var f float64
	if json.Unmarshal(raw, &f) == nil {
		return f, nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if f, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err == nil {
			return f, nil
		}
	}
	return 0, errors.New("not a number")
}

// firstObject returns the first balanced {...} in s (braces inside JSON strings are respected).
func firstObject(s string) (string, bool) {
	start := strings.IndexByte(s, '{')
	for start >= 0 && start < len(s) {
		depth, inStr, esc := 0, false, false
		for i := start; i < len(s); i++ {
			c := s[i]
			switch {
			case esc:
				esc = false
			case inStr && c == '\\':
				esc = true
			case c == '"':
				inStr = !inStr
			case inStr:
			case c == '{':
				depth++
			case c == '}':
				depth--
				if depth == 0 {
					return s[start : i+1], true
				}
			}
		}
		next := strings.IndexByte(s[start+1:], '{') // an unbalanced start: try the next brace
		if next < 0 {
			break
		}
		start += 1 + next
	}
	return "", false
}
