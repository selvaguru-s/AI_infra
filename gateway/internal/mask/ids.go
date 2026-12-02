package mask

import (
	"regexp"
	"strings"
)

// National identity numbers (M10). Each rule is a pattern plus the number's own check, so that look-alikes (order numbers, dates, phone numbers, a random 9 or 11
// digit run) are left alone. They are all "code only": no model, no download. They cover a handful of countries where the number is both common in
// text people paste and checkable; they are NOT a complete list, and a number written in a way the pattern does not expect (no separators where the rule
// needs them, spelled out in words) is missed.
//
//	ssn            United States Social Security number, 123-45-6789 (dashes required; area 001-899 without 666, group 01-99, serial 0001-9999)
//	nino           United Kingdom National Insurance number, AB 12 34 56 C (the letters that are never issued are refused)
//	dni            Spain DNI (8 digits + letter) and NIE (X/Y/Z + 7 digits + letter), the letter is a mod 23 check
//	cpf            Brazil CPF, 123.456.789-09 (two check digits); 11 plain digits only when the word "cpf" is in the text
//	nir            France social security number (NIR), 15 digits, the last two are 97 - (the first 13 mod 97)
//	codicefiscale  Italy codice fiscale, 16 characters with a check letter
//	sin            Canada Social Insurance Number, 123-456-782 or with spaces (Luhn), first digit not 0 or 8
//	nric           Singapore NRIC / FIN (S, T, F, G + 7 digits + check letter)
const (
	KindSSN           = "ssn"
	KindNINO          = "nino"
	KindDNI           = "dni"
	KindCPF           = "cpf"
	KindNIR           = "nir"
	KindCodiceFiscale = "codicefiscale"
	KindSIN           = "sin"
	KindNRIC          = "nric"
)

var (
	reSSN  = regexp.MustCompile(`\b\d{3}-\d{2}-\d{4}\b`)
	reNINO = regexp.MustCompile(`\b[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b`)
	reDNI  = regexp.MustCompile(`\b(?:\d{8}|[XYZ]\d{7})-?[A-Z]\b`)
	reCPF  = regexp.MustCompile(`\b\d{3}\.\d{3}\.\d{3}-\d{2}\b`)
	reCPFp = regexp.MustCompile(`\b\d{11}\b`)
	reNIR  = regexp.MustCompile(`\b[12](?: ?\d){14}\b`)
	reCF   = regexp.MustCompile(`\b[A-Z]{6}\d{2}[ABCDEHLMPRST]\d{2}[A-Z]\d{3}[A-Z]\b`)
	reSIN  = regexp.MustCompile(`\b\d{3}[ -]\d{3}[ -]\d{3}\b`)
	reNRIC = regexp.MustCompile(`\b[STFG]\d{7}[A-Z]\b`)
)

// nirRule runs before the card rule: a French number is 15 digits and could also pass the card checksum by chance.
func (m *masker) nirRule(s string, h hints) string {
	if h.run < 15 {
		return s
	}
	return m.sub(s, reNIR, "[NIR]", KindNIR, validNIR)
}

