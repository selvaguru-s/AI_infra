// Package prompts resolves and renders stored prompts (module 3.7b). A chat request may name a prompt:
//
//	{"prompt": {"id": "support-reply", "label": "production" | "version": 3, "variables": {"customer": "Acme"}}, "messages": [...]}
//
// or send the header "x-gateway-prompt: support-reply@production" (label) / "support-reply@3" (version), with the variables in a top-level
// "prompt_variables" object. The gateway looks the
// version up (Supabase with the service key; Redis caches it), fills the {{variables}}, puts the template messages in front of
// the request's own messages, and applies the version's default model and parameters unless the request sets them itself.
package prompts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

var (
	ErrNotFound    = errors.New("prompt not found")
	ErrUnavailable = errors.New("prompt store unavailable")
)

// DefaultLabel is used when a reference names neither a label nor a version.
const DefaultLabel = "production"

var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,62}$`)

// Ref names one prompt version: a slug plus a label OR a version number.
type Ref struct {
	Slug    string
	Label   string
	Version int // > 0 = this exact version
}

func (r Ref) tag() string {
	if r.Version > 0 {
		return "v" + strconv.Itoa(r.Version)
	}
	return "l:" + r.Label
}

// Version is one stored, immutable version.
type Version struct {
	PromptID     string          `json:"prompt_id"`
	Version      int             `json:"version"`
	Messages     []Message       `json:"messages"`
	DefaultModel string          `json:"default_model"`
	Params       json.RawMessage `json:"params"`
}

type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// Store reads prompts from Supabase. Versions are immutable, so a version number may be cached for a long time; a label moves, so
// its cache entry is short (LabelTTL = how long a promotion can take to show up).
type Store struct {
	URL, ServiceKey string
	HC              *http.Client
	RDB             *redis.Client // nil = no cache
	LabelTTL        time.Duration // default 30 s
	VersionTTL      time.Duration // default 10 min
}

func (s *Store) ttl(ref Ref) time.Duration {
	if ref.Version > 0 {
		if s.VersionTTL > 0 {
			return s.VersionTTL
		}
		return 10 * time.Minute
	}
	if s.LabelTTL > 0 {
		return s.LabelTTL
	}
	return 30 * time.Second
}

func cacheKey(org, project string, ref Ref) string {
	return "gw:prompt:" + org + ":" + project + ":" + ref.Slug + ":" + ref.tag()
}

// Resolve finds the version a reference points to in this org and project.
func (s *Store) Resolve(ctx context.Context, org, project string, ref Ref) (*Version, error) {
	if !slugRe.MatchString(ref.Slug) || (ref.Version == 0 && !slugRe.MatchString(ref.Label)) {
		return nil, ErrNotFound
	}
	ck := cacheKey(org, project, ref)
	if s.RDB != nil {
		if b, err := s.RDB.Get(ctx, ck).Bytes(); err == nil {
			if string(b) == "null" {
				return nil, ErrNotFound
			}
			var v Version
			if json.Unmarshal(b, &v) == nil {
				return &v, nil
			}
		}
	}
	v, err := s.fetch(ctx, org, project, ref)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, err
	}
	if s.RDB != nil {
		b, ttl := []byte("null"), 5*time.Second // a missing prompt is remembered briefly so a typo cannot hammer the database
		if v != nil {
			b, ttl = mustJSON(v), s.ttl(ref)
		}
		_ = s.RDB.Set(ctx, ck, b, ttl).Err()
	}
	if v == nil {
		return nil, ErrNotFound
	}
	return v, nil
}

func mustJSON(v any) []byte { b, _ := json.Marshal(v); return b }

func (s *Store) fetch(ctx context.Context, org, project string, ref Ref) (*Version, error) {
	var ps []struct {
		ID string `json:"id"`
	}
	if err := s.get(ctx, "prompts?select=id&org_id=eq."+org+"&project_id=eq."+project+"&slug=eq."+url.QueryEscape(ref.Slug), &ps); err != nil {
		return nil, err
	}
	if len(ps) == 0 {
		return nil, ErrNotFound
	}
	pid := ps[0].ID
	const cols = "version,messages,default_model,params"
	var vs []Version
	if ref.Version > 0 {
		if err := s.get(ctx, "prompt_versions?select="+cols+"&prompt_id=eq."+pid+"&version=eq."+strconv.Itoa(ref.Version), &vs); err != nil {
			return nil, err
		}
	} else {
		var ls []struct {
			V Version `json:"prompt_versions"`
		}
		if err := s.get(ctx, "prompt_labels?select=prompt_versions("+cols+")&prompt_id=eq."+pid+"&label=eq."+url.QueryEscape(ref.Label), &ls); err != nil {
			return nil, err
		}
		for _, l := range ls {
			vs = append(vs, l.V)
		}
	}
	if len(vs) == 0 {
		return nil, ErrNotFound
	}
	vs[0].PromptID = pid
	return &vs[0], nil
}

func (s *Store) get(ctx context.Context, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(s.URL, "/")+"/rest/v1/"+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("apikey", s.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+s.ServiceKey)
	hc := s.HC
	if hc == nil {
		hc = &http.Client{Timeout: 4 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnavailable, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("%w: %d %.120s", ErrUnavailable, resp.StatusCode, raw)
	}
	return json.Unmarshal(raw, out)
}

// ---------------------------------------------------------------- reading a reference from a request

// ParseHeader reads "slug", "slug@label" or "slug@3" (a number is a version).
func ParseHeader(h string) (Ref, bool) {
	h = strings.TrimSpace(h)
	if h == "" {
		return Ref{}, false
	}
	slug, rest, _ := strings.Cut(h, "@")
	ref := Ref{Slug: slug, Label: DefaultLabel}
	if rest != "" {
		if n, err := strconv.Atoi(rest); err == nil && n > 0 {
			ref.Version = n
		} else {
			ref.Label = rest
		}
	}
	return ref, true
}

// RequestError is a problem with the caller's prompt reference or variables (HTTP 400).
type RequestError struct{ Msg string }

func (e *RequestError) Error() string { return e.Msg }

// Reference finds the prompt reference in a chat body (the "prompt" object wins over the header) and the variables.
// ok is false when the request does not use a stored prompt.
func Reference(body []byte, header string) (ref Ref, vars map[string]any, ok bool, err error) {
	var raw map[string]json.RawMessage
	if json.Unmarshal(body, &raw) != nil {
		return Ref{}, nil, false, nil // not our job to report broken JSON
	}
	if p, has := raw["prompt"]; has {
		var o struct {
			ID        string         `json:"id"`
			Label     string         `json:"label"`
			Version   *int           `json:"version"`
			Variables map[string]any `json:"variables"`
		}
		if json.Unmarshal(p, &o) != nil || o.ID == "" {
			return Ref{}, nil, false, &RequestError{"'prompt' must be an object like {\"id\": \"my-prompt\", \"label\": \"production\", \"variables\": {...}}."}
		}
		ref = Ref{Slug: o.ID, Label: o.Label}
		if o.Version != nil {
			if *o.Version < 1 || o.Label != "" {
				return Ref{}, nil, false, &RequestError{"'prompt' takes a label or a version number (1 or more), not both."}
			}
			ref.Version = *o.Version
		} else if ref.Label == "" {
			ref.Label = DefaultLabel
		}
		return ref, o.Variables, true, nil
	}
	if r, has := ParseHeader(header); has {
		var vars map[string]any // header form: variables travel in the optional top-level "prompt_variables" object
		if pv, ok := raw["prompt_variables"]; ok && json.Unmarshal(pv, &vars) != nil {
			return Ref{}, nil, false, &RequestError{"'prompt_variables' must be an object of name: value pairs."}
		}
		return r, vars, true, nil
	}
	return Ref{}, nil, false, nil
}

// ---------------------------------------------------------------- rendering

var placeholder = regexp.MustCompile(`\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}`)

// Fill replaces {{name}} in text. Values are inserted as-is and are NOT expanded again. Missing names are returned sorted.
func Fill(text string, vars map[string]string) (string, []string) {
	var missing []string
	out := placeholder.ReplaceAllStringFunc(text, func(m string) string {
		name := placeholder.FindStringSubmatch(m)[1]
		v, ok := vars[name]
		if !ok {
			missing = append(missing, name)
			return m
		}
		return v
	})
	return out, missing
}

func stringify(vars map[string]any) (map[string]string, error) {
	out := make(map[string]string, len(vars))
	for k, v := range vars {
		switch x := v.(type) {
		case string:
			out[k] = x
		case float64:
			out[k] = strconv.FormatFloat(x, 'f', -1, 64)
		case bool:
			out[k] = strconv.FormatBool(x)
		default:
			return nil, &RequestError{fmt.Sprintf("Prompt variable '%s' must be text, a number or true/false.", k)}
		}
	}
	return out, nil
}

var overridable = []string{"temperature", "top_p", "stop", "seed"}

// Apply renders a version into the chat body: template messages first (variables filled in), then the request's own messages; the
// "prompt" field is removed; model and default parameters are used only where the request does not set them.
func Apply(body []byte, v *Version, vars map[string]any) ([]byte, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, &RequestError{"Request body must be a JSON object."}
	}
	sv, err := stringify(vars)
	if err != nil {
		return nil, err
	}
	miss := map[string]bool{}
	msgs := make([]Message, 0, len(v.Messages))
	for _, m := range v.Messages {
		c, missing := Fill(m.Content, sv)
		for _, n := range missing {
			miss[n] = true
		}
		msgs = append(msgs, Message{Role: m.Role, Content: c})
	}
	if len(miss) > 0 {
		names := make([]string, 0, len(miss))
		for n := range miss {
			names = append(names, n)
		}
		sort.Strings(names)
		return nil, &RequestError{"Missing prompt variable(s): " + strings.Join(names, ", ") + "."}
	}
	all := make([]json.RawMessage, 0, len(msgs))
	for _, m := range msgs {
		all = append(all, mustJSON(m))
	}
	if own, has := raw["messages"]; has {
		var rest []json.RawMessage
		if json.Unmarshal(own, &rest) != nil {
			return nil, &RequestError{"'messages' must be a list."}
		}
		all = append(all, rest...)
	}
	raw["messages"] = mustJSON(all)
	delete(raw, "prompt")
	delete(raw, "prompt_variables")

	if m, has := raw["model"]; !has || string(bytes.TrimSpace(m)) == `""` || string(bytes.TrimSpace(m)) == "null" {
		if v.DefaultModel == "" {
			return nil, &RequestError{"This prompt version has no default model: send 'model' in the request."}
		}
		raw["model"] = mustJSON(v.DefaultModel)
	}
	var params map[string]json.RawMessage
	if len(v.Params) > 0 {
		_ = json.Unmarshal(v.Params, &params)
	}
	for _, k := range overridable {
		if pv, has := params[k]; has {
			if _, set := raw[k]; !set {
				raw[k] = pv
			}
		}
	}
	if pv, has := params["max_tokens"]; has {
		_, a := raw["max_tokens"]
		_, b := raw["max_completion_tokens"]
		if !a && !b {
			raw["max_tokens"] = pv
		}
	}
	return json.Marshal(raw)
}
