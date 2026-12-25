import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

const CORE_DEEP = {
  group: ["**/core/*", "**/core/*/**"],
  message:
    "Import from the core public entry (src/core) only — deep imports into core are forbidden.",
};

/**
 * Installable modules, each owning a core folder and a UI folder. A file outside both may not
 * import either: only src/core/index.ts reaches a core folder and only src/modules/built-in.ts a
 * module folder. `segment` matches the module's folder names in an import specifier.
 */
const MODULES = [
  {
    name: "Business",
    core: "src/core/business/**",
    ui: "src/modules/business/**",
    segment: "business",
  },
  {
    name: "Privacy",
    core: "src/core/privacy/**",
    ui: "src/modules/data-brokers/**",
    segment: "(?:privacy|data-brokers)",
  },
  {
    name: "Investments",
    core: "src/core/investments/**",
    ui: "src/modules/investments/**",
    segment: "investments",
  },
];

function importOf(m) {
  return {
    regex: `(?:^|/)${m.segment}(?:/|$)`,
    message: `${m.name} code is imported only by src/modules/built-in.ts and src/core/index.ts. Go through a module in src/modules/ instead.`,
  };
}

const EXEMPT_IMPORTERS = ["src/modules/built-in.ts", "src/core/index.ts"];

/** The UTC day of "now" is tomorrow on a US evening; today must be the local date. */
const NO_UTC_TODAY = {
  selector:
    "CallExpression[callee.property.name=/^(slice|split|substring)$/][callee.object.callee.property.name='toISOString'][callee.object.callee.object.type='NewExpression'][callee.object.callee.object.arguments.length=0]",
  message: "This is the UTC date. Use localToday() from src/core instead.",
};

function restrict(patterns) {
  return { "no-restricted-imports": ["error", { patterns }] };
}

export default tseslint.config(
  { ignores: ["dist/", "src-tauri/target/", "node_modules/", "_memory/"] },
  {
    files: ["src/**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommended,
      reactHooks.configs.flat["recommended-latest"],
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    rules: { "no-restricted-syntax": ["error", NO_UTC_TODAY] },
  },
  {
    files: ["tests/**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommended,
      reactHooks.configs.flat["recommended-latest"],
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    // The data layer never logs: errors are returned or thrown, not printed.
    files: ["src/core/**/*.{ts,tsx}"],
    rules: { "no-console": "error" },
  },
  // Core boundary (src/core/README.md): everything outside src/core imports
  // core ONLY via its public entry (src/core/index.ts) — deep imports into
  // adapters/repositories/SQL modules are forbidden.
  // Module boundary: a module's core and UI folders are imported only from inside those
  // folders, except by src/modules/built-in.ts and src/core/index.ts. Flat config replaces
  // rule options per file, so every block carries ALL patterns that apply to its files.
  {
    // Everything outside src/core that no module owns: no deep core, no module code.
    files: ["src/**/*.{ts,tsx}"],
    ignores: [...MODULES.flatMap((m) => [m.core, m.ui]), ...EXEMPT_IMPORTERS, "src/core/**"],
    rules: restrict([CORE_DEEP, ...MODULES.map(importOf)]),
  },
  {
    // src/help/topics/data-brokers.ts is a help topic, not the module: match its folder only.
    files: ["src/help/**/*.{ts,tsx}"],
    rules: restrict([
      CORE_DEEP,
      ...MODULES.map((m) =>
        m.name === "Privacy"
          ? { ...importOf(m), regex: "(?:^|/)(?:privacy|modules/data-brokers)(?:/|$)" }
          : importOf(m),
      ),
    ]),
  },
  ...MODULES.map((own) => ({
    // A module's UI folder: no deep core, no code of another module.
    files: [own.ui],
    rules: restrict([CORE_DEEP, ...MODULES.filter((m) => m !== own).map(importOf)]),
  })),
  ...MODULES.map((own) => ({
    // A module's core folder: no code of another module.
    files: [own.core],
    rules: restrict(MODULES.filter((m) => m !== own).map(importOf)),
  })),
  {
    // Shared core (src/core outside every module's core folder): no module code.
    files: ["src/core/**/*.{ts,tsx}"],
    ignores: [...MODULES.map((m) => m.core), "src/core/index.ts"],
    rules: restrict(MODULES.map(importOf)),
  },
  {
    files: ["src/modules/built-in.ts"],
    rules: restrict([CORE_DEEP]),
  },
  prettier,
);
