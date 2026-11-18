package keystore

import (
	"encoding/json"
	"sort"
)

// Model selection configuration (module 3.3a), loaded with the key so a request needs no extra lookup. It is applied by
// the resolver (3.3b/3.3c). Changes made in the dashboard reach the gateway when the cached key is refreshed
// (KEY_CACHE_TTL_SECONDS, default 60 s).

// Profile is an agent profile (public.model_profiles).
type Profile struct {
	ID         string          `json:"id"`
	ProjectID  *string         `json:"project_id"`
	Name       string          `json:"name"`
	Mode       string          `json:"mode"` // default | specific | auto
	FixedModel string          `json:"fixed_model"`
	Goal       string          `json:"goal"` // cost | balanced | quality | speed
	Limits     json.RawMessage `json:"limits"`
	Fallbacks  []string        `json:"fallbacks"`
	Locked     bool            `json:"locked"`
	Cascade    json.RawMessage `json:"cascade"` // module 3.14a: {"model": cheap model, "checks": [...]}; {} = off
}

// Rule is an override rule (public.model_rules).
type Rule struct {
	ID       string `json:"id"`
	Scope    string `json:"scope"` // org | project | agent | key
	ScopeID  string `json:"scope_id"`
	Pattern  string `json:"pattern"`
	Action   string `json:"action"` // model | default | auto
	Target   string `json:"target"`
	Goal     string `json:"goal"`
	Priority int    `json:"priority"`
	Enabled  bool   `json:"enabled"`
	SplitPct int    `json:"split_pct"` // module 3.14b: 1-99 = a canary share of the matching requests; 0 or 100 = all of them
}

// Selection is everything the resolver needs for one key.
type Selection struct {
	OrgDefault       string    `json:"org_default,omitempty"`
	ProjectDefault   string    `json:"project_default,omitempty"`
	UnknownToDefault bool      `json:"unknown_to_default,omitempty"`
	ProfileID        string    `json:"profile_id,omitempty"` // the agent attached to this key ("" = none)
	Profiles         []Profile `json:"profiles,omitempty"`   // agents this key's project may use (by name: X-Agent, "@name")
	Rules            []Rule    `json:"rules,omitempty"`      // enabled rules that can apply to this key, lowest priority first
}

// Profile looks an agent up by id.
func (s Selection) Profile(id string) *Profile {
	for i := range s.Profiles {
		if s.Profiles[i].ID == id {
			return &s.Profiles[i]
		}
	}
	return nil
}

// ProfileByName looks an agent up by name (X-Agent header, "@name" model string).
func (s Selection) ProfileByName(name string) *Profile {
	for i := range s.Profiles {
		if s.Profiles[i].Name == name {
			return &s.Profiles[i]
		}
	}
	return nil
}

type routingSettings struct {
	DefaultModel     *string `json:"default_model"`
	UnknownToDefault bool    `json:"unknown_to_default"`
}

// buildSelection keeps only what can apply to this key: agents of its project (or org-wide), and rules of the org, its
// project, the key itself, or any agent it may use. Everything else of the org stays out of the cache.
func buildSelection(keyID, projectID string, profileID *string, orgDefault *string, routing json.RawMessage, profiles []Profile, rules []Rule) Selection {
	s := Selection{}
	if orgDefault != nil {
		s.OrgDefault = *orgDefault
	}
	var rs routingSettings
	if len(routing) > 0 && json.Unmarshal(routing, &rs) == nil {
		if rs.DefaultModel != nil {
			s.ProjectDefault = *rs.DefaultModel
		}
		s.UnknownToDefault = rs.UnknownToDefault
	}
	agents := map[string]bool{}
	for _, p := range profiles {
		if p.ProjectID == nil || *p.ProjectID == projectID {
			s.Profiles = append(s.Profiles, p)
			agents[p.ID] = true
		}
	}
	if profileID != nil && agents[*profileID] {
		s.ProfileID = *profileID
	}
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		switch r.Scope {
		case "org":
		case "project":
			if r.ScopeID != projectID {
				continue
			}
		case "key":
			if r.ScopeID != keyID {
				continue
			}
		case "agent":
			if !agents[r.ScopeID] {
				continue
			}
		default:
			continue
		}
		s.Rules = append(s.Rules, r)
	}
	sort.SliceStable(s.Rules, func(i, j int) bool {
		if s.Rules[i].Priority != s.Rules[j].Priority {
			return s.Rules[i].Priority < s.Rules[j].Priority
		}
		return s.Rules[i].ID < s.Rules[j].ID // deterministic order for equal priorities
	})
	return s
}
