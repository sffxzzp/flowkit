import { defineWorkflow } from "../src/sdk/index.ts";

export default defineWorkflow({
  name: "go-step",
  description: "Go code step using pd.Steps and pd.Export (needs a Go toolchain).",
  triggers: [{ type: "manual" }],
  timeoutMs: 60_000,

  steps: [
    {
      name: "go-step",
      language: "go",
      code: `package main

import (
	"fmt"

	"github.com/PipedreamHQ/pipedream-go"
)

func main() {
	trigger, _ := pd.Steps["trigger"].(map[string]interface{})
	event, _ := trigger["event"].(map[string]interface{})
	name, _ := event["name"].(string)
	if name == "" {
		name = "world"
	}
	fmt.Println("go says hi to", name)
	pd.Export("greeting", "hello "+name)
}
`,
    },
  ],
});
