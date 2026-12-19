import { runBashCode } from "./bash.ts";
import { runGoCode } from "./go.ts";
import { runNodeCode } from "./node.ts";
import { runPythonCode } from "./python.ts";
import type { CodeRunInput, CodeRunResult } from "./types.ts";

export type { CodeRunInput, CodeRunResult } from "./types.ts";

export type Language = "node" | "python" | "bash" | "go";

export function normalizeLanguage(language: string): Language {
  switch (language.toLowerCase()) {
    case "node":
    case "nodejs":
    case "js":
    case "javascript":
    case "ts":
    case "typescript":
      return "node";
    case "python":
    case "python3":
    case "py":
      return "python";
    case "bash":
    case "sh":
    case "shell":
      return "bash";
    case "go":
    case "golang":
      return "go";
    default:
      throw new Error(`unsupported language "${language}" (use node, python, bash or go)`);
  }
}

export async function runCode(input: CodeRunInput): Promise<CodeRunResult> {
  switch (normalizeLanguage(input.language)) {
    case "node":
      return runNodeCode(input);
    case "python":
      return runPythonCode(input);
    case "bash":
      return runBashCode(input);
    case "go":
      return runGoCode(input);
  }
}
