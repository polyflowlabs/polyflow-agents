// https://docs.expo.dev/guides/customizing-metro/
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// The UI runtime the phone puts beside every app the agent builds
// (`assets/app-ui/*.appui`, `docs/artifacts.md` §8.7) is a script and a
// stylesheet for a web view, not for this bundle. Under their own extension
// Metro ships them as assets — bytes on disk, fetched when an app is opened —
// instead of compiling a megabyte of someone else's JavaScript into the app.
config.resolver.assetExts.push('appui');

module.exports = config;
