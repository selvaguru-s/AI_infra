package alerts

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Payload is what a notification carries.
type Payload struct {
	Event    string // fired | resolved
	Alert    Alert
	RuleName string
	OrgID    string
}

// SendError says whether retrying can help.
type SendError struct {
	Err       error
	Permanent bool
}

func (e *SendError) Error() string { return e.Err.Error() }
func (e *SendError) Unwrap() error { return e.Err }

// ErrNotConfigured marks a channel the server cannot deliver to (e.g. email without SMTP): recorded as "skipped".
var ErrNotConfigured = errors.New("not configured on the server")

type Sender interface {
	Send(ctx context.Context, ch Channel, p Payload) error
}

type SMTPConfig struct{ Addr, User, Password, From string }

// Notifier delivers to webhooks, Slack and email.
type Notifier struct {
	AllowPrivate bool // dev/test only: allow http:// and private/loopback targets (SSRF protection is otherwise ON)
	SMTP         SMTPConfig
	DashboardURL string
	HC           *http.Client // tests
	Now          func() time.Time
}

func (n *Notifier) now() time.Time {
	if n.Now != nil {
		return n.Now()
	}
	return time.Now()
}

func (n *Notifier) Send(ctx context.Context, ch Channel, p Payload) error {
	switch ch.Type {
	case "webhook":
		return n.webhook(ctx, ch, p)
	case "slack":
		return n.slack(ctx, ch, p)
	case "email":
		return n.email(ch, p)
	}
	return &SendError{Err: fmt.Errorf("unknown channel type %q", ch.Type), Permanent: true}
}

// ---------------------------------------------------------------- SSRF guard

func blockedIP(a netip.Addr) bool {
	a = a.Unmap()
	if a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() || a.IsMulticast() || a.IsUnspecified() || !a.IsValid() {
		return true
	}
	// carrier-grade NAT 100.64.0.0/10 and the cloud metadata address (covered by link-local, listed for clarity)
	cgnat := netip.MustParsePrefix("100.64.0.0/10")
	return cgnat.Contains(a)
}

// safeClient connects only to addresses that pass the check AT DIAL TIME (so DNS rebinding cannot swap in an internal
// address after validation), never follows redirects, and has a short timeout.
func (n *Notifier) client() *http.Client {
	if n.HC != nil {
		return n.HC
	}
	d := &net.Dialer{Timeout: 5 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			for _, ip := range ips {
				if !n.AllowPrivate && blockedIP(ip) {
					return nil, fmt.Errorf("target address %s is not allowed (private, loopback or link-local)", ip)
				}
			}
			var last error
			for _, ip := range ips {
				c, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
				if err == nil {
					return c, nil
				}
				last = err
			}
			return nil, last
		},
		TLSHandshakeTimeout: 5 * time.Second,
		DisableKeepAlives:   true,
	}
	return &http.Client{Transport: tr, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (n *Notifier) checkURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, &SendError{Err: errors.New("invalid target URL"), Permanent: true}
	}
	if u.Scheme != "https" && !(n.AllowPrivate && u.Scheme == "http") {
		return nil, &SendError{Err: errors.New("target must be https"), Permanent: true}
	}
	if u.User != nil {
		return nil, &SendError{Err: errors.New("credentials in the URL are not allowed"), Permanent: true}
	}
	return u, nil
}

func (n *Notifier) post(ctx context.Context, u *url.URL, body []byte, headers map[string]string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(body))
	if err != nil {
		return &SendError{Err: err, Permanent: true}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "ai-gateway-alerts/1")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := n.client().Do(req)
	if err != nil {
		perm := strings.Contains(err.Error(), "is not allowed")
		return &SendError{Err: err, Permanent: perm}
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
	switch {
	case resp.StatusCode/100 == 2:
		return nil
	case resp.StatusCode == 408 || resp.StatusCode == 429 || resp.StatusCode >= 500:
		return &SendError{Err: fmt.Errorf("receiver answered %d %s", resp.StatusCode, strings.TrimSpace(string(b)))}
	default: // 3xx (we do not follow), 4xx: retrying the same request will not help
		return &SendError{Err: fmt.Errorf("receiver answered %d %s", resp.StatusCode, strings.TrimSpace(string(b))), Permanent: true}
	}
}

