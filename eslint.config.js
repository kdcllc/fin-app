import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

const BUSINESS_MESSAGE =
  "Business code is imported only by src/modules/built-in.ts and src/core/index.ts. Go through a module in src/modules/ instead.";

/** Business-owned files outside src/core. */
const BUSINESS_UI_FILES = [
  "src/modules/business/**",
  "src/pages/business/**",
  "src/pages/settings/BusinessSettingsSection.tsx",
  "src/pages/chat/BusinessActionCard.tsx",
  "src/invoice-files.ts",
];

/** Business-owned files inside src/core: the whole src/core/business/ folder. */
const BUSINESS_CORE_FILES = ["src/core/business/**"];

const CORE_DEEP = {
  group: ["**/core/*", "**/core/*/**"],
  message:
    "Import from the core public entry (src/core) only — deep imports into core are forbidden.",
};

const BUSINESS_FROM_OUTSIDE_CORE = {
  regex:
    "(?:(?:^|/)business(?:/|$)|(?:^|/)(?:BusinessSettingsSection|BusinessActionCard|invoice-files)(?:\\.tsx?)?$)",
  message: BUSINESS_MESSAGE,
};

const INVESTMENTS_MESSAGE =
  "Investments module code is imported only by src/modules/built-in.ts and src/pages/RegisterPage.tsx.";

/** Investments module files, and the one page outside the module that may import them. */
const INVESTMENTS_FILES = ["src/modules/investments/**"];
const INVESTMENTS_IMPORTERS = ["src/pages/RegisterPage.tsx"];

const INVESTMENTS_FROM_OUTSIDE = {
  regex: "(?:^|/)modules/investments(?:/|$)|^\\./investments(?:/|$)",
  message: INVESTMENTS_MESSAGE,
};

// Shared core (everything in src/core outside src/core/business/) may not import the Business
// folder: ./business or ../business (and anything below it).
const BUSINESS_FROM_CORE = {
  regex: "^(?:\\.\\.?/)+business(?:/|$)",
  message: BUSINESS_MESSAGE,
};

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
  // Core boundary (src/core/README.md): everything outside src/core imports
  // core ONLY via its public entry (src/core/index.ts) — deep imports into
  // adapters/repositories/SQL modules are forbidden.
  // Module boundary: Business-owned files are imported only by
  // src/modules/built-in.ts and src/core/index.ts. Flat config replaces
  // rule options per file, so every block below carries ALL patterns that
  // apply to its files.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      ...BUSINESS_UI_FILES,
      ...INVESTMENTS_FILES,
      ...INVESTMENTS_IMPORTERS,
      "src/modules/built-in.ts",
      "src/core/**",
    ],
    rules: restrict([CORE_DEEP, BUSINESS_FROM_OUTSIDE_CORE, INVESTMENTS_FROM_OUTSIDE]),
  },
  {
    // The Investments module and its one named importer: no deep core, no Business code.
    files: [...INVESTMENTS_FILES, ...INVESTMENTS_IMPORTERS],
    rules: restrict([CORE_DEEP, BUSINESS_FROM_OUTSIDE_CORE]),
  },
  {
    files: [...BUSINESS_UI_FILES, "src/modules/built-in.ts"],
    rules: restrict([CORE_DEEP]),
  },
  {
    // Non-Business files in src/core: may not import the src/core/business folder.
    files: ["src/core/**/*.{ts,tsx}"],
    ignores: [...BUSINESS_CORE_FILES, "src/core/index.ts"],
    rules: restrict([BUSINESS_FROM_CORE, BUSINESS_FROM_OUTSIDE_CORE]),
  },
  prettier,
);
