// Package money handles amounts as integer cents.
package money

import (
	"fmt"
	"strconv"
	"strings"
)

// Parse reads an amount such as "12.34", "-1.05", "7" or "1,234.50" into cents.
func Parse(s string) (int64, error) {
	negative := strings.HasPrefix(s, "-")
	whole, frac, _ := strings.Cut(strings.TrimPrefix(s, "-"), ".")
	if whole == "" || len(frac) > 2 {
		return 0, fmt.Errorf("money: invalid amount %q", s)
	}
	groups := strings.Split(whole, ",")
	for i, group := range groups {
		if i > 0 && len(group) != 3 || i == 0 && len(groups) > 1 && (group == "" || len(group) > 3) {
			return 0, fmt.Errorf("money: invalid amount %q", s)
		}
	}
	whole = strings.Join(groups, "")
	for len(frac) < 2 {
		frac += "0"
	}
	w, err := strconv.ParseInt(whole, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("money: invalid amount %q", s)
	}
	f, err := strconv.ParseInt(frac, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("money: invalid amount %q", s)
	}
	cents := w*100 + f
	if negative {
		cents = -cents
	}
	return cents, nil
}
