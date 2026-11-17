package usecase

import (
	"regexp"
	"strings"
	"unicode"
)

// ---------------------------------------------------------------- difficulty (1 easy .. 5 hard)

var hardCues = regexp.MustCompile(`(?i)\b(step by step|think (it )?through|prove|proof|derive|trade-?offs?|compare|analy[sz]e|evaluate|optimi[sz]e|justify|reason(ing)?|explain why|edge cases?|constraints?|architecture|algorithm|complexity|multi-?step|in detail|comprehensive|critique|design a|plan a|strategy|probability|integral|equation)\b`)
var listLine = regexp.MustCompile(`(?m)^\s*(\d+[.)]|[-*•])\s+`)

// Difficulty is a cheap heuristic from 1 (easy) to 5 (hard): how much the model has to read and how much thinking the prompt asks for.
// It looks only at the text and the shape of the request: no model call, no stored state. It is a routing hint, not a measurement.
func Difficulty(in Input) int {
	text := in.Text
	if strings.TrimSpace(text) == "" {
		text = in.User
	}
	words := len(strings.Fields(text))
	score := 0
	switch {
	case words >= 400:
		score += 3
	case words >= 120:
		score += 2
	case words >= 30:
		score++
	}
	cues := len(hardCues.FindAllString(text, -1))
	switch {
	case cues >= 3:
		score += 2
	case cues >= 1:
		score++
	}
	if strings.Contains(text, "```") || len(listLine.FindAllString(text, -1)) >= 3 {
		score++ // code, or several stated constraints
	}
	if in.Turns > 6 {
		score++
	}
	return min(5, max(1, 1+score))
}

// ---------------------------------------------------------------- language

// scripts maps a Unicode script to the language code reported for it. One code per script is a deliberate simplification
// (Han is reported as Chinese, Cyrillic as Russian, Arabic script as Arabic): precise enough for routing and reports.
var scripts = []struct {
	table *unicode.RangeTable
	code  string
}{
	{unicode.Devanagari, "hi"}, {unicode.Tamil, "ta"}, {unicode.Bengali, "bn"}, {unicode.Telugu, "te"}, {unicode.Arabic, "ar"},
	{unicode.Hiragana, "ja"}, {unicode.Katakana, "ja"}, {unicode.Hangul, "ko"}, {unicode.Han, "zh"}, {unicode.Cyrillic, "ru"},
	{unicode.Greek, "el"}, {unicode.Hebrew, "he"}, {unicode.Thai, "th"},
}

var stopwords = map[string][]string{
	"en": strings.Fields("the and of to in is that for with you this are was have not it on be as at by from or can what how"),
	"es": strings.Fields("el la los las de que y en un una es por con para no se su al lo como más pero sus le ya o este"),
	"fr": strings.Fields("le la les de des du et en un une est que qui pour pas dans sur au avec ce il elle nous vous ne se"),
	"de": strings.Fields("der die das und ist nicht ein eine zu den mit von sie auf für dem im ich es auch aber wie wir"),
	"pt": strings.Fields("o a os as de que e em um uma é para com não se por mais dos como mas foi ao ele das tem"),
	"it": strings.Fields("il lo la gli le di che e in un una è per con non si da come più ma sono del al questo anche"),
	"nl": strings.Fields("de het een en van ik te dat die in is niet op aan met als voor zijn er maar om ook dan"),
	"id": strings.Fields("yang dan di ini itu dengan untuk tidak dari dalam akan pada adalah ke saya kami atau juga"),
}

var wordRe = regexp.MustCompile(`[\p{L}']+`)

// Language guesses the language of text: by script when most letters are not Latin, otherwise by stopword counts. It returns
// "und" (undetermined) when there is too little text or no language stands out, and "en" is never assumed for lack of evidence.
func Language(text string) string {
	if len(text) > 4000 {
		text = text[:4000]
	}
	letters := 0
	counts := make([]int, len(scripts))
	latin := 0
	for _, r := range text {
		if !unicode.IsLetter(r) {
			continue
		}
		letters++
		if unicode.Is(unicode.Latin, r) {
			latin++
			continue
		}
		for i, s := range scripts {
			if unicode.Is(s.table, r) {
				counts[i]++
				break
			}
		}
	}
	if letters < 3 {
		return "und"
	}
	// Japanese text mixes Han with kana: kana wins when present
	bestI, best := -1, 0
	for i, c := range counts {
		if c > best {
			bestI, best = i, c
		}
	}
	if bestI >= 0 && best*3 >= letters { // at least a third of the letters
		if scripts[bestI].code == "zh" {
			for i, s := range scripts {
				if s.code == "ja" && counts[i] > 0 {
					return "ja"
				}
			}
		}
		return scripts[bestI].code
	}
	if latin*2 < letters {
		return "und"
	}
	words := wordRe.FindAllString(strings.ToLower(text), -1)
	if len(words) < 4 {
		return "und"
	}
	hits := map[string]int{}
	for _, w := range words {
		for lang, sw := range stopwords {
			for _, s := range sw {
				if w == s {
					hits[lang]++
					break
				}
			}
		}
	}
	top, topN, second := "", 0, 0
	for lang, n := range hits {
		if n > topN || (n == topN && lang < top) {
			second = topN
			top, topN = lang, n
		} else if n > second {
			second = n
		}
	}
	if topN < 2 || topN == second { // too little evidence, or a tie (e.g. code)
		return "und"
	}
	return top
}
