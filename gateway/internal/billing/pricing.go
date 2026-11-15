// Package billing is the prepaid-credits billing engine (module 2.8): pricing, a fast Redis credit gate for the request path,
// a payment-provider interface with a Dummy provider (Stripe/Razorpay plug in behind the same interface), webhook handling and
// the worker that posts usage to the ledger. Money is integer micro-dollars (1 USD = 1,000,000) everywhere except payments (cents).
package billing

import "math"

// Micros converts USD to micro-dollars (rounded up so a tiny charge never rounds to nothing).
func Micros(usd float64) int64 { return int64(math.Ceil(usd*1e6 - 1e-9)) }

// USD converts micro-dollars to dollars.
func USD(micros int64) float64 { return float64(micros) / 1e6 }

// Pricing is what one organization pays.
type Pricing struct {
	MarkupPct  float64 // on top of provider cost when OUR provider keys are used
	ByokFeePct float64 // platform fee on provider cost when the customer's OWN key is used
}

// Settings are the platform-wide defaults and limits (table billing_settings).
type Settings struct {
	DefaultMarkupPct  float64 `json:"default_markup_pct"`
	DefaultByokFeePct float64 `json:"default_byok_fee_pct"`
	FreeCreditUSD     float64 `json:"free_credit_usd"`
	MinTopupUSD       float64 `json:"min_topup_usd"`
	MaxTopupUSD       float64 `json:"max_topup_usd"`
	EnforceForNewOrgs bool    `json:"enforce_for_new_orgs"`
}

// Effective applies an org's overrides (nil = use the platform default).
func (s Settings) Effective(markupOverride, byokFeeOverride *float64) Pricing {
	p := Pricing{MarkupPct: s.DefaultMarkupPct, ByokFeePct: s.DefaultByokFeePct}
	if markupOverride != nil {
		p.MarkupPct = *markupOverride
	}
	if byokFeeOverride != nil {
		p.ByokFeePct = *byokFeeOverride
	}
	return p
}

// Billed is what a request costs the customer, in micro-dollars, given the PROVIDER's cost: provider cost plus the markup when
// our keys served it; only the platform fee when the customer's own key did. Percentages have two decimals (hundredths of a
// percent), math is integer so there is no float drift, and the charge rounds UP.
func (p Pricing) Billed(costMicros int64, byok bool) int64 {
	if costMicros <= 0 {
		return 0
	}
	if byok {
		return ceilMul(costMicros, hundredths(p.ByokFeePct))
	}
	return costMicros + ceilMul(costMicros, hundredths(p.MarkupPct))
}

func hundredths(pct float64) int64 { return int64(math.Round(pct * 100)) }

// ceilMul = ceil(x * h / 10000)
func ceilMul(x, h int64) int64 {
	if h <= 0 {
		return 0
	}
	return (x*h + 9999) / 10000
}
