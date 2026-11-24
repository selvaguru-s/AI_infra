package providers

import (
	"sort"
	"sync"
)

// AzureProviderID is the one provider id under which a customer stores their own Azure key. One Azure
// credential serves every Azure-adapter route, whichever resource or region the route points to.
const AzureProviderID = "azure-openai"

// AzureSet knows which provider ids are served by the Azure adapter (providers.adapter = 'azure').
// The ids come from the catalog database and can change while the gateway runs.
type AzureSet struct {
	mu  sync.RWMutex
	ids map[string]bool
}

func NewAzureSet(ids ...string) *AzureSet {
	s := &AzureSet{ids: map[string]bool{}}
	s.Set(ids)
	return s
}

// Set replaces the set. The primary AzureProviderID is always a member.
func (s *AzureSet) Set(ids []string) {
	m := map[string]bool{AzureProviderID: true}
	for _, id := range ids {
		m[id] = true
	}
	s.mu.Lock()
	s.ids = m
	s.mu.Unlock()
}

func (s *AzureSet) Has(id string) bool {
	if s == nil {
		return id == AzureProviderID
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ids[id]
}

func (s *AzureSet) IDs() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.ids))
	for id := range s.ids {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// BYOKProvider maps a route's provider id to the id a tenant's key is stored under: every Azure
// resource uses the tenant's one Azure credential; any other provider uses its own id.
func (s *AzureSet) BYOKProvider(provider string) string {
	if s.Has(provider) {
		return AzureProviderID
	}
	return provider
}

// SyncAzure sets the known Azure ids and registers an adapter (made by build) for each one the registry lacks.
// It returns the ids it added.
func SyncAzure(reg *Registry, set *AzureSet, ids []string, build func(name string) Provider) []string {
	set.Set(ids)
	var added []string
	for _, id := range set.IDs() {
		if reg.Get(id) == nil && reg.Register(build(id)) {
			added = append(added, id)
		}
	}
	return added
}
