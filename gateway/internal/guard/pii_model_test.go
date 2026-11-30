package guard

import (
	"context"
	"errors"
	"math/rand"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/selva/ai-gateway/gateway/internal/sidecar"
)

// fakePII plays the sidecar's pii detector: it finds the fixed names and addresses below and answers with spans in CHARACTER offsets, like the real one.
type fakePII struct {
	mu    sync.Mutex
	calls int
	items int
	delay time.Duration
	err   error
	max   int // largest batch seen
}

var piiWords = map[string]string{"Maria Garcia": spanName, "John Smith": spanName, "José Núñez": spanName, "221B Baker Street": spanAddress, "Calle de Alcalá 45": spanAddress}

func (f *fakePII) ClassifyWithin(ctx context.Context, timeout time.Duration, dets []string, items []sidecar.Item) (*sidecar.Response, error) {
	f.mu.Lock()
	f.calls++
	f.items += len(items)
	f.max = max(f.max, len(items))
	delay, err := f.delay, f.err
	f.mu.Unlock()
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		if delay > timeout {
			return nil, sidecar.ErrTimeout
		}
	}
	if err != nil {
		return nil, err
	}
	r := &sidecar.Response{}
	for _, it := range items {
		res := sidecar.Result{ID: it.ID, Detector: "pii", Label: "none", Score: 0.01}
		runes := []rune(it.Text)
		for w, label := range piiWords {
			wr := []rune(w)
			for i := 0; i+len(wr) <= len(runes); i++ {
				if string(runes[i:i+len(wr)]) == w {
					res.Label, res.Score = "pii", 0.99
					res.Spans = append(res.Spans, sidecar.Span{Start: i, End: i + len(wr), Label: label, Score: 0.97})
				}
			}
		}
		r.Results = append(r.Results, res)
	}
	return r, nil
}

func TestFindReturnsEntitiesInCharacterOffsets(t *testing.T) {
	f := NewPIIFinder(&fakePII{}, 0)
	texts := []string{"Écris à Maria Garcia, 221B Baker Street ☕ merci", "rien ici", "  ", "José Núñez et John Smith"}
	got, _, err := f.Find(context.Background(), texts, time.Second, 0.5)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 || len(got[1]) != 0 || len(got[2]) != 0 {
		t.Fatalf("%+v", got)
	}
	r0 := []rune(texts[0])
	if len(got[0]) != 2 || string(r0[got[0][0].Start:got[0][0].End]) != "Maria Garcia" || got[0][0].Label != spanName || string(r0[got[0][1].Start:got[0][1].End]) != "221B Baker Street" || got[0][1].Label != spanAddress {
		t.Fatalf("%+v", got[0])
	}
	if len(got[3]) != 2 || got[3][0].Start != 0 {
		t.Fatalf("names with accents: %+v", got[3])
	}
}

func TestFindRemembersTextsAndAppliesTheThresholdAfterwards(t *testing.T) {
	fp := &fakePII{}
	f := NewPIIFinder(fp, 0)
	texts := []string{"mail Maria Garcia", "no one", "John Smith here"}
	f.Find(context.Background(), texts, time.Second, 0.5)
	if fp.items != 3 {
		t.Fatalf("%d", fp.items)
	}
	got, _, _ := f.Find(context.Background(), texts, time.Second, 0.5)
	if fp.items != 3 || fp.calls != 1 || len(got[0]) != 1 {
		t.Fatalf("the second request is answered from memory: %d items, %d calls", fp.items, fp.calls)
	}
	strict, _, _ := f.Find(context.Background(), texts, time.Second, 0.99) // the spans score 0.97
	if len(strict[0]) != 0 || len(strict[2]) != 0 || fp.calls != 1 {
		t.Fatalf("a stricter threshold filters what is remembered: %+v", strict)
	}
}

func TestFindForgetsTheOldestTextWhenFull(t *testing.T) {
	fp := &fakePII{}
	f := NewPIIFinder(fp, 2)
	f.Find(context.Background(), []string{"a Maria Garcia", "b John Smith", "c nothing"}, time.Second, 0.5) // 3 texts, room for 2: "a" is forgotten
	fp.items = 0
	f.Find(context.Background(), []string{"c nothing", "b John Smith"}, time.Second, 0.5)
	if fp.items != 0 {
		t.Fatalf("the two newest are remembered: %d", fp.items)
	}
	f.Find(context.Background(), []string{"a Maria Garcia"}, time.Second, 0.5)
	if fp.items != 1 {
		t.Fatalf("the oldest was forgotten and is asked again: %d", fp.items)
	}
}

