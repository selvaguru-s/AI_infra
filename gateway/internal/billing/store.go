package billing

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Payment is a row of the payments table.
type Payment struct {
	ID          string `json:"id"`
	OrgID       string `json:"org_id"`
	Provider    string `json:"provider"`
	ProviderRef string `json:"provider_ref"`
	AmountCents int    `json:"amount_cents"`
	Status      string `json:"status"`
	ReceiptNo   int64  `json:"receipt_no"`
}

// ErrOrgGone: the organization no longer exists (deleted), so nothing can ever be posted for it.
var ErrOrgGone = errors.New("organization no longer exists")

// httpError is a non-2xx answer from Supabase. Its text is the same as before the type existed.
type httpError struct {
	Method, Path string
	Status       int
	Body         string
}

func (e *httpError) Error() string {
	return fmt.Sprintf("supabase %s %s: %d %.200s", e.Method, e.Path, e.Status, e.Body)
}

// isForeignKeyViolation: Postgres 23503 reaches us as HTTP 409 with {"code":"23503",...}.
func (e *httpError) isForeignKeyViolation() bool {
	var b struct {
		Code string `json:"code"`
	}
	return e.Status == http.StatusConflict && json.Unmarshal([]byte(e.Body), &b) == nil && b.Code == "23503"
}

// Store is the billing persistence (Supabase, service key). Everything that moves money goes through Apply.
type Store interface {
	Settings(ctx context.Context) (Settings, error)
	Balance(ctx context.Context, org string) (int64, error)
	Balances(ctx context.Context, orgs []string) (map[string]int64, error)
	// Apply posts one ledger line idempotently (the same idem key never posts twice): applied=false means it already existed.
	// An organization that was deleted gives an error that satisfies errors.Is(err, ErrOrgGone).
	Apply(ctx context.Context, org, kind string, amountMicro int64, idem, ref string, meta map[string]any) (applied bool, balance int64, err error)
	CreatePayment(ctx context.Context, org, provider, ref string, cents int, createdBy string) (Payment, error)
	PaymentByRef(ctx context.Context, provider, ref string) (*Payment, error)
	// SetPaymentStatus moves a payment from pending to succeeded/failed; it never changes a payment that is already final.
	SetPaymentStatus(ctx context.Context, id, status, reason string) error
	// RecordEvent stores a processed webhook event id; false = it was already recorded.
	RecordEvent(ctx context.Context, provider, eventID, paymentID, typ string) (bool, error)
	EventSeen(ctx context.Context, provider, eventID string) (bool, error)
}

type Supabase struct {
	URL, ServiceKey string
	HC              *http.Client
}

func (s *Supabase) do(ctx context.Context, method, path string, body any, prefer string, out any) error {
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(s.URL, "/")+"/rest/v1/"+path, rd)
	if err != nil {
		return err
	}
	req.Header.Set("apikey", s.ServiceKey)
	req.Header.Set("Authorization", "Bearer "+s.ServiceKey)
	req.Header.Set("Content-Type", "application/json")
	if prefer != "" {
		req.Header.Set("Prefer", prefer)
	}
	hc := s.HC
	if hc == nil {
		hc = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode/100 != 2 {
		return &httpError{Method: method, Path: path, Status: resp.StatusCode, Body: string(raw)}
	}
	if out != nil && len(raw) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func (s *Supabase) Settings(ctx context.Context) (Settings, error) {
	var st Settings
	err := s.do(ctx, "POST", "rpc/billing_settings_get", map[string]any{}, "", &st)
	return st, err
}

func (s *Supabase) Balance(ctx context.Context, org string) (int64, error) {
	var rows []struct {
		B int64 `json:"balance_micro"`
	}
	if err := s.do(ctx, "GET", "org_balances?select=balance_micro&org_id=eq."+url.QueryEscape(org), nil, "", &rows); err != nil {
		return 0, err
	}
	if len(rows) == 0 {
		return 0, nil
	}
	return rows[0].B, nil
}

func (s *Supabase) Balances(ctx context.Context, orgs []string) (map[string]int64, error) {
	out := map[string]int64{}
	if len(orgs) == 0 {
		return out, nil
	}
	var rows []struct {
		Org string `json:"org_id"`
		B   int64  `json:"balance_micro"`
	}
	if err := s.do(ctx, "POST", "rpc/billing_balances", map[string]any{"p_orgs": orgs}, "", &rows); err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.Org] = r.B
	}
	return out, nil
}

