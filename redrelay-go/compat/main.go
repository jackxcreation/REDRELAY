// Command compat is a BETA stub for the shared RedRelay compat corpus.
//
// It reads the corpus path from the first argument so the harness wiring
// (path passing, file access) can be exercised today, but it does not
// execute corpus cases yet: the corpus format is shared with the other
// SDKs and the runner lands once that format is frozen. It never
// contacts a hub and never prints file contents (a corpus may sit next
// to credentials).
package main

import (
	"fmt"
	"os"
	"strings"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: go run ./compat <corpus-path>")
		os.Exit(2)
	}
	path := os.Args[1]
	data, err := os.ReadFile(path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "compat: read corpus: %v\n", err)
		os.Exit(1)
	}
	lines := 0
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) != "" {
			lines++
		}
	}
	fmt.Printf("compat: corpus %s (%d bytes, %d non-empty lines) - runner not implemented yet (beta stub)\n",
		path, len(data), lines)
}
