package bedrock

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/providers"
)

// controlBase is the control-plane host (bedrock.<region>...), the one that lists models. A BaseURL override (a mock) is used as it is.
func controlBase(c providers.Credential) (string, *providers.Error) {
	if b := strings.TrimRight(c.BaseURL, "/"); b != "" {
		return b, nil
	}
	if !regionRE.MatchString(c.Region) {
		return "", &providers.Error{Provider: "bedrock", Kind: providers.KindAuth, Status: 401, Message: "no valid AWS region is configured for Bedrock"}
	}
	return "https://bedrock." + c.Region + ".amazonaws.com", nil
}

// pages follows a nextToken-paged control-plane list and hands each page's items to take. query is the fixed part of the query string.
func (a *Adapter) pages(ctx context.Context, cred providers.Credential, path, query, field string, take func(raw json.RawMessage)) (truncated bool, err error) {
	base, perr := controlBase(cred)
	if perr != nil {
		return false, perr
	}
	token := ""
	for page := 0; page < providers.MaxListPages; page++ {
		q := query
		if token != "" {
			if q != "" {
				q += "&"
			}
			q += "nextToken=" + url.QueryEscape(token)
		}
		target := base + path
		if q != "" {
			target += "?" + q
		}
		req, e := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
		if e != nil {
			return false, &providers.Error{Provider: "bedrock", Kind: providers.KindNetwork, Message: e.Error(), Cause: e}
		}
		req.Header.Set("Authorization", "Bearer "+cred.APIKey)
		req.Header.Set("Accept", "application/json")
		resp, e := a.hc.Do(req)
		if e != nil {
			return false, providers.TransportError(ctx, "bedrock", e)
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return false, statusError(resp.StatusCode, resp.Header, body)
		}
		var out map[string]json.RawMessage
		if json.Unmarshal(body, &out) != nil {
			return false, &providers.Error{Provider: "bedrock", Kind: providers.KindServer, Status: 200, Message: "provider returned an unreadable model list"}
		}
		take(out[field])
		var next string
		_ = json.Unmarshal(out["nextToken"], &next)
		if next == "" || next == token {
			return false, nil
		}
		token = next
	}
	return true, nil
}

// ListModels lists what the key can call: the foundation models (modelId) and the inference profiles (inferenceProfileId, the "us."/"eu."
// ids our routes use). The profiles call needs its own AWS permission: if it is refused the models are still returned with a note.
func (a *Adapter) ListModels(ctx context.Context, cred providers.Credential) (providers.ModelList, error) {
	var l providers.ModelList
	seen := map[string]bool{}
	add := func(id string) {
		if id != "" && !seen[id] {
			seen[id] = true
			l.Models = append(l.Models, providers.ProviderModel{ID: id})
		}
	}
	trunc, err := a.pages(ctx, cred, "/foundation-models", "byOutputModality=TEXT", "modelSummaries", func(raw json.RawMessage) {
		var ms []struct {
			ID string `json:"modelId"`
		}
		_ = json.Unmarshal(raw, &ms)
		for _, m := range ms {
			add(m.ID)
		}
	})
	if err != nil {
		return providers.ModelList{}, err
	}
	if trunc {
		l.Notes = append(l.Notes, "The provider's model list is longer than we read; some models may be missing from this check.")
	}
	trunc, err = a.pages(ctx, cred, "/inference-profiles", "maxResults=1000", "inferenceProfileSummaries", func(raw json.RawMessage) {
		var ps []struct {
			ID string `json:"inferenceProfileId"`
		}
		_ = json.Unmarshal(raw, &ps)
		for _, p := range ps {
			add(p.ID)
		}
	})
	if err != nil {
		var pe *providers.Error
		if errors.As(err, &pe) && pe.Kind == providers.KindAuth {
			l.Notes = append(l.Notes, "This key can list models but not inference profiles (a us./eu. id is an inference profile), so ids with a region prefix cannot be checked.")
			return l, nil
		}
		return providers.ModelList{}, err
	}
	if trunc {
		l.Notes = append(l.Notes, "The provider's inference-profile list is longer than we read; some may be missing from this check.")
	}
	return l, nil
}
