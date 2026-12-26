// Command examples is a minimal RedRelay Go SDK smoke test.
//
// Set REDRELAY_URI first, e.g.:
//
//	REDRELAY_URI='redrelay://<token>@redrelay.onrender.com/0?app=go-example' go run ./examples
package main

import (
	"context"
	"fmt"
	"log"
	"time"

	redrelay "github.com/jackxcreation/redrelay-go"
)

func main() {
	client, err := redrelay.NewFromEnv(redrelay.WithTimeout(10 * time.Second))
	if err != nil {
		log.Fatalf("config: %v (set REDRELAY_URI)", err)
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	pong, err := client.Ping(ctx)
	if err != nil {
		log.Fatalf("ping: %v", err)
	}
	fmt.Println("PING ->", pong)

	if _, err := client.Set(ctx, "hello", "from-go", redrelay.WithEX(60)); err != nil {
		log.Fatalf("set: %v", err)
	}
	value, err := client.Get(ctx, "hello")
	if err != nil {
		log.Fatalf("get: %v", err)
	}
	fmt.Println("GET hello ->", value)

	results, err := client.Pipeline(ctx, [][]any{
		{"INCR", "counter"},
		{"HSET", "user:1", "name", "jack"},
		{"HGETALL", "user:1"},
	})
	if err != nil {
		log.Fatalf("pipeline: %v", err)
	}
	fmt.Println("PIPELINE ->", results)
}
