package providers

import (
	"sort"
	"sync"
)

// SelfHostSet knows which provider ids are self-hosted servers (providers.adapter = 'selfhost', vLLM). They serve ONLY customers' own models and
// always use the platform's key (SELFHOST_<ID>_API_KEY / _BASE_URL): the server is ours, so a customer's access mode (platform, byok, hybrid) does
// not change whose key is used. The ids come from the catalog database and can change while the gateway runs.
type SelfHostSet struct {
	mu  sync.RWMutex
	ids map[string]bool
}

func NewSelfHostSet(ids ...string) *SelfHostSet {
	s := &SelfHostSet{}
	s.Set(ids)
	return s
}

func (s *SelfHostSet) Set(ids []string) {
	m := make(map[string]bool, len(ids))
	for _, id := range ids {
		m[id] = true
	}
	s.mu.Lock()
	s.ids = m
	s.mu.Unlock()
}

// Has is false on a nil set (the gateway without self-hosted providers).
func (s *SelfHostSet) Has(id string) bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ids[id]
}

func (s *SelfHostSet) IDs() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.ids))
	for id := range s.ids {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

// SyncSelfHost sets the known self-hosted ids and registers an adapter (made by build) for each one the registry lacks. It returns the ids it added.
func SyncSelfHost(reg *Registry, set *SelfHostSet, ids []string, build func(name string) Provider) []string {
	set.Set(ids)
	var added []string
	for _, id := range set.IDs() {
		if reg.Get(id) == nil && reg.Register(build(id)) {
			added = append(added, id)
		}
	}
	return added
}
