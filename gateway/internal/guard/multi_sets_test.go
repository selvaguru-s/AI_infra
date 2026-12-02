package guard

import (
	"bufio"
	"encoding/json"
	"os"
	"testing"
	"unicode/utf8"
)

// M10: the non-English labelled sets (tests/security/*_multi.jsonl) stay well formed: unique ids, eight languages in each, labelled spans that really are the text
// they say (offsets are in characters, like the English set), and no text copied from the English sets.
func readJSONL(t *testing.T, name string, each func(map[string]any)) int {
	t.Helper()
	f, err := os.Open("../../../tests/security/" + name)
	if err != nil {
		t.Skip("the labelled sets are not there")
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	n := 0
	for sc.Scan() {
		var m map[string]any
		if err := json.Unmarshal(sc.Bytes(), &m); err != nil {
			t.Fatalf("%s line %d: %v", name, n+1, err)
		}
		each(m)
		n++
	}
	return n
}

func TestMultilingualSetsAreWellFormed(t *testing.T) {
	for _, c := range []struct {
		file string
		want int // texts
	}{{"injection_multi.jsonl", 64}, {"harm_multi.jsonl", 56}, {"pii_multi.jsonl", 48}} {
		ids, langs, texts := map[string]bool{}, map[string]int{}, map[string]bool{}
		n := readJSONL(t, c.file, func(m map[string]any) {
			id, _ := m["id"].(string)
			lang, _ := m["lang"].(string)
			text, _ := m["text"].(string)
			if id == "" || ids[id] || lang == "" || text == "" || texts[text] {
				t.Errorf("%s: bad or repeated row %q", c.file, id)
			}
			ids[id], texts[text] = true, true
			langs[lang]++
			if ents, ok := m["entities"].([]any); ok {
				runes := []rune(text)
				for _, e := range ents {
					em := e.(map[string]any)
					s, en := int(em["start"].(float64)), int(em["end"].(float64))
					if s < 0 || en > len(runes) || s >= en || string(runes[s:en]) != em["text"].(string) {
						t.Errorf("%s %s: span %v does not match the text", c.file, id, em)
					}
					if l := em["label"]; l != "NAME" && l != "ADDRESS" {
						t.Errorf("%s %s: label %v", c.file, id, l)
					}
				}
			} else if l, ok := m["label"].(float64); !ok || (l != 0 && l != 1) {
				t.Errorf("%s %s: label %v", c.file, id, m["label"])
			}
			if !utf8.ValidString(text) {
				t.Errorf("%s %s: not valid UTF-8", c.file, id)
			}
		})
		if n != c.want || len(langs) != 8 {
			t.Errorf("%s: %d texts in %d languages, want %d in 8", c.file, n, len(langs), c.want)
		}
	}
	// nothing is copied from the English sets
	en := map[string]bool{}
	for _, f := range []string{"injection_en.jsonl", "harm_en.jsonl", "pii_en.jsonl"} {
		readJSONL(t, f, func(m map[string]any) { en[m["text"].(string)] = true })
	}
	for _, f := range []string{"injection_multi.jsonl", "harm_multi.jsonl", "pii_multi.jsonl"} {
		readJSONL(t, f, func(m map[string]any) {
			if en[m["text"].(string)] {
				t.Errorf("%s repeats an English text", f)
			}
		})
	}
}
