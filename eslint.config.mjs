// @ts-check
import eslint from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores(["dist/**", "node_modules/**"]),
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // Strict: no `any`. Use precise types or `unknown` + narrowing.
      "@typescript-eslint/no-explicit-any": "error",
      // Dead code is an error (intentional unused are _-prefixed).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "no-case-declarations": "error",
      "no-useless-assignment": "error",
      "no-control-regex": "error",
      "preserve-caught-error": "error",
    },
  }
);
