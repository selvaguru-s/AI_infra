# National identity numbers (M10)

The rule layer of the personal-data guardrail (`gateway/internal/mask/ids.go`) finds the identity numbers of a few countries. It is code only (no model, no download): a pattern, then the number's own check,
so that order numbers, dates, phone numbers and a random run of digits are left alone. A found number is replaced by a placeholder (`[SSN]`, `[NINO]`, `[DNI]`, `[CPF]`, `[NIR]`, `[CODICE_FISCALE]`,
`[SIN]`, `[NRIC]`) or only counted, like every other kind, depending on the guardrail's mode.

| Country | Number | Placeholder | What must be there | The check |
|---|---|---|---|---|
| India | Aadhaar (earlier) | `[AADHAAR]` | 12 digits | Verhoeff |
| India | PAN (earlier) | `[PAN]` | `AAAAA9999A` | holder-type letter |
| United States | Social Security number | `[SSN]` | `123-45-6789`, dashes required | area not 000, 666 or 9xx; group not 00; serial not 0000 |
| United Kingdom | National Insurance number | `[NINO]` | `AB123456C`, spaces allowed | letters that are never issued are refused; the last letter A to D |
| Spain | DNI and NIE | `[DNI]` | 8 digits and a letter, or X/Y/Z, 7 digits and a letter | the letter is the number mod 23 |
| Brazil | CPF | `[CPF]` | `123.456.789-09`; 11 plain digits only when the word "cpf" is in the text | two check digits; not one repeated digit |
| France | NIR (sécurité sociale) | `[NIR]` | 15 digits starting 1 or 2, spaces allowed | month 01 to 12 (or 20 and over); key = 97 - (first 13 digits mod 97) |
| Italy | Codice fiscale | `[CODICE_FISCALE]` | 16 characters | the 16th is a check letter |
| Canada | Social Insurance Number | `[SIN]` | `123 456 789` or with dashes (separators required) | Luhn; first digit not 0 or 8 |
| Singapore | NRIC and FIN | `[NRIC]` | S, T, F or G, 7 digits, a letter | the letter from a weighted sum (the M series is not covered) |

What it does not do: a number written without the separators a rule needs (an SSN as nine plain digits, a SIN as one run), spelled out in words, or in a country not listed is not found. Germany's tax number, Mexico's CURP,
Australia's TFN and passport numbers are not covered. Where a rule accepts plain digits (the NIR), about 1 in 100 random 15-digit numbers that start with 1 or 2 and have a plausible month would also pass the check
and be hidden: that is the price of finding a number that has no separators.

Tests: `gateway/internal/mask/ids_test.go` has the sample numbers of each scheme (published ones where there is one, otherwise worked out with the scheme's own check) and the look-alikes that must stay untouched.

Cost: text without digits is not slowed down. Text with ordinary numbers in it (prices, dates, order numbers) is checked with cheap shape tests before any regular expression runs; on this development machine 10 KB of such text takes about
0.15 ms (it took 0.05 ms before these rules; a first version without the shape tests took 0.8 ms).
