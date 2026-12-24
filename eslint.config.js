// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require("eslint-config-expo/flat");

module.exports = defineConfig([
  expoConfig,
  {
    // `vendor/hermes/reference` is another project's source, kept to read, not
    // to build: it imports modules that are not here.
    ignores: ["dist/*", "vendor/hermes/reference/*"],
  },
  {
    // Two rules that arrived with Expo SDK 58's lint config (the React
    // Compiler's). They flag patterns this code used long before them: refs
    // read while rendering and state set in an effect. Each is worth looking
    // at, none was a bug found in the move to SDK 58, and rewriting forty of
    // them inside an SDK upgrade would bury the upgrade. Warnings until they
    // are gone through one by one.
    rules: {
      "react-hooks/refs": "warn",
      "react-hooks/set-state-in-effect": "warn",
    },
  }
]);
