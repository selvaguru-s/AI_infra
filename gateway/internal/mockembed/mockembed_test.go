package mockembed

import (
	"math"
	"testing"
)

func cos(a, b []float32) float64 {
	var d, na, nb float64
	for i := range a {
		d += float64(a[i]) * float64(b[i])
		na += float64(a[i]) * float64(a[i])
		nb += float64(b[i]) * float64(b[i])
	}
	return d / math.Sqrt(na*nb)
}

func TestSimilarityBehavesLikeAnEmbeddingModel(t *testing.T) {
	q := Vector("how do I reset my password", 512)
	if c := cos(q, Vector("I forgot my password, how to reset it", 512)); c < 0.8 {
		t.Fatalf("a rephrasing must be similar: %.3f", c)
	}
	if c := cos(q, Vector("weather in Chennai", 512)); c > 0.3 {
		t.Fatalf("unrelated text must not be: %.3f", c)
	}
	if c := cos(q, Vector("How do I RESET my password?", 512)); c < 0.999 {
		t.Fatalf("case and punctuation do not matter: %.3f", c)
	}
}

func TestVectorShapeAndDeterminism(t *testing.T) {
	a := Vector("hello world", 16)
	if len(a) != 16 || len(Vector("x", 0)) != DefaultDimensions {
		t.Fatal("dimensions")
	}
	if cos(a, Vector("hello world", 16)) < 0.9999 {
		t.Fatal("deterministic")
	}
	var n float64
	for _, x := range a {
		n += float64(x) * float64(x)
	}
	if math.Abs(n-1) > 1e-5 {
		t.Fatalf("unit length: %f", n)
	}
	for _, s := range []string{"", "   ", "the and of"} {
		v := Vector(s, 8)
		var m float64
		for _, x := range v {
			m += float64(x) * float64(x)
		}
		if math.Abs(m-1) > 1e-5 {
			t.Fatalf("%q still gets a unit vector", s)
		}
	}
}
