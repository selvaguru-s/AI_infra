// Package catalog holds the model catalog: public model name -> ordered provider routes.
// The whole catalog is small, so it is kept as one in-memory snapshot per gateway instance,
// refreshed in the background from Supabase and mirrored in Redis for fast restarts.
package catalog

import (
	"log/slog"
	"sort"
	"time"
)

type Route struct {
	Provider         string   `json:"provider"`
	ProviderModelID  string   `json:"provider_model_id"`
	Priority         int      `json:"priority"`
	InputPrice       float64  `json:"input_price"`  // USD per 1M input tokens (our cost)
	OutputPrice      float64  `json:"output_price"` // USD per 1M output tokens
	CachedInputPrice *float64 `json:"cached_input_price"`
	Region           string   `json:"region"`
	TrainsOnData     bool     `json:"trains_on_data"`
	Enabled          bool     `json:"enabled"`
	VerifiedAt       *string  `json:"verified_at"`
}

type Capabilities struct {
	Chat       bool `json:"chat"`
	Tools      bool `json:"tools"`
	Vision     bool `json:"vision"`
	JSON       bool `json:"json"`
	Streaming  bool `json:"streaming"`
	Embeddings bool `json:"embeddings"`
	Reasoning  bool `json:"reasoning"`
}

// Model is one catalog entry. OwnerOrgID is nil for public models.
type Model struct {
	ID              string       `json:"id"`
	PublicName      string       `json:"public_name"`
	OwnerOrgID      *string      `json:"owner_org_id"`
	DisplayName     string       `json:"display_name"`
	Family          string       `json:"family"`
	Capabilities    Capabilities `json:"capabilities"`
	Kind            string       `json:"kind"` // chat, audio, embeddings, image, stt, tts, realtime, rerank, ocr, video; "" in an older row
	ContextLength   int          `json:"context_length"`
	MaxOutputTokens *int         `json:"max_output_tokens"`
	Released        *bool        `json:"released"`       // false: a customer's own model that is trained but not released yet; only its organization's eval key can call it (nil = an older row = released)
	FallbackModel   string       `json:"fallback_model"` // a customer's own model: the public model that answers when every route of this one fails ("" = none)
	Enabled         bool         `json:"enabled"`
	CreatedAt       time.Time    `json:"created_at"`
	Aliases         []aliasRow   `json:"model_aliases"`
	RawRoutes       []Route      `json:"model_routes"`

	// Routes is RawRoutes filtered to enabled routes, sorted by priority (1 first). Set by Build.
	Routes []Route `json:"-"`
}

// IsReleased: an own model is released when its request went live. Public models and older rows always are.
func (m *Model) IsReleased() bool { return m.Released == nil || *m.Released }

// EffectiveKind is the kind the gateway serves a model as. A model that can embed and cannot chat is an embeddings model whatever its kind says: the column
// defaults to 'chat', and a model made before the operator tools could set a kind (or in the SQL editor) would otherwise be refused for the one thing it does.
func (m *Model) EffectiveKind() string {
	if (m.Kind == "" || m.Kind == "chat") && m.Capabilities.Embeddings && !m.Capabilities.Chat {
		return "embeddings"
	}
	if m.Kind != "" {
		return m.Kind
	}
	return "chat"
}

type aliasRow struct {
	Alias   string `json:"alias"`
	Enabled *bool  `json:"enabled"` // nil (an older row) counts as on; a switched-off alias is ignored
}

// Snapshot is an immutable, indexed view of the catalog.
type Snapshot struct {
	public   map[string]*Model            // public_name -> model
	aliases  map[string]*Model            // alias -> public model
	byOrg    map[string]map[string]*Model // org id -> public_name -> tenant-owned model
	preview  map[string]map[string]*Model // org id -> public_name -> tenant-owned model that is trained but not released: visible to that org's eval key only (ResolvePreview)
	Count    int
	LoadedAt time.Time
}

// Build indexes rows. Bad data never breaks the gateway: problems are logged and skipped.
func Build(rows []Model, loadedAt time.Time) *Snapshot {
	s := &Snapshot{
		public:   map[string]*Model{},
		aliases:  map[string]*Model{},
		byOrg:    map[string]map[string]*Model{},
		preview:  map[string]map[string]*Model{},
		LoadedAt: loadedAt,
	}
	for i := range rows {
		m := rows[i]
		if !m.Enabled {
			continue
		}
		m.Routes = enabledSorted(m.RawRoutes)
		if !m.IsReleased() { // not released: never in any list or normal lookup; only its own organization's eval key can reach it
			if m.OwnerOrgID != nil {
				if s.preview[*m.OwnerOrgID] == nil {
					s.preview[*m.OwnerOrgID] = map[string]*Model{}
				}
				s.preview[*m.OwnerOrgID][m.PublicName] = &m
			}
			continue
		}
		if m.OwnerOrgID != nil {
			if s.byOrg[*m.OwnerOrgID] == nil {
				s.byOrg[*m.OwnerOrgID] = map[string]*Model{}
			}
			s.byOrg[*m.OwnerOrgID][m.PublicName] = &m
		} else {
			s.public[m.PublicName] = &m
		}
		s.Count++
	}
	// aliases only point at public models, and an exact model name always wins over an alias
	for _, m := range s.public {
		for _, a := range m.Aliases {
			if a.Enabled != nil && !*a.Enabled {
				continue
			}
			if _, clash := s.public[a.Alias]; clash {
				slog.Warn("catalog alias shadows a model name; ignored", "alias", a.Alias)
				continue
			}
			if prev, dup := s.aliases[a.Alias]; dup && prev != m {
				slog.Warn("catalog alias defined twice; keeping first", "alias", a.Alias)
				continue
			}
			s.aliases[a.Alias] = m
		}
	}
	return s
}

func enabledSorted(in []Route) []Route {
	out := make([]Route, 0, len(in))
	for _, r := range in {
		if r.Enabled {
			out = append(out, r)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Priority < out[j].Priority })
	return out
}

// Resolve finds a model for a tenant: the tenant's own models first, then public names, then
// aliases. Returns false for unknown names (callers decide the error / default behavior).
func (s *Snapshot) Resolve(orgID, name string) (*Model, bool) {
	if s == nil {
		return nil, false
	}
	if m, ok := s.byOrg[orgID][name]; ok {
		return m, true
	}
	if m, ok := s.public[name]; ok {
		return m, true
	}
	if m, ok := s.aliases[name]; ok {
		return m, true
	}
	return nil, false
}

// ResolvePreview is Resolve plus the organization's unreleased own models: for the organization's own eval key (the quality check runs before release).
func (s *Snapshot) ResolvePreview(orgID, name string) (*Model, bool) {
	if s == nil {
		return nil, false
	}
	if m, ok := s.preview[orgID][name]; ok {
		return m, true
	}
	return s.Resolve(orgID, name)
}

// PublicModels lists public models sorted by name (for GET /v1/models, module 1.12).
func (s *Snapshot) PublicModels() []*Model {
	out := make([]*Model, 0, len(s.public))
	for _, m := range s.public {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PublicName < out[j].PublicName })
	return out
}

// ModelsFor lists what an org may see: all public models plus its own tenant-owned models,
// sorted by name. (Allowlists and policies are applied by the caller.)
func (s *Snapshot) ModelsFor(orgID string) []*Model {
	if s == nil {
		return nil
	}
	out := make([]*Model, 0, len(s.public))
	for _, m := range s.public {
		out = append(out, m)
	}
	for _, m := range s.byOrg[orgID] {
		out = append(out, m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PublicName < out[j].PublicName })
	return out
}
