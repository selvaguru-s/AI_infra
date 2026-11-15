package server

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/selva/ai-gateway/gateway/internal/gwctx"
)

// errKind is the gateway's own vocabulary; it is mapped to OpenAI or Anthropic error shapes
// depending on which API the caller is using (so official SDKs parse our errors).
type errKind int

const (
	kindAuth errKind = iota
	kindNotFound
	kindUnavailable
	kindInternal
	kindBadRequest
	kindRateLimit
	kindUpstream
	kindForbidden
	kindBudget
)

var openAIErr = map[errKind][2]string{ // type, code
	kindAuth:        {"invalid_request_error", "invalid_api_key"},
	kindNotFound:    {"invalid_request_error", "not_found"},
	kindUnavailable: {"server_error", "service_unavailable"},
	kindInternal:    {"server_error", "internal_error"},
	kindBadRequest:  {"invalid_request_error", "invalid_request"},
	kindRateLimit:   {"rate_limit_error", "rate_limit_exceeded"},
	kindUpstream:    {"server_error", "upstream_error"},
	kindForbidden:   {"permission_error", "forbidden"},
	kindBudget:      {"insufficient_quota", "budget_exceeded"},
}

var anthropicErr = map[errKind]string{
	kindAuth:        "authentication_error",
	kindNotFound:    "not_found_error",
	kindUnavailable: "overloaded_error",
	kindInternal:    "api_error",
	kindBadRequest:  "invalid_request_error",
	kindRateLimit:   "rate_limit_error",
	kindUpstream:    "api_error",
	kindForbidden:   "permission_error",
	kindBudget:      "billing_error",
}

// isAnthropicPath: Anthropic-compatible endpoints live under /v1/messages.
func isAnthropicPath(p string) bool { return strings.HasPrefix(p, "/v1/messages") }

func writeError(w http.ResponseWriter, r *http.Request, status int, kind errKind, msg string) {
	writeErrorCode(w, r, status, kind, "", msg)
}

// writeErrorCode is writeError with a specific OpenAI `code` (e.g. model_not_found).
func writeErrorCode(w http.ResponseWriter, r *http.Request, status int, kind errKind, code, msg string) {
	if rec := recOf(r); rec != nil {
		rec.ErrorCode = code
		if code == "" {
			rec.ErrorCode = openAIErr[kind][1]
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	rid := gwctx.RequestID(r.Context())
	var body any
	if isAnthropicPath(r.URL.Path) {
		body = map[string]any{
			"type":       "error",
			"error":      map[string]string{"type": anthropicErr[kind], "message": msg},
			"request_id": rid,
		}
	} else {
		e := openAIErr[kind]
		if code == "" {
			code = e[1]
		}
		body = map[string]any{"error": map[string]any{"message": msg, "type": e[0], "param": nil, "code": code}}
	}
	_ = json.NewEncoder(w).Encode(body)
}
