// Package mask is the BASIC masker of Phase 5 (module F2). Before a request or an answer is saved as training data, personal data and
// secrets in it are replaced by placeholders: [EMAIL], [PHONE], [CARD], [IBAN], [IP], [SECRET].
//
// It is deliberately small, fast and conservative: regular expressions (linear time, no backtracking blow-up) plus checksums (Luhn for
// cards, mod 97 for IBANs) so that look-alikes such as order numbers and dates are left alone. It CAN miss things (names, addresses,
// secrets without a known shape); the data-use note tells the customer so. Phase 4 (G2) replaces or extends it behind the Masker
// interface, so callers (the collector, F3) do not change.
//
// Nothing here touches the request path: the collector worker calls it after the request is finished.
package mask

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"strings"
)

// The kinds of things that are masked (the keys of Counts).
const (
	KindEmail  = "email"
	KindPhone  = "phone"
	KindCard   = "card"
	KindIBAN   = "iban"
	KindIP     = "ip"
	KindSecret = "secret"
)

// Counts says how many things of each kind were masked in one call.
type Counts map[string]int

// Total is the number of masked things of every kind.
func (c Counts) Total() int {
	n := 0
	for _, v := range c {
		n += v
	}
	return n
}

// Add adds the counts of o to c (c must not be nil).
func (c Counts) Add(o Counts) {
	for k, v := range o {
		c[k] += v
	}
}

// Masker is what the collector depends on. Basic is the Phase 5 implementation; Phase 4 may provide a fuller one.
type Masker interface {
	// Mask masks one piece of text.
	Mask(text string) (string, Counts)
	// MaskJSON masks every string value inside a JSON document (for example a chat "messages" array, including content parts).
	// The structure and the values that are not strings stay the same; object keys come out in sorted order.
	MaskJSON(raw []byte) ([]byte, Counts, error)
}

// Basic is the built-in masker.
type Basic struct{}

var _ Masker = Basic{}

func (Basic) Mask(text string) (string, Counts) { return Mask(text) }
func (Basic) MaskJSON(raw []byte) ([]byte, Counts, error) {
	return MaskJSON(raw)
}

var (
	reEmail    = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}`)
	rePrivKey  = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)`)
	reJWT      = regexp.MustCompile(`\beyJ[A-Za-z0-9_\-]{5,}\.eyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}`)
	reBearer   = regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=\-]{16,}`)
	reKeyShape = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_\-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9\-]{10,}|AIza[0-9A-Za-z_\-]{35}|gw_(?:live|test)_[A-Za-z0-9_\-]{8,})`)
	// name = value or name: value, where the name says it is a secret. The name stays, the value goes.
	reKeyValue = regexp.MustCompile(`(?i)\b((?:api[_\- ]?key|apikey|access[_\- ]?key|secret(?:[_\- ]?key)?|client[_\- ]?secret|auth[_\- ]?token|access[_\- ]?token|token|password|passwd|pwd)["']?\s*[:=]\s*["']?)([^\s"',;&]{6,})`)
	reHex32    = regexp.MustCompile(`\b[0-9a-fA-F]{32}\b`)
	reIBAN     = regexp.MustCompile(`\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b`)
	reCard     = regexp.MustCompile(`\b\d(?:[ \-]?\d){12,18}\b`)
	reIPv4     = regexp.MustCompile(`\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b`)
	// phones: +country number; US style with separators; Indian mobile (10 digits starting 6-9, optionally 5+5)
	rePlusPhone = regexp.MustCompile(`\+\d[\d ()\-.]{6,18}\d`)
	reUSPhone   = regexp.MustCompile(`(?:\(\d{3}\)\s?|\b\d{3}[ .\-])\d{3}[ .\-]\d{4}\b`)
	reINPhone   = regexp.MustCompile(`\b[6-9]\d{4}[ \-]?\d{5}\b`)
)

// Mask replaces personal data and secrets in text and says what it masked.
//
// Speed: a regular expression over 10 KB costs 0.2 to 0.5 ms, so each rule first asks a cheap question (a literal word, or the
// one-pass scan below) and runs only when the text could match it. Plain text therefore costs well under 1 ms per 10 KB.
func Mask(text string) (string, Counts) {
	if text == "" {
		return text, nil
	}
	c := Counts{}
	s := text
	h := scan(s)
	ls := strings.ToLower(s)

	// secrets first: they can contain digits, dots and @ that the later rules would otherwise cut up
	if strings.Contains(s, "-----BEGIN") {
		s = replaceCount(s, rePrivKey, "[SECRET]", KindSecret, c, nil)
	}
	if strings.Contains(s, "eyJ") {
		s = replaceCount(s, reJWT, "[SECRET]", KindSecret, c, nil)
	}
	if strings.Contains(ls, "bearer") || strings.Contains(ls, "basic") {
		s = reBearer.ReplaceAllStringFunc(s, func(m string) string {
			c[KindSecret]++
			return reBearer.FindStringSubmatch(m)[1] + " [SECRET]" // keep the scheme word
		})
	}
	if containsAny(s, keyPrefixes) {
		s = replaceCount(s, reKeyShape, "[SECRET]", KindSecret, c, nil)
	}
	if containsAny(ls, keyWords) && strings.ContainsAny(s, ":=") {
		s = reKeyValue.ReplaceAllStringFunc(s, func(m string) string {
			sub := reKeyValue.FindStringSubmatch(m)
			if len(sub) != 3 || strings.HasPrefix(sub[2], "[") { // already masked, or nothing to mask
				return m
			}
			c[KindSecret]++
			return sub[1] + "[SECRET]"
		})
	}
	if h.hex32 {
		s = replaceCount(s, reHex32, "[SECRET]", KindSecret, c, nil)
	}

	if strings.Contains(s, "@") {
		s = replaceCount(s, reEmail, "[EMAIL]", KindEmail, c, nil)
	}
	if h.ip {
		s = replaceCount(s, reIPv4, "[IP]", KindIP, c, nil)
	}
	if h.iban {
		s = replaceCount(s, reIBAN, "[IBAN]", KindIBAN, c, validIBAN)
	}
	if h.card {
		s = replaceCount(s, reCard, "[CARD]", KindCard, c, validCard)
	}
	if h.phone {
		if strings.Contains(s, "+") {
			s = replaceCount(s, rePlusPhone, "[PHONE]", KindPhone, c, validPlusPhone)
		}
		s = replaceCount(s, reUSPhone, "[PHONE]", KindPhone, c, nil)
		s = replaceCount(s, reINPhone, "[PHONE]", KindPhone, c, nil)
	}
	if len(c) == 0 {
		return s, nil
	}
	return s, c
}

