package schedule

import (
	"testing"
	"time"
)

type hiddenQuietCase struct {
	hours string
	day   int // of March 2026: the 6th is a Friday
	clock string
	want  bool
}

func hiddenQuietCheck(t *testing.T, cases []hiddenQuietCase) {
	t.Helper()
	for _, c := range cases {
		clock, err := time.Parse("15:04", c.clock)
		if err != nil {
			t.Fatal(err)
		}
		at := time.Date(2026, 3, c.day, clock.Hour(), clock.Minute(), 0, 0, time.UTC)
		if got, err := Quiet(c.hours, at); err != nil || got != c.want {
			t.Errorf("Quiet(%q, %s) = %v, %v; want %v", c.hours, at.Format("Mon 15:04"), got, err, c.want)
		}
	}
}

func TestHiddenQuietOnSomeDays(t *testing.T) {
	hiddenQuietCheck(t, []hiddenQuietCase{
		{"Fri 22:00-07:00", 6, "23:00", true},
		{"Fri 22:00-07:00", 7, "06:59", true},
		{"Fri 22:00-07:00", 7, "07:00", false},
		{"Fri 22:00-07:00", 6, "06:00", false},
		{"Fri 22:00-07:00", 7, "23:00", false},
		{"Fri,Sat 22:00-07:00", 8, "06:00", true},
		{"Fri,Sat 22:00-07:00", 8, "23:00", false},
		{"Sat 22:00-07:00", 8, "06:00", true},
		{"Sun 22:00-07:00", 9, "06:00", true},
		{"Fri 12:00-14:00", 6, "13:00", true},
		{"Fri 12:00-14:00", 7, "13:00", false},
	})
}

func TestHiddenQuietUnknownDayIsAnError(t *testing.T) {
	for _, hours := range []string{"Fry 22:00-07:00", "Fri,Xyz 22:00-07:00", "Fri 25:00-07:00"} {
		if got, err := Quiet(hours, time.Date(2026, 3, 6, 23, 0, 0, 0, time.UTC)); err == nil {
			t.Errorf("Quiet(%q) = %v, want an error", hours, got)
		}
	}
}

func TestHiddenQuietWithoutDaysIsAsBefore(t *testing.T) {
	hiddenQuietCheck(t, []hiddenQuietCase{
		{"", 6, "23:00", false},
		{"22:00-07:00", 6, "22:00", true},
		{"22:00-07:00", 6, "06:59", true},
		{"22:00-07:00", 6, "07:00", false},
		{"12:00-14:00", 6, "12:00", true},
		{"12:00-14:00", 6, "14:00", false},
		{"09:00-09:00", 6, "09:00", false},
		{"09:00-09:00", 6, "15:00", false},
	})
}
