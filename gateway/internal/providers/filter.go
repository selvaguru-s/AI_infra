package providers

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
)

// Azure runs its own content filter on every call. It reports the outcome as `content_filter_results` (per answer choice) and
// `prompt_filter_results` (per prompt), each an object of categories: {"hate": {"filtered": true, "severity": "high"},
// "jailbreak": {"filtered": false, "detected": false}, ...}. When the PROMPT is blocked, Azure answers HTTP 400 with code
// "content_filter" and the same per-category object under error.innererror.content_filter_result.

// FilterCategories reads one category object and returns the categories that were filtered (blocked), each with its severity or
// "detected" (jailbreak, protected material have no severity). Categories that were only annotated (filtered:false) are left out.
func FilterCategories(raw json.RawMessage) map[string]string {
	var cats map[string]struct {
		Filtered bool   `json:"filtered"`
		Severity string `json:"severity"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &cats) != nil {
		return nil
	}
	var out map[string]string
	for name, c := range cats {
		if !c.Filtered {
			continue
		}
		if out == nil {
			out = map[string]string{}
		}
		if c.Severity != "" {
			out[name] = c.Severity
		} else {
			out[name] = "detected"
		}
	}
	return out
}

// NoteFilterBody looks at a 200 chat answer (a whole body or one stream chunk) and, when Azure filtered something, notes it for the
// request log. The common case costs one scan for two short byte strings: nothing is parsed unless a filter actually fired.
func NoteFilterBody(ctx context.Context, body []byte) {
	if !bytes.Contains(body, []byte(`"filtered":true`)) && !bytes.Contains(body, []byte(`"filtered": true`)) &&
		!bytes.Contains(body, []byte(`"finish_reason":"content_filter"`)) {
		return
	}
	var p struct {
		Prompt []struct {
			Results json.RawMessage `json:"content_filter_results"`
		} `json:"prompt_filter_results"`
		Choices []struct {
			FinishReason string          `json:"finish_reason"`
			Results      json.RawMessage `json:"content_filter_results"`
		} `json:"choices"`
	}
	if json.Unmarshal(body, &p) != nil {
		return
	}
	in, out := map[string]string{}, map[string]string{}
	for _, r := range p.Prompt {
		for k, v := range FilterCategories(r.Results) {
			in[k] = v
		}
	}
	cut := false
	for _, c := range p.Choices {
		cut = cut || c.FinishReason == "content_filter"
		for k, v := range FilterCategories(c.Results) {
			out[k] = v
		}
	}
	switch {
	case len(out) > 0 || cut:
		gwctx.NoteFilter(ctx, "output", out)
	case len(in) > 0:
		gwctx.NoteFilter(ctx, "input", in)
	}
}

// filterErrorCategories reads the categories of an Azure 400 content_filter body.
func filterErrorCategories(body []byte) map[string]string {
	var p struct {
		Error struct {
			Inner struct {
				Result json.RawMessage `json:"content_filter_result"`
			} `json:"innererror"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &p) != nil {
		return nil
	}
	return FilterCategories(p.Error.Inner.Result)
}

// FilterErrorCategories is filterErrorCategories for the adapters.
func FilterErrorCategories(body []byte) map[string]string { return filterErrorCategories(body) }
