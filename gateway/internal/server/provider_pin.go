package server

import (
	"context"
	"net/http"
	"regexp"
	"sort"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/catalog"
	"github.com/selva/ai-gateway/gateway/internal/selection"
)

// Provider pin (catalog admin, session D). A model can be offered by several providers in an admin-chosen order. A request may choose WHICH
// provider serves it: the model name "bedrock/claude-sonnet-5-5" (the part before the first slash is a provider id) or the header
// X-Gateway-Provider. The pinned provider is the only one tried (failover stays inside it). Plain names keep the admin order.
//
// Rules:
//   - A name that is a real model or alias is never read as a pin (tenant models may contain a slash).
//   - The prefix only counts when it is a provider the gateway can call, so a typo'd "foo/bar" is an ordinary "model not found".
//   - The header and the prefix must agree. A pin cannot be combined with automatic model choice (the router chooses among providers itself).
//   - The agent/rule/lock decisions still choose the MODEL; the pin only restricts which provider serves it.

var providerIDRE = regexp.MustCompile(`^[a-z0-9_-]{1,40}$`)

const pinHeader = "X-Gateway-Provider"

// pinKey is where the pin lives for one request: on its limitState (created by the auth middleware for every authenticated request).
func pinOf(ctx context.Context) string {
	if st, _ := ctx.Value(limitKey{}).(*limitState); st != nil {
		return st.pin
	}
	return ""
}

func pinError(status int, code, msg string) *selection.Error { return &selection.Error{Status: status, Code: code, Message: msg} }

// splitProvider returns the provider the caller pinned ("" = none) and the model name without the provider prefix.
func (d Deps) splitProvider(r *http.Request, orgID, name string) (pin, model string, err *selection.Error) {
	model = name
	prefix := ""
	if i := strings.Index(name, "/"); i > 0 && d.Models != nil {
		if _, isModel := d.Models.Resolve(orgID, name); !isModel {
			if p := strings.ToLower(name[:i]); providerIDRE.MatchString(p) && d.Providers.Get(p) != nil {
				prefix, model = p, name[i+1:]
			}
		}
	}
	hdr := strings.ToLower(strings.TrimSpace(r.Header.Get(pinHeader)))
	if hdr != "" {
		if !providerIDRE.MatchString(hdr) || d.Providers.Get(hdr) == nil {
			return "", name, pinError(http.StatusBadRequest, "unknown_provider", "The header "+pinHeader+" must name a provider this gateway can call, for example openai or bedrock.")
		}
		if prefix != "" && prefix != hdr {
			return "", name, pinError(http.StatusBadRequest, "conflicting_provider", "The model name asks for provider '"+prefix+"' but the header "+pinHeader+" asks for '"+hdr+"'. Send one of them, or make them agree.")
		}
		return hdr, model, nil
	}
	return prefix, model, nil
}

// offeredBy lists the providers that have an enabled route for the model (sorted, for the error message).
func offeredBy(m *catalog.Model) []string {
	seen := map[string]bool{}
	var out []string
	for _, rt := range m.Routes {
		if !seen[rt.Provider] {
			seen[rt.Provider] = true
			out = append(out, rt.Provider)
		}
	}
	sort.Strings(out)
	return out
}

// errPinWithAuto: the router chooses among providers itself, so a pin makes no sense there.
func errPinWithAuto() *selection.Error {
	return pinError(http.StatusBadRequest, "provider_not_supported_with_auto", "A provider cannot be chosen when the gateway picks the model automatically. Name a model, or remove the provider.")
}

// checkPin says whether the model can be served by the pinned provider.
func checkPin(m *catalog.Model, pin string) *selection.Error {
	for _, p := range offeredBy(m) {
		if p == pin {
			return nil
		}
	}
	list := strings.Join(offeredBy(m), ", ")
	if list == "" {
		list = "none right now"
	}
	return pinError(http.StatusBadRequest, "provider_not_offered", "The model '"+m.PublicName+"' is not offered by provider '"+pin+"'. Providers that offer it: "+list+".")
}