func (s *Supabase) Apply(ctx context.Context, org, kind string, amount int64, idem, ref string, meta map[string]any) (bool, int64, error) {
	var rows []struct {
		Applied bool  `json:"applied"`
		Balance int64 `json:"balance"`
	}
	err := s.do(ctx, "POST", "rpc/billing_apply", map[string]any{"p_org": org, "p_kind": kind, "p_amount": amount, "p_idem": idem, "p_ref": ref, "p_meta": meta}, "", &rows)
	// billing_apply inserts the org's balance row first, so a deleted org fails on that foreign key (23503): final, never retry it
	var he *httpError
	if errors.As(err, &he) && he.isForeignKeyViolation() {
		return false, 0, fmt.Errorf("billing_apply: %w", ErrOrgGone)
	}
	if err != nil || len(rows) != 1 {
		return false, 0, fmt.Errorf("billing_apply: %v (%d rows)", err, len(rows))
	}
	return rows[0].Applied, rows[0].Balance, nil
}

func (s *Supabase) CreatePayment(ctx context.Context, org, provider, ref string, cents int, createdBy string) (Payment, error) {
	row := map[string]any{"org_id": org, "provider": provider, "provider_ref": ref, "amount_cents": cents}
	if createdBy != "" {
		row["created_by"] = createdBy
	}
	var out []Payment
	if err := s.do(ctx, "POST", "payments", row, "return=representation", &out); err != nil || len(out) != 1 {
		return Payment{}, fmt.Errorf("create payment: %v", err)
	}
	return out[0], nil
}

func (s *Supabase) PaymentByRef(ctx context.Context, provider, ref string) (*Payment, error) {
	var out []Payment
	if err := s.do(ctx, "GET", "payments?select=id,org_id,provider,provider_ref,amount_cents,status,receipt_no&provider=eq."+url.QueryEscape(provider)+"&provider_ref=eq."+url.QueryEscape(ref), nil, "", &out); err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, nil
	}
	return &out[0], nil
}

func (s *Supabase) SetPaymentStatus(ctx context.Context, id, status, reason string) error {
	row := map[string]any{"status": status, "completed_at": time.Now().UTC().Format(time.RFC3339)}
	if reason != "" {
		row["failure_reason"] = reason
	}
	return s.do(ctx, "PATCH", "payments?id=eq."+url.QueryEscape(id)+"&status=eq.pending", row, "return=minimal", nil)
}

func (s *Supabase) RecordEvent(ctx context.Context, provider, eventID, paymentID, typ string) (bool, error) {
	row := map[string]any{"provider": provider, "event_id": eventID, "type": typ}
	if paymentID != "" {
		row["payment_id"] = paymentID
	}
	var out []map[string]any
	if err := s.do(ctx, "POST", "payment_events?on_conflict=provider,event_id", row, "resolution=ignore-duplicates,return=representation", &out); err != nil {
		return false, err
	}
	return len(out) == 1, nil
}

func (s *Supabase) EventSeen(ctx context.Context, provider, eventID string) (bool, error) {
	var out []map[string]any
	if err := s.do(ctx, "GET", "payment_events?select=event_id&provider=eq."+url.QueryEscape(provider)+"&event_id=eq."+url.QueryEscape(eventID), nil, "", &out); err != nil {
		return false, err
	}
	return len(out) > 0, nil
}

// MarkKeyUsed stamps api_keys.last_used_at (not billing, but it shares this Supabase client).
func (s *Supabase) MarkKeyUsed(ctx context.Context, keyID string) error {
	return s.do(ctx, "PATCH", "api_keys?id=eq."+url.QueryEscape(keyID), map[string]any{"last_used_at": time.Now().UTC().Format(time.RFC3339)}, "return=minimal", nil)
}
