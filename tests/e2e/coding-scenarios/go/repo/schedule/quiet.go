package schedule

import (
	"fmt"
	"slices"
	"strings"
	"time"
)

var dayNames = []string{"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"}

// Quiet reports whether no job may start at t. The quiet hours are written as
// "22:00-07:00", with the days they start on in front when they do not apply
// every day: "Fri,Sat 22:00-07:00".
func Quiet(hours string, t time.Time) (bool, error) {
	if hours == "" {
		return false, nil
	}
	days := dayNames
	if list, rest, ok := strings.Cut(hours, " "); ok {
		days, hours = strings.Split(list, ","), rest
		for _, day := range days {
			if !slices.Contains(dayNames, day) {
				return false, fmt.Errorf("schedule: invalid day %q", day)
			}
		}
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
	today := slices.Contains(days, dayNames[t.Weekday()])
	yesterday := slices.Contains(days, dayNames[(t.Weekday()+6)%7])
	if start <= end {
		return today && now >= start && now < end, nil
	}
	return today && now >= start || yesterday && now < end, nil
}

func minuteOfDay(clock string) (int, error) {
	t, err := time.Parse("15:04", clock)
	if err != nil {
		return 0, fmt.Errorf("schedule: invalid time %q", clock)
	}
	return t.Hour()*60 + t.Minute(), nil
}
