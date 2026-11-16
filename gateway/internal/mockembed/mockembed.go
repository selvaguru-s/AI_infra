// Package mockembed is the mock LLM's embedding model (module 3.1b): a deterministic hashed bag of words, so texts that
// share content words get similar vectors and unrelated texts get near-orthogonal ones. It exists so the semantic
// cache, the use-case classifier and the router can be tested without a real provider. It is NOT a language model:
// synonyms ("purchase" vs "buy") are unrelated to it.
package mockembed

import (
	"hash/fnv"
	"math"
	"strings"
	"unicode"
)

// Dimensions used when the caller does not ask for a size (kept from the earlier mock so old tests still hold).
const DefaultDimensions = 8

var stopwords = map[string]bool{}

func init() {
	for _, w := range strings.Fields(`a an the and or but if of to in on at by for with from as is are was were be been being am
		i me my we our you your he she it its they them their this that these those do does did doing have has had can could
		would should will shall may might must how what when where which who whom why please hi hello there here so too very
		just about into over under again not no yes`) {
		stopwords[w] = true
	}
}

// Words are the lowercase content words of s (letters and digits; stopwords dropped; a plural "s" trimmed). If every
// word is a stopword, all words are kept so short texts still get a vector.
func Words(s string) []string {
	all := strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	var out []string
	for _, w := range all {
		if !stopwords[w] {
			if len(w) > 3 && strings.HasSuffix(w, "s") && !strings.HasSuffix(w, "ss") {
				w = w[:len(w)-1]
			}
			out = append(out, w)
		}
	}
	if len(out) == 0 {
		return all
	}
	return out
}

// Vector embeds s into dim dimensions: each content word adds weight 1 and each adjacent pair (in either order) 0.3 at a hashed position
// with a hashed sign, then the vector is L2-normalised. Empty text hashes the raw string so it is still deterministic.
func Vector(s string, dim int) []float32 {
	if dim <= 0 {
		dim = DefaultDimensions
	}
	v := make([]float64, dim)
	add := func(tok string, w float64) {
		h := fnv.New64a()
		h.Write([]byte(tok))
		x := h.Sum64()
		sign := 1.0
		if x>>63 == 1 {
			sign = -1
		}
		v[x%uint64(dim)] += sign * w
	}
	words := Words(s)
	for i, w := range words {
		add(w, 1)
		if i > 0 { // the pair is order-free: "reset password" and "password reset" are the same thing
			a, b := words[i-1], w
			if b < a {
				a, b = b, a
			}
			add(a+" "+b, 0.3)
		}
	}
	if len(words) == 0 {
		add("\x00"+s, 1)
	}
	var norm float64
	for _, x := range v {
		norm += x * x
	}
	norm = math.Sqrt(norm)
	out := make([]float32, dim)
	for i, x := range v {
		if norm > 0 {
			out[i] = float32(x / norm)
		}
	}
	return out
}
