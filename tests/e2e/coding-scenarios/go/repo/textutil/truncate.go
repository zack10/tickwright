// Package textutil formats text for display.
package textutil

// Prefix returns the first n characters of s, and whether that cut anything.
func Prefix(s string, n int) (string, bool) {
	runes := []rune(s)
	if len(runes) <= n {
		return s, false
	}
	return string(runes[:n]), true
}

// Truncate shortens s to at most n characters, adding "…" when it cut anything.
func Truncate(s string, n int) string {
	prefix, cut := Prefix(s, n)
	if !cut {
		return s
	}
	return prefix + "…"
}
