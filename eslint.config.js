import eslint from "@eslint/js";
import tsEslint from "typescript-eslint";

const parserOptions = Object.freeze({
  projectService: true,
  tsconfigRootDir: import.meta.dirname,
  sourceType: "module",
  ecmaVersion: 2023,
});

/**
 * @type {import("eslint").Linter.Config[]}
 */
export default [
  {
    ignores: ["**/node_modules", "dist", "coverage"],
  },
  eslint.configs.recommended,
  ...tsEslint.configs.recommendedTypeChecked,
  {
    files: ["**/*.ts", "**/*.mts", "**/*.cts", "**/*.js", "**/*.mjs", "**/*.cjs"],
    languageOptions: {
      globals: {
        Atomics: "readonly",
        SharedArrayBuffer: "readonly",
      },
      parserOptions,
    },
    rules: {},
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  {
    files: ["bench/**/*.js"],
    languageOptions: {
      globals: {
        URL: "readonly",
        clearInterval: "readonly",
        console: "readonly",
        performance: "readonly",
        process: "readonly",
        setInterval: "readonly",
      },
    },
  },
];