// Literal words that a secret rule needs somewhere in the text (keyWords are matched against the lower-cased text).
var (
	keyPrefixes = []string{"sk-", "sk_", "AKIA", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "xox", "AIza", "gw_live_", "gw_test_"}
	keyWords    = []string{"key", "secret", "token", "pass", "pwd"}
)

func containsAny(s string, words []string) bool {
	for _, w := range words {
		if strings.Contains(s, w) {
			return true
		}
	}
	return false
}

// hints says which digit and hex rules could match; one pass over the text, no allocation.
type hints struct{ hex32, card, phone, ip, iban bool }

func scan(s string) hints {
	var h hints
	var hexRun, cardDigits, phoneDigits, dots int
	lastSep, inNum := false, false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		isDigit := ch >= '0' && ch <= '9'
		if isDigit || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F') {
			if hexRun++; hexRun >= 32 {
				h.hex32 = true
			}
		} else {
			hexRun = 0
		}
		switch {
		case isDigit:
			cardDigits++
			phoneDigits++
			lastSep, inNum = false, true
			if cardDigits >= 13 {
				h.card = true
			}
			if phoneDigits >= 10 {
				h.phone = true
			}
		case (ch == ' ' || ch == '-') && cardDigits > 0 && !lastSep:
			lastSep, inNum = true, false
			dots = 0
		default:
			cardDigits, lastSep = 0, false
		}
		if !isDigit {
			if ch == ' ' || ch == '.' || ch == '-' || ch == '(' || ch == ')' || ch == '+' {
				// a phone number may be written with these between its digits; they do not end the run
			} else {
				phoneDigits = 0
			}
			if ch == '.' && inNum {
				if dots++; dots >= 3 {
					h.ip = true
				}
				inNum = false
			} else if ch != '.' {
				dots, inNum = 0, false
			}
		}
		if i+3 < len(s) && ch >= 'A' && ch <= 'Z' && s[i+1] >= 'A' && s[i+1] <= 'Z' && s[i+2] >= '0' && s[i+2] <= '9' && s[i+3] >= '0' && s[i+3] <= '9' {
			h.iban = true
		}
	}
	return h
}

// replaceCount replaces every match for which ok (when given) is true, and counts it under kind.
func replaceCount(s string, re *regexp.Regexp, repl, kind string, c Counts, ok func(string) bool) string {
	return re.ReplaceAllStringFunc(s, func(m string) string {
		if ok != nil && !ok(m) {
			return m
		}
		c[kind]++
		return repl
	})
}

// MaskJSON masks every string value of a JSON document. A string that is a data: URL (an inline image) is left as it is.
func MaskJSON(raw []byte) ([]byte, Counts, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, nil, io.ErrUnexpectedEOF // trailing data after the document
	}
	c := Counts{}
	v = walk(v, c)
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, nil, err
	}
	b := bytes.TrimRight(out.Bytes(), "\n")
	if len(c) == 0 {
		return b, nil, nil
	}
	return b, c, nil
}

func walk(v any, c Counts) any {
	switch t := v.(type) {
	case string:
		if strings.HasPrefix(t, "data:") {
			return t
		}
		s, cc := Mask(t)
		c.Add(cc)
		return s
	case []any:
		for i := range t {
			t[i] = walk(t[i], c)
		}
		return t
	case map[string]any:
		for k, x := range t {
			t[k] = walk(x, c)
		}
		return t
	}
	return v
}

// ---- helpers

func digits(s string) int {
	n := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			n++
		}
	}
	return n
}

func onlyDigits(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// validCard: 13 to 19 digits that pass the Luhn check and are not one repeated digit.
func validCard(m string) bool {
	d := onlyDigits(m)
	if len(d) < 13 || len(d) > 19 {
		return false
	}
	if strings.Count(d, d[:1]) == len(d) {
		return false
	}
	sum, alt := 0, false
	for i := len(d) - 1; i >= 0; i-- {
		n := int(d[i] - '0')
		if alt {
			n *= 2
			if n > 9 {
				n -= 9
			}
		}
		sum += n
		alt = !alt
	}
	return sum%10 == 0
}

// validIBAN: 15 to 34 characters and the mod 97 check.
func validIBAN(m string) bool {
	s := strings.ReplaceAll(m, " ", "")
	if len(s) < 15 || len(s) > 34 {
		return false
	}
	s = s[4:] + s[:4]
	rem := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		switch {
		case ch >= '0' && ch <= '9':
			rem = (rem*10 + int(ch-'0')) % 97
		case ch >= 'A' && ch <= 'Z':
			rem = (rem*100 + int(ch-'A') + 10) % 97
		default:
			return false
		}
	}
	return rem == 1
}

// validPlusPhone: an international number has 8 to 15 digits.
func validPlusPhone(m string) bool {
	n := digits(m)
	return n >= 8 && n <= 15
}
