package schedule

import (
	"fmt"
	"strings"
	"time"
)

// Quiet reports whether no job may start at t. The quiet hours are written as
// "22:00-07:00".
func Quiet(hours string, t time.Time) (bool, error) {
	if hours == "" {
		return false, nil
	}
	from, to, _ := strings.Cut(hours, "-")
	start, err := minuteOfDay(from)
	if err != nil {
		return false, err
	}
	end, err := minuteOfDay(to)
	if err != nil {
		return false, err
	}
	now := t.Hour()*60 + t.Minute()
	if start <= end {
		return now >= start && now < end, nil
	}
	return now >= start || now < end, nil
}

func minuteOfDay(clock string) (int, error) {
	t, err := time.Parse("15:04", clock)
	if err != nil {
		return 0, fmt.Errorf("schedule: invalid time %q", clock)
	}
	return t.Hour()*60 + t.Minute(), nil
}