func TestFindCutsLongTextsAtSpacesAndMapsOffsetsBack(t *testing.T) {
	filler := strings.Repeat("lorem ipsum dolor sit amet ", 700) // about 19,000 characters
	text := filler + "Maria Garcia" + filler + "José Núñez"
	fp := &fakePII{}
	got, _, err := NewPIIFinder(fp, 0).Find(context.Background(), []string{text}, time.Second, 0.5)
	if err != nil || len(got[0]) != 2 {
		t.Fatalf("%v %+v", err, got)
	}
	r := []rune(text)
	if string(r[got[0][0].Start:got[0][0].End]) != "Maria Garcia" || string(r[got[0][1].Start:got[0][1].End]) != "José Núñez" {
		t.Fatalf("the offsets must point into the WHOLE text: %+v", got[0])
	}
	if fp.items < 3 {
		t.Fatalf("a text over 8,000 characters is sent in pieces: %d", fp.items)
	}
}

func TestFindSendsAtMostTheSidecarsBatchPerCall(t *testing.T) {
	fp := &fakePII{}
	var texts []string
	for i := 0; i < 130; i++ {
		texts = append(texts, strings.Repeat("x", i+1)+" Maria Garcia")
	}
	got, _, err := NewPIIFinder(fp, 1000).Find(context.Background(), texts, time.Second, 0.5)
	if err != nil || fp.calls != 3 || fp.max > 48 || len(got) != 130 || len(got[129]) != 1 {
		t.Fatalf("%v calls %d, largest batch %d", err, fp.calls, fp.max)
	}
}

func TestFindFailuresAndTimeBudget(t *testing.T) {
	boom := errors.New("down")
	if _, _, err := NewPIIFinder(&fakePII{err: boom}, 0).Find(context.Background(), []string{"Maria Garcia"}, time.Second, 0.5); !errors.Is(err, boom) {
		t.Fatalf("%v", err)
	}
	slow := &fakePII{delay: 300 * time.Millisecond}
	t0 := time.Now()
	_, _, err := NewPIIFinder(slow, 0).Find(context.Background(), []string{"Maria Garcia"}, 50*time.Millisecond, 0.5)
	if !errors.Is(err, sidecar.ErrTimeout) || time.Since(t0) > time.Second {
		t.Fatalf("%v after %v", err, time.Since(t0))
	}
	fp := &fakePII{err: boom}
	f := NewPIIFinder(fp, 0)
	f.Find(context.Background(), []string{"Maria Garcia"}, time.Second, 0.5)
	fp.mu.Lock()
	fp.err = nil
	fp.mu.Unlock()
	if got, _, err := f.Find(context.Background(), []string{"Maria Garcia"}, time.Second, 0.5); err != nil || len(got[0]) != 1 {
		t.Fatalf("a failed call is not remembered as 'nothing found': %v %+v", err, got)
	}
}

func TestFindDropsSpansItCannotTrust(t *testing.T) {
	bad := &oddSidecar{}
	got, _, err := NewPIIFinder(bad, 0).Find(context.Background(), []string{"short text"}, time.Second, 0.5)
	if err != nil || len(got[0]) != 0 {
		t.Fatalf("an unknown label, an offset past the end and a negative one are ignored: %v %+v", err, got)
	}
}

type oddSidecar struct{}

func (oddSidecar) ClassifyWithin(_ context.Context, _ time.Duration, _ []string, items []sidecar.Item) (*sidecar.Response, error) {
	return &sidecar.Response{Results: []sidecar.Result{{ID: "0", Detector: "pii", Spans: []sidecar.Span{{Start: 0, End: 3, Label: "PHONE", Score: 1}, {Start: 5, End: 999, Label: "NAME", Score: 1}, {Start: -2, End: 3, Label: "NAME", Score: 1}, {Start: 3, End: 3, Label: "NAME", Score: 1}}},
		{ID: "77", Detector: "pii", Spans: []sidecar.Span{{Start: 0, End: 2, Label: "NAME", Score: 1}}}}}, nil
}

func TestPlaceholdersAreNumberedPerKindAndReused(t *testing.T) {
	p := NewPlaceholders()
	text := "Maria Garcia met John Smith at 221B Baker Street. Maria Garcia left."
	ents := []Entity{{spanName, 0, 12, 1}, {spanName, 17, 27, 1}, {spanAddress, 31, 48, 1}, {spanName, 50, 62, 1}}
	got, n := p.Apply(text, ents)
	if got != "[NAME_1] met [NAME_2] at [ADDRESS_1]. [NAME_1] left." || n != 4 {
		t.Fatalf("%q %d", got, n)
	}
	if p.Restore["[NAME_1]"] != "Maria Garcia" || p.Restore["[ADDRESS_1]"] != "221B Baker Street" || len(p.Restore) != 3 {
		t.Fatalf("%v", p.Restore)
	}
	// a second text of the same request keeps the numbering
	got2, _ := p.Apply("John Smith again", []Entity{{spanName, 0, 10, 1}})
	if got2 != "[NAME_2] again" {
		t.Fatalf("%q", got2)
	}
}

