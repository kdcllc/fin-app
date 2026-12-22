import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

const BUSINESS_MESSAGE =
  "Business code is imported only by src/modules/installed.ts and src/core/index.ts. Go through a module in src/modules/ instead.";

/** Business-owned file names in src/core (and src/core/repositories). */
const CORE_NAMES =
  "(?:agent-business-tools|business[^/]*|invoice[^/]*|estimates|time-log|tracker-import|receivables|collections|email|recurring)";

/** Business-owned files outside src/core. */
const BUSINESS_UI_FILES = [
  "src/modules/business/**",
  "src/pages/business/**",
  "src/pages/settings/BusinessSettingsSection.tsx",
  "src/pages/chat/BusinessActionCard.tsx",
  "src/invoice-files.ts",
];

/** Business-owned files inside src/core. */
const BUSINESS_CORE_FILES = [
  "src/core/agent-business-tools.ts",
  "src/core/business*.ts",
  "src/core/invoice*.ts",
  "src/core/estimates.ts",
  "src/core/time-log.ts",
  "src/core/tracker-import.ts",
  "src/core/receivables.ts",
  "src/core/collections.ts",
  "src/core/email.ts",
  "src/core/recurring.ts",
  "src/core/statements.ts",
  "src/core/repositories/business*.ts",
  "src/core/repositories/invoice*.ts",
  "src/core/repositories/estimates.ts",
  "src/core/repositories/time-log.ts",
  "src/core/repositories/collections.ts",
  "src/core/repositories/recurring.ts",
];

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
  "Investments module code is imported only by src/modules/installed.ts and src/pages/RegisterPage.tsx.";

/** Investments module files, and the one page outside the module that may import them. */
const INVESTMENTS_FILES = ["src/modules/investments/**"];
const INVESTMENTS_IMPORTERS = ["src/pages/RegisterPage.tsx"];

const INVESTMENTS_FROM_OUTSIDE = {
  regex: "(?:^|/)modules/investments(?:/|$)|^\\./investments(?:/|$)",
  message: INVESTMENTS_MESSAGE,
};

const BUSINESS_FROM_CORE_TOP = {
  regex: `^\\./(?:${CORE_NAMES}|statements|repositories/${CORE_NAMES})(?:\\.ts)?$`,
  message: BUSINESS_MESSAGE,
};

// Nested dirs (repositories/, adapters/): ../name is a src/core file, ./name a sibling.
const BUSINESS_FROM_CORE_NESTED = {
  regex: `^(?:\\.\\./(?:${CORE_NAMES}|statements|repositories/${CORE_NAMES})|\\./${CORE_NAMES})(?:\\.ts)?$`,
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
  // src/modules/installed.ts and src/core/index.ts. Flat config replaces
  // rule options per file, so every block below carries ALL patterns that
  // apply to its files.
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      ...BUSINESS_UI_FILES,
      ...INVESTMENTS_FILES,
      ...INVESTMENTS_IMPORTERS,
      "src/modules/installed.ts",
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
    files: [...BUSINESS_UI_FILES, "src/modules/installed.ts"],
    rules: restrict([CORE_DEEP]),
  },
  {
    // Non-Business files in src/core: may not import Business-owned core files.
    files: ["src/core/*.{ts,tsx}"],
    ignores: [...BUSINESS_CORE_FILES, "src/core/index.ts"],
    rules: restrict([BUSINESS_FROM_CORE_TOP, BUSINESS_FROM_OUTSIDE_CORE]),
  },
  {
    files: ["src/core/*/**/*.{ts,tsx}"],
    ignores: BUSINESS_CORE_FILES,
    rules: restrict([BUSINESS_FROM_CORE_NESTED, BUSINESS_FROM_OUTSIDE_CORE]),
  },
  prettier,
);