// ---------------------------------------------------------------- webhook

// Sign is the signature scheme documented to customers: HMAC-SHA256 over "<unix timestamp>.<body>" with the channel secret.
func Sign(secret string, ts int64, body []byte) string {
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(strconv.FormatInt(ts, 10) + "."))
	m.Write(body)
	return "sha256=" + hex.EncodeToString(m.Sum(nil))
}

func (n *Notifier) webhook(ctx context.Context, ch Channel, p Payload) error {
	u, err := n.checkURL(ch.Target)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]any{
		"event": p.Event, "org_id": p.OrgID,
		"rule": map[string]string{"id": p.Alert.RuleID, "name": p.RuleName},
		"alert": map[string]any{"id": p.Alert.ID, "type": p.Alert.Type, "severity": p.Alert.Severity, "title": p.Alert.Title, "details": json.RawMessage(orEmpty(p.Alert.Details)),
			"fired_at": p.Alert.FiredAt, "resolved_at": p.Alert.ResolvedAt},
	})
	ts := n.now().Unix()
	return n.post(ctx, u, body, map[string]string{"X-Gateway-Event": p.Event, "X-Gateway-Timestamp": strconv.FormatInt(ts, 10), "X-Gateway-Signature": Sign(ch.Secret, ts, body)})
}

func orEmpty(b json.RawMessage) []byte {
	if len(b) == 0 {
		return []byte("{}")
	}
	return b
}

// ---------------------------------------------------------------- Slack

func humanDetails(raw json.RawMessage) string {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	// stable order
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	var sb strings.Builder
	for _, k := range keys {
		fmt.Fprintf(&sb, "• %s: %v\n", k, m[k])
	}
	return sb.String()
}

func (n *Notifier) headline(p Payload) string {
	if p.Event == "resolved" {
		return "✅ RESOLVED: " + p.Alert.Title
	}
	return fmt.Sprintf("🚨 %s: %s", strings.ToUpper(p.Alert.Severity), p.Alert.Title)
}

func (n *Notifier) slack(ctx context.Context, ch Channel, p Payload) error {
	u, err := n.checkURL(ch.Target)
	if err != nil {
		return err
	}
	if !n.AllowPrivate && u.Host != "hooks.slack.com" {
		return &SendError{Err: errors.New("Slack channels must use hooks.slack.com"), Permanent: true}
	}
	text := n.headline(p) + "\nRule: " + p.RuleName + "\n" + humanDetails(p.Alert.Details)
	if n.DashboardURL != "" {
		text += n.DashboardURL + "/alerts"
	}
	b, _ := json.Marshal(map[string]string{"text": text})
	return n.post(ctx, u, b, nil)
}

// ---------------------------------------------------------------- email

func (n *Notifier) email(ch Channel, p Payload) error {
	c := n.SMTP
	if c.Addr == "" || c.From == "" {
		return &SendError{Err: ErrNotConfigured, Permanent: true}
	}
	if strings.ContainsAny(ch.Target, "\r\n,;<>") {
		return &SendError{Err: errors.New("invalid email address"), Permanent: true}
	}
	subject := "[AI Gateway] " + strings.NewReplacer("\r", " ", "\n", " ").Replace(n.headline(p))
	body := n.headline(p) + "\r\n\r\nRule: " + p.RuleName + "\r\n" + strings.ReplaceAll(humanDetails(p.Alert.Details), "\n", "\r\n")
	if n.DashboardURL != "" {
		body += "\r\n" + n.DashboardURL + "/alerts\r\n"
	}
	msg := "From: " + c.From + "\r\nTo: " + ch.Target + "\r\nSubject: " + subject + "\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nDate: " + n.now().UTC().Format(time.RFC1123Z) + "\r\n\r\n" + body
	var auth smtp.Auth
	if c.User != "" {
		host, _, _ := net.SplitHostPort(c.Addr)
		auth = smtp.PlainAuth("", c.User, c.Password, host)
	}
	if err := smtp.SendMail(c.Addr, auth, c.From, []string{ch.Target}, []byte(msg)); err != nil {
		return &SendError{Err: err}
	}
	return nil
}