func TestPlaceholdersAreRuneSafeAndSkipBadOrOverlappingEntities(t *testing.T) {
	p := NewPlaceholders()
	text := "☕ José Núñez ☕"
	got, n := p.Apply(text, []Entity{{spanName, 2, 12, 1}})
	if got != "☕ [NAME_1] ☕" || n != 1 || !utf8.ValidString(got) {
		t.Fatalf("%q %d", got, n)
	}
	got, n = NewPlaceholders().Apply("abcdefghij", []Entity{{spanName, 2, 6, 1}, {spanAddress, 4, 8, 1}, {spanName, 2, 4, 1}, {spanName, 8, 99, 1}, {spanName, 9, 9, 1}})
	if got != "ab[NAME_1]ghij" || n != 1 {
		t.Fatalf("overlaps resolve to the one that starts first and is longest; entities that do not fit are skipped: %q %d", got, n)
	}
	if got, n := NewPlaceholders().Apply("no entities", nil); got != "no entities" || n != 0 {
		t.Fatal(got)
	}
}

func TestRestoreRoundTripsAndPutsLongerPlaceholdersFirst(t *testing.T) {
	p := NewPlaceholders()
	var ents []Entity
	var b strings.Builder
	for i := 1; i <= 12; i++ {
		start := len([]rune(b.String()))
		name := "Person" + strings.Repeat("x", i)
		b.WriteString(name + " ")
		ents = append(ents, Entity{spanName, start, start + len([]rune(name)), 1})
	}
	text := b.String()
	masked, n := p.Apply(text, ents)
	if n != 12 || !strings.Contains(masked, "[NAME_12]") || strings.Contains(masked, "Person") {
		t.Fatalf("%q", masked)
	}
	if back := RestoreText(masked, p.Restore); back != text {
		t.Fatalf("[NAME_1] must not eat the start of [NAME_12]:\n%q\n%q", back, text)
	}
	if RestoreText("no brackets", p.Restore) != "no brackets" || RestoreText("[NAME_1]", nil) != "[NAME_1]" {
		t.Fatal("nothing to restore")
	}
	if RestoreText("Dear [NAME_1], see [NAME_99].", map[string]string{"[NAME_1]": "Ana"}) != "Dear Ana, see [NAME_99]." {
		t.Fatal("a placeholder the model invented is left as it is")
	}
}

func TestRoundTripPropertyOnRandomTexts(t *testing.T) {
	rnd := rand.New(rand.NewSource(7))
	words := []string{"alpha", "bravo", "Ünï", "☕", "x", "delta", "[not", "a]", "NAME_1"}
	names := []string{"Maria Garcia", "John Smith", "José Núñez"}
	for round := 0; round < 200; round++ {
		var b strings.Builder
		var ents []Entity
		for i := 0; i < 1+rnd.Intn(12); i++ {
			if rnd.Intn(3) == 0 {
				n := names[rnd.Intn(len(names))]
				ents = append(ents, Entity{spanName, utf8.RuneCountInString(b.String()), utf8.RuneCountInString(b.String()) + utf8.RuneCountInString(n), 1})
				b.WriteString(n)
			} else {
				b.WriteString(words[rnd.Intn(len(words))])
			}
			b.WriteString(" ")
		}
		text := b.String()
		p := NewPlaceholders()
		masked, _ := p.Apply(text, ents)
		for _, n := range names {
			if len(ents) > 0 && strings.Contains(masked, n) {
				t.Fatalf("a name is still there: %q", masked)
			}
		}
		if back := RestoreText(masked, p.Restore); back != text {
			t.Fatalf("round trip failed:\n%q\n%q\n%q", text, masked, back)
		}
	}
}

func TestPIIVerdictsCountPerKind(t *testing.T) {
	found := [][]Entity{{{spanName, 0, 3, 0.9}, {spanName, 5, 8, 0.97}}, {{spanAddress, 0, 9, 0.8}}, nil}
	vs := PIIVerdicts(found, Mask, In, 4.5)
	if len(vs) != 2 || vs[0].Label != "address" || vs[0].Count != 1 || vs[1].Label != "name" || vs[1].Count != 2 || vs[1].Score != 0.97 {
		t.Fatalf("%+v", vs)
	}
	for _, v := range vs {
		if v.Guardrail != PII || v.Source != SourceModel || v.Action != Mask || v.Stage != In || v.LatencyMS != 4.5 {
			t.Fatalf("%+v", v)
		}
	}
	if PIIVerdicts([][]Entity{nil}, Flag, In, 0) != nil {
		t.Fatal("nothing found, no verdicts")
	}
}
