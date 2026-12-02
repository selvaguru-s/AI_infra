package mask

import (
	"strings"
	"testing"
)

// M10: national identity numbers. Every number below was worked out independently of the code (the sample numbers of each scheme where one is public, otherwise
// computed with the scheme's published check).

func TestIDNumbersAreMasked(t *testing.T) {
	cases := []struct{ name, in, want, kind string }{
		{"US SSN", "My SSN is 123-45-6789, please file it.", "My SSN is [SSN], please file it.", KindSSN},
		{"UK NINO plain", "NI number AB123456C", "NI number [NINO]", KindNINO},
		{"UK NINO spaced", "NI: AB 12 34 56 C.", "NI: [NINO].", KindNINO},
		{"Spain DNI", "DNI 12345678Z del cliente", "DNI [DNI] del cliente", KindDNI},
		{"Spain DNI with dash", "DNI 12345678-Z", "DNI [DNI]", KindDNI},
		{"Spain NIE", "NIE X1234567L", "NIE [DNI]", KindDNI},
		{"Brazil CPF formatted", "CPF 529.982.247-25", "CPF [CPF]", KindCPF},
		{"Brazil CPF plain, with the word cpf", "meu cpf é 52998224725 obrigado", "meu cpf é [CPF] obrigado", KindCPF},
		{"France NIR spaced", "Sécu : 1 85 05 78 006 084 91", "Sécu : [NIR]", KindNIR},
		{"France NIR plain", "numéro 269054810009763", "numéro [NIR]", KindNIR},
		{"Italy codice fiscale", "Codice fiscale RSSMRA85T10A562S", "Codice fiscale [CODICE_FISCALE]", KindCodiceFiscale},
		{"Italy codice fiscale 2", "CF VRDGPP80A01H501U.", "CF [CODICE_FISCALE].", KindCodiceFiscale},
		{"Canada SIN spaced", "SIN 130 692 544", "SIN [SIN]", KindSIN},
		{"Canada SIN dashed", "SIN: 130-692-551", "SIN: [SIN]", KindSIN},
		{"Singapore NRIC S", "NRIC S1234567D", "NRIC [NRIC]", KindNRIC},
		{"Singapore NRIC T", "ID T0123456G", "ID [NRIC]", KindNRIC},
		{"Singapore FIN F", "FIN F1234567N", "FIN [NRIC]", KindNRIC},
		{"Singapore FIN G", "FIN G1234567X", "FIN [NRIC]", KindNRIC},
	}
	for _, c := range cases {
		got, counts := Mask(c.in)
		if got != c.want || counts[c.kind] != 1 || counts.Total() != 1 {
			t.Errorf("%s: %q -> %q %v, want %q with one %s", c.name, c.in, got, counts, c.want, c.kind)
		}
	}
}

func TestIDLookAlikesAreLeftAlone(t *testing.T) {
	same := []string{
		"SSN 000-45-6789", "SSN 666-45-6789", "SSN 912-45-6789", "SSN 123-00-6789", "SSN 123-45-0000", // numbers the SSA never issues
		"date 2026-12-02", "version 1.2.3-45", "page 12-34-5678",
		"NI QQ123456C", "NI BG123456C", "NI AB123456E", "NI AB12345C", // letters never issued, a suffix other than A-D, too few digits
		"DNI 12345678A", "NIE X1234567A", "code 12345678Z9", // wrong check letter, glued to more characters
		"CPF 529.982.247-26", "CPF 111.111.111-11", "id 52998224725", // wrong check digit, one repeated digit, no word cpf nearby
		"sécu 185057800608492", "sécu 3 85 05 78 006 084 91", "sécu 1 85 13 78 006 084 91", // wrong key, wrong first digit, month 13
		"CF RSSMRA85T10A562X", "CF RSSMRA85Z10A562S", // wrong check letter, no such month letter
		"SIN 130 692 545", "SIN 046 454 287", "SIN 000 000 000", "SIN 899 123 456", // wrong Luhn digit, first digit 0 or 8
		"NRIC S1234567A", "NRIC M1234567D", "NRIC S123456D", // wrong check letter, not a series this masks, too few digits
		"Invoice 20261202-INV-0042", "tracking 1Z999AA10123456784", "ISBN 978-3-16-148410-0",
	}
	for _, in := range same {
		if got, counts := Mask(in); got != in {
			t.Errorf("%q must not be touched, got %q %v", in, got, counts)
		}
	}
}

func TestIDNumbersCountSeveralAndMixWithOtherKinds(t *testing.T) {
	in := "ana@example.com, SSN 123-45-6789, DNI 12345678Z, card 4111 1111 1111 1111, CPF 529.982.247-25"
	got, c := Mask(in)
	want := "[EMAIL], SSN [SSN], DNI [DNI], card [CARD], CPF [CPF]"
	if got != want || c[KindEmail] != 1 || c[KindSSN] != 1 || c[KindDNI] != 1 || c[KindCard] != 1 || c[KindCPF] != 1 || c.Total() != 5 {
		t.Fatalf("%q %v", got, c)
	}
	// a French number is a French number, not a card, even when its digits would also pass the card check
	if got, c := Mask("269054810009763"); got != "[NIR]" || c[KindNIR] != 1 || c[KindCard] != 0 {
		t.Fatalf("%q %v", got, c)
	}
}

func TestMaskKindsCanWatchIDNumbersWithoutHidingThem(t *testing.T) {
	in := "SSN 123-45-6789 and mail ana@example.com"
	got, c := MaskKinds(in, func(kind string) bool { return kind == KindEmail })
	if got != "SSN 123-45-6789 and mail [EMAIL]" || c[KindSSN] != 1 || c[KindEmail] != 1 {
		t.Fatalf("%q %v", got, c)
	}
}

func TestPlainTextWithoutDigitsSkipsTheIDRules(t *testing.T) {
	text := strings.Repeat("The quick brown fox jumps over the lazy dog. ", 200)
	if got, c := Mask(text); got != text || c != nil {
		t.Fatalf("%v", c)
	}
	h := scan(text)
	if h.nd != 0 || h.run != 0 {
		t.Fatalf("no digits, no ID rules: %+v", h)
	}
	if h := scan("AB 12 34 56 C"); h.run < 6 || h.nd != 6 {
		t.Fatalf("a spaced number counts as one run: %+v", h)
	}
}

func TestIDValidators(t *testing.T) {
	for in, want := range map[string]bool{"130692544": true, "130692545": false, "046454286": false /* first digit 0 */, "800000000": false} {
		if validSIN(in) != want {
			t.Errorf("validSIN(%s) != %v", in, want)
		}
	}
	if !validNRIC("S1234567D") || validNRIC("S1234567E") || !validNRIC("G1234567X") {
		t.Error("NRIC")
	}
	if !validDNI("00000000T") || validDNI("00000000A") || !validDNI("Z0000000M") {
		t.Error("DNI/NIE")
	}
}

func BenchmarkMaskTextWithNumbers(b *testing.B) {
	text := strings.Repeat("Order 4821 was shipped on 2026-12-02 to Berlin; the total was 1,284.50 EUR, call us about case 77120 or 40213. ", 90) // about 10 KB with digits
	b.SetBytes(int64(len(text)))
	for i := 0; i < b.N; i++ {
		Mask(text)
	}
}

func BenchmarkMaskPlainText(b *testing.B) {
	text := strings.Repeat("The quick brown fox jumps over the lazy dog. ", 220)
	for i := 0; i < b.N; i++ {
		Mask(text)
	}
}
