package money

import "testing"

func TestHiddenThousandsSeparators(t *testing.T) {
	for in, want := range map[string]int64{
		"1,234.50": 123450, "-1,234.50": -123450, "12,345": 1234500, "123,456.7": 12345670, "1,234,567": 123456700,
	} {
		if got, err := Parse(in); err != nil || got != want {
			t.Errorf("Parse(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
}

func TestHiddenMisplacedSeparatorsAreInvalid(t *testing.T) {
	for _, in := range []string{"12,34", "1234,567", ",123", "1,,234", "1,234,", "1,2345", "1,234,56", "1.2,3", ","} {
		if got, err := Parse(in); err == nil {
			t.Errorf("Parse(%q) = %d, want an error", in, got)
		}
	}
}

func TestHiddenAmountsWithoutSeparatorsAreReadAsBefore(t *testing.T) {
	for in, want := range map[string]int64{"1234.5": 123450, "1234567": 123456700, "-7": -700, "1.": 100, "0.05": 5} {
		if got, err := Parse(in); err != nil || got != want {
			t.Errorf("Parse(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	if got := Format(123450); got != "1234.50" {
		t.Errorf("Format(123450) = %q, want %q", got, "1234.50")
	}
}
