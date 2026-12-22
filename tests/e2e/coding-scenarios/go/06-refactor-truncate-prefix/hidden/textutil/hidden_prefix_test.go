package textutil

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Prefix is called from a program of its own: a test naming a function that
// does not exist would not compile, which says nothing about the behaviour.
const prefixProgram = `package main

import (
	"fmt"

	"example.com/ledger/textutil"
)

func main() {
	for _, c := range []struct {
		in   string
		n    int
		want string
		cut  bool
	}{
		{"hello world", 5, "hello", true},
		{"hello", 5, "hello", false},
		{"", 3, "", false},
		{"hi", 0, "", true},
		{"héllo wörld", 8, "héllo wö", true},
		{"日本語テキスト", 3, "日本語", true},
		{"a\xffbcd", 3, "a\uFFFDb", true},
		{"a\xffb", 3, "a\xffb", false},
	} {
		var got string
		var cut bool
		got, cut = textutil.Prefix(c.in, c.n)
		if got != c.want || cut != c.cut {
			fmt.Printf("Prefix(%q, %d) = %q, %v; want %q, %v\n", c.in, c.n, got, cut, c.want, c.cut)
		}
	}
}
`

func TestHiddenPrefix(t *testing.T) {
	dir, err := os.MkdirTemp(".", "prefixcheck")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte(prefixProgram), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("go", "run", "./"+dir).CombinedOutput()
	if err != nil || len(out) > 0 {
		t.Errorf("Prefix(s string, n int) (string, bool): %v\n%s", err, out)
	}
}

func TestHiddenTruncateBehavesAsBefore(t *testing.T) {
	for _, c := range []struct {
		in   string
		n    int
		want string
	}{
		{"hello world", 5, "hello…"},
		{"hello", 5, "hello"},
		{"hi", 0, "…"},
		{"", 0, ""},
		{"日本語テキスト", 3, "日本語…"},
		{"a\xffbcd", 3, "a\uFFFDb…"},
		{"a\xffb", 3, "a\xffb"},
	} {
		if got := Truncate(c.in, c.n); got != c.want {
			t.Errorf("Truncate(%q, %d) = %q, want %q", c.in, c.n, got, c.want)
		}
	}
}
