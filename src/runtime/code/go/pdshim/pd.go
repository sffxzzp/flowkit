// Package pd is a small local stand-in for github.com/PipedreamHQ/pipedream-go.
// It exposes the parts workflows use: Steps, Export, Respond, Log and Flush.
package pd

import (
	"encoding/json"
	"fmt"
	"os"
)

// Steps holds the trigger event and the exports of every finished step.
var Steps map[string]interface{}

var exports = map[string]interface{}{}
var response map[string]interface{}

func init() {
	path := os.Getenv("PIPEDREAM_STEPS")
	if path == "" {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	_ = json.Unmarshal(data, &Steps)
}

// Export makes a value available to later steps.
func Export(key string, value interface{}) {
	exports[key] = value
}

// Respond sets the HTTP response for webhook-triggered workflows.
func Respond(res map[string]interface{}) {
	response = res
}

// Log prints to the step logs.
func Log(args ...interface{}) {
	fmt.Println(args...)
}

// Flush writes collected exports and response for the runtime to read.
func Flush() {
	out := map[string]interface{}{"exports": exports}
	if response != nil {
		if status, ok := response["status"]; ok {
			out["response"] = response
			_ = status
		} else {
			out["response"] = response
		}
	}
	data, err := json.Marshal(out)
	if err != nil {
		fmt.Fprintln(os.Stderr, "failed to encode result:", err)
		return
	}
	if err := os.WriteFile(os.Getenv("FLOWKIT_RESULT"), data, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, "failed to write result:", err)
	}
}
