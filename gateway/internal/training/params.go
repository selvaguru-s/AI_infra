package training

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"time"
)

// Params is what a customer asked for when they pressed "Build training dataset" (dataset_builds.params). The worker trusts nothing in it:
// unknown keys, bad ranges and odd characters are refused, and every value reaches ClickHouse as a typed query parameter.
type Params struct {
	Range         string // 24h | 7d | 30d | 90d | custom
	From, To      string // yyyy-mm-dd, custom range only
	Model         string
	UseCase       string
	API           string // chat | messages | responses | ""
	MinScore      *float64
	RequireScore  bool
	DropThumbDown bool
	OnlyThumbUp   bool
	Dedupe        bool
	NearDedupe    bool
	Similarity    float64
	Balance       bool
	HeldOut       bool
	MaxItems      int
}

// MaxBuildItems is the most examples one build writes.
const MaxBuildItems = 20_000

var (
	dateRE  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	tokenRE = regexp.MustCompile(`^[A-Za-z0-9_.\-:/ ]{1,100}$`)
)

type rawParams struct {
	Range         *string  `json:"range"`
	From          *string  `json:"from"`
	To            *string  `json:"to"`
	Model         *string  `json:"model"`
	UseCase       *string  `json:"use_case"`
	API           *string  `json:"api"`
	MinScore      *float64 `json:"min_score"`
	RequireScore  *bool    `json:"require_score"`
	DropThumbDown *bool    `json:"drop_thumbs_down"`
	OnlyThumbUp   *bool    `json:"only_thumbs_up"`
	Dedupe        *bool    `json:"dedupe"`
	NearDedupe    *bool    `json:"near_dedupe"`
	Similarity    *float64 `json:"similarity"`
	Balance       *bool    `json:"balance"`
	HeldOut       *bool    `json:"held_out"`
	MaxItems      *int     `json:"max_items"`
}

// ParseParams validates the JSON and fills the defaults: last 30 days, drop thumbs-down, remove duplicates and near-duplicates (0.9),
// balance use cases, hold back 10%, at most 5,000 examples.
func ParseParams(raw []byte) (Params, error) {
	var r rawParams
	if len(bytes.TrimSpace(raw)) > 0 {
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&r); err != nil {
			return Params{}, fmt.Errorf("the build settings are not valid: %v", err)
		}
	}
	str := func(p *string, def string) string {
		if p == nil {
			return def
		}
		return *p
	}
	flag := func(p *bool, def bool) bool {
		if p == nil {
			return def
		}
		return *p
	}
	p := Params{
		Range: str(r.Range, "30d"), From: str(r.From, ""), To: str(r.To, ""), Model: str(r.Model, ""), UseCase: str(r.UseCase, ""), API: str(r.API, ""),
		MinScore: r.MinScore, RequireScore: flag(r.RequireScore, false), DropThumbDown: flag(r.DropThumbDown, true), OnlyThumbUp: flag(r.OnlyThumbUp, false),
		Dedupe: flag(r.Dedupe, true), NearDedupe: flag(r.NearDedupe, true), Balance: flag(r.Balance, true), HeldOut: flag(r.HeldOut, true), Similarity: 0.9, MaxItems: 5000,
	}
	if r.Similarity != nil {
		p.Similarity = *r.Similarity
	}
	if r.MaxItems != nil {
		p.MaxItems = *r.MaxItems
	}
	switch p.Range {
	case "24h", "7d", "30d", "90d":
	case "custom":
		if (p.From != "" && !validDate(p.From)) || (p.To != "" && !validDate(p.To)) {
			return Params{}, fmt.Errorf("the dates must look like 2026-11-26")
		}
	default:
		return Params{}, fmt.Errorf("the time range must be 24h, 7d, 30d, 90d or custom")
	}
	if (p.Model != "" && !tokenRE.MatchString(p.Model)) || (p.UseCase != "" && !tokenRE.MatchString(p.UseCase)) {
		return Params{}, fmt.Errorf("the model and use case may only contain letters, digits and _ . - : /")
	}
	if p.API != "" && p.API != "chat" && p.API != "messages" && p.API != "responses" {
		return Params{}, fmt.Errorf("the format must be chat, messages or responses")
	}
	if p.MinScore != nil && (*p.MinScore < 0 || *p.MinScore > 1) {
		return Params{}, fmt.Errorf("the minimum score must be between 0 and 1")
	}
	if p.Similarity < 0.5 || p.Similarity > 1 {
		return Params{}, fmt.Errorf("the near-duplicate similarity must be between 0.5 and 1")
	}
	if p.MaxItems < 1 || p.MaxItems > MaxBuildItems {
		return Params{}, fmt.Errorf("the number of examples must be between 1 and %d", MaxBuildItems)
	}
	if p.DropThumbDown && p.OnlyThumbUp {
		p.DropThumbDown = false // "only thumbs up" already excludes every thumbs-down
	}
	return p, nil
}

func validDate(s string) bool {
	if !dateRE.MatchString(s) {
		return false
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

// Opts converts the request into the builder's options.
func (p Params) Opts() Opts {
	return Opts{MaxItems: p.MaxItems, MinScore: p.MinScore, RequireScore: p.RequireScore, DropThumbsDown: p.DropThumbDown, OnlyThumbsUp: p.OnlyThumbUp,
		Dedupe: p.Dedupe, NearDedupe: p.NearDedupe, Similarity: p.Similarity, Balance: p.Balance, HeldOut: p.HeldOut}
}

// Window is the time window of the request as [from, to). to is zero for "until now".
func (p Params) Window(now time.Time) (from, to time.Time) {
	day := 24 * time.Hour
	switch p.Range {
	case "24h":
		return now.Add(-day), time.Time{}
	case "7d":
		return now.Add(-7 * day), time.Time{}
	case "90d":
		return now.Add(-90 * day), time.Time{}
	case "custom":
		from = now.Add(-30 * day)
		if p.From != "" {
			from, _ = time.Parse("2006-01-02", p.From)
		}
		if p.To != "" {
			t, _ := time.Parse("2006-01-02", p.To)
			to = t.Add(day) // up to the end of the chosen day
		}
		return from, to
	}
	return now.Add(-30 * day), time.Time{}
}
