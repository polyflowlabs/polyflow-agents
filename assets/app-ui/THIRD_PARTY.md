# Third-party code in the app UI runtime

`polyflow-ui-js.appui` and `polyflow-ui-css.appui` in this folder are built by
`scripts/build-app-ui.mjs` and shipped inside the phone app, which copies them
beside every app the agent builds as `polyflow-ui.js` and `polyflow-ui.css`
(`docs/artifacts.md` §8.7). This file is written by the same script.

## Bundled by name

| Package | Version | Licence | Copyright |
|---|---|---|---|
| @polyflowrobotics/ui-components | 0.0.9 | MIT (see the note below) | Polyflow Robotics |
| react | 19.3.0 | MIT | Meta Platforms, Inc. and affiliates |
| react-dom | 19.3.0 | MIT | Meta Platforms, Inc. and affiliates |
| scheduler | 0.26.0 | MIT | Meta Platforms, Inc. and affiliates |
| htm | 3.1.1 | Apache-2.0 | Google Inc. |
| @fortawesome/free-solid-svg-icons (the icons named in `scripts/app-ui/icons.mjs`) | 6.7.2 | icons CC BY 4.0, code MIT | Fonticons, Inc. |

The published `@polyflowrobotics/ui-components` package has no `license`
field and no licence file. Its owner, who is also this repository's, publishes
it as MIT.

## Bundled inside @polyflowrobotics/ui-components

The package is published as one pre-built file with its dependencies inside
it, and does not record their versions. What is in it was read from the file
itself (its licence comments and its code), not from a manifest:

| Code | Licence | Copyright |
|---|---|---|
| react-aria, react-aria-components, react-stately, @react-aria/\*, @react-stately/\*, @react-types/\*, @internationalized/\* | Apache-2.0 | Adobe |
| @tanstack/react-table, @tanstack/table-core | MIT | TanStack |
| @fortawesome/fontawesome-svg-core, @fortawesome/react-fontawesome | MIT | Fonticons, Inc. |
| Font Awesome Free 6 icons (the few the components draw) | CC BY 4.0 | Fonticons, Inc. |
| classnames | MIT | Jed Watson |
| prop-types, react-is, use-sync-external-store | MIT | Meta Platforms, Inc. and affiliates |
| object-assign | MIT | Sindre Sorhus |

## Notices

The licence comments that these packages carry are kept at the end of
`polyflow-ui-js.appui`.

Font Awesome Free icons are licensed under CC BY 4.0
(https://creativecommons.org/licenses/by/4.0/); see
https://fontawesome.com/license/free. The icons are used unmodified.

The full texts: MIT, https://opensource.org/license/mit ; Apache-2.0,
https://www.apache.org/licenses/LICENSE-2.0 . htm and the Adobe packages are
used unmodified, as published, and carry no NOTICE file.