// hasShape reports whether s contains the shape somewhere. In a shape 'd' is a digit, 'U' an upper-case ASCII letter, '_' a space or a dash, anything else is itself.
// It is a plain loop, far cheaper than a regular expression, and it is only a pre-check: the regular expression and the number's own check decide.
func hasShape(s, shape string) bool {
	n := len(shape)
	for i := 0; i+n <= len(s); i++ {
		ok := true
		for j := 0; j < n; j++ {
			c := s[i+j]
			switch shape[j] {
			case 'd':
				ok = c >= '0' && c <= '9'
			case 'U':
				ok = c >= 'A' && c <= 'Z'
			case '_':
				ok = c == ' ' || c == '-'
			default:
				ok = c == shape[j]
			}
			if !ok {
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

// idRules runs the other national numbers. Each rule is asked only when the text has the digits or the shape it needs (one cheap pass), so text with ordinary
// numbers in it (prices, dates, order numbers) costs next to nothing extra.
func (m *masker) idRules(s string, h hints) string {
	if h.nd < 6 {
		return s
	}
	if h.run >= 9 && hasShape(s, "ddd-dd-dddd") {
		s = m.sub(s, reSSN, "[SSN]", KindSSN, validSSN)
	}
	if h.run >= 9 && hasShape(s, "ddd_ddd_ddd") {
		s = m.sub(s, reSIN, "[SIN]", KindSIN, validSIN)
	}
	if h.nd >= 11 && hasShape(s, "ddd.ddd.ddd-dd") {
		s = m.sub(s, reCPF, "[CPF]", KindCPF, validCPF)
	}
	if h.run >= 11 && hasShape(s, "ddddddddddd") && strings.Contains(strings.ToLower(s), "cpf") {
		s = m.sub(s, reCPFp, "[CPF]", KindCPF, validCPF)
	}
	if h.upper {
		if h.run >= 6 && (hasShape(s, "UUdd") || hasShape(s, "UU_dd")) {
			s = m.sub(s, reNINO, "[NINO]", KindNINO, validNINO)
		}
		if h.run >= 7 && (hasShape(s, "ddddddddU") || hasShape(s, "dddddddd-U") || hasShape(s, "Uddddddd")) { // 8 digits and a letter, or a NIE
			s = m.sub(s, reDNI, "[DNI]", KindDNI, validDNI)
		}
		if h.run >= 7 && hasShape(s, "Uddddddd") {
			s = m.sub(s, reNRIC, "[NRIC]", KindNRIC, validNRIC)
		}
		if h.nd >= 7 && hasShape(s, "UUUUUUdd") {
			s = m.sub(s, reCF, "[CODICE_FISCALE]", KindCodiceFiscale, validCodiceFiscale)
		}
	}
	return s
}

func validSSN(m string) bool {
	area, group, serial := m[0:3], m[4:6], m[7:11]
	return area != "000" && area != "666" && area[0] != '9' && group != "00" && serial != "0000"
}

// validSIN: nine digits, the Luhn check, and a first digit the Canadian numbering plan uses (1-7 and 9).
func validSIN(m string) bool {
	d := onlyDigits(m)
	if len(d) != 9 || d[0] == '0' || d[0] == '8' || strings.Count(d, d[:1]) == len(d) {
		return false
	}
	return luhnOK(d)
}

func luhnOK(d string) bool {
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

var ninoNever = map[string]bool{"BG": true, "GB": true, "NK": true, "KN": true, "TN": true, "NT": true, "ZZ": true}

func validNINO(m string) bool { return !ninoNever[m[:2]] }

const dniLetters = "TRWAGMYFPDXBNJZSQVHLCKE"

// validDNI: the letter is the number mod 23; a NIE starts with X, Y or Z, which stand for 0, 1 and 2.
func validDNI(m string) bool {
	m = strings.ReplaceAll(m, "-", "")
	num := m[:len(m)-1]
	if num[0] >= 'X' && num[0] <= 'Z' {
		num = string('0'+(num[0]-'X')) + num[1:]
	}
	n := 0
	for i := 0; i < len(num); i++ {
		n = n*10 + int(num[i]-'0')
	}
	return dniLetters[n%23] == m[len(m)-1]
}

// validCPF: 11 digits, not one repeated digit, and both check digits are right.
func validCPF(m string) bool {
	d := onlyDigits(m)
	if len(d) != 11 || strings.Count(d, d[:1]) == 11 {
		return false
	}
	check := func(n int) int {
		sum := 0
		for i := 0; i < n; i++ {
			sum += int(d[i]-'0') * (n + 1 - i)
		}
		r := 11 - sum%11
		if r >= 10 {
			return 0
		}
		return r
	}
	return check(9) == int(d[9]-'0') && check(10) == int(d[10]-'0')
}

// validNIR: the sex digit 1 or 2 (already in the pattern), a month 01-12 or one of the special codes (20 and over), and the two-digit key.
func validNIR(m string) bool {
	d := onlyDigits(m)
	if len(d) != 15 || strings.Count(d, d[:1]) == 15 {
		return false
	}
	month := int(d[3]-'0')*10 + int(d[4]-'0')
	if month < 1 || (month > 12 && month < 20) {
		return false
	}
	rem := 0
	for i := 0; i < 13; i++ {
		rem = (rem*10 + int(d[i]-'0')) % 97
	}
	key := int(d[13]-'0')*10 + int(d[14]-'0')
	return 97-rem == key
}

var (
	cfOdd = map[byte]int{'0': 1, '1': 0, '2': 5, '3': 7, '4': 9, '5': 13, '6': 15, '7': 17, '8': 19, '9': 21, 'A': 1, 'B': 0, 'C': 5, 'D': 7, 'E': 9, 'F': 13, 'G': 15, 'H': 17, 'I': 19, 'J': 21, 'K': 2, 'L': 4, 'M': 18, 'N': 20, 'O': 11, 'P': 3, 'Q': 6, 'R': 8, 'S': 12, 'T': 14, 'U': 16, 'V': 10, 'W': 22, 'X': 25, 'Y': 24, 'Z': 23}
)

// validCodiceFiscale: the 16th character is a letter worked out from the first 15 (odd positions through a table, even positions by value, mod 26).
func validCodiceFiscale(m string) bool {
	if len(m) != 16 {
		return false
	}
	sum := 0
	for i := 0; i < 15; i++ {
		c := m[i]
		if i%2 == 0 { // positions 1, 3, 5 ... in the usual way of counting
			sum += cfOdd[c]
		} else if c >= '0' && c <= '9' {
			sum += int(c - '0')
		} else {
			sum += int(c - 'A')
		}
	}
	return m[15] == byte('A'+sum%26)
}

// validNRIC: weights 2,7,6,5,4,3,2 over the seven digits, plus 4 for T and G (born in 2000 or later), then a letter table that differs for S/T and F/G.
func validNRIC(m string) bool {
	w := [7]int{2, 7, 6, 5, 4, 3, 2}
	sum := 0
	for i := 0; i < 7; i++ {
		sum += int(m[1+i]-'0') * w[i]
	}
	if m[0] == 'T' || m[0] == 'G' {
		sum += 4
	}
	table := "JZIHGFEDCBA"
	if m[0] == 'F' || m[0] == 'G' {
		table = "XWUTRQPNMLK"
	}
	return table[sum%11] == m[8]
}
