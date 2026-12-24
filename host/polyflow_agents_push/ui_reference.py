"""What `app_ui_reference` answers: the UI runtime's components, as published.

Written by `scripts/build-app-ui.mjs` from the type declarations of
@polyflowrobotics/ui-components 0.1.0 and from `scripts/app-ui/reference.mjs` — do not edit;
rebuild. Every example here is rendered by `__tests__/unit/app-ui-runtime.test.ts`
against the built runtime.
"""

import json

REFERENCE = json.loads(r'''{
 "version": "0.1.0-r1",
 "library": "@polyflowrobotics/ui-components 0.1.0",
 "guide": {
  "setup": [
   "The phone puts two files beside every app: polyflow-ui.css and polyflow-ui.js. Do not put files with those names in `files`; just link them.",
   "In index.html: <link rel=\"stylesheet\" href=\"polyflow-ui.css\"> in the head, and <script src=\"polyflow-ui.js\"></script> before your own <script src=\"app.js\"></script> at the end of the body. A page in a folder links ../polyflow-ui.js.",
   "There is no build step and no JSX. Write markup with the `html` tagged template: html`<${Button} variant=\"primary\" onPress=${save}>Save<//>`. A component goes in as ${Name}, a value as name=${value}, and <//> closes a component.",
   "The theme (light or dark) follows the phone on its own, and the bottom of the page is kept clear of the home indicator. Do not set a page background."
  ],
  "globals": {
   "html": "Tagged template that makes React elements (htm bound to React.createElement).",
   "React": "React 19: React.useState, React.useEffect, React.useMemo, React.useRef …",
   "ReactDOM": "{ createRoot, createPortal, flushSync }. PolyflowApp.mount covers the usual case.",
   "PolyflowUI": "The components: const { Button, TextField, Card } = PolyflowUI.",
   "PolyflowIcons": "Icons for `icon` props: PolyflowIcons.trash, PolyflowIcons.plus … (listed under \"icons\").",
   "PolyflowApp": "Helpers, below."
  },
  "helpers": {
   "PolyflowApp.mount(App)": "Draws the component into <div id=\"root\"> (made if missing). Call it once, last.",
   "PolyflowApp.useStored(key, initial)": "Like React.useState, but the value is kept with polyflow.storage, so it is still there next time. Returns [value, setValue, ready]; ready is false until the stored value has loaded. The value is any JSON, 64 KB at most.",
   "PolyflowApp.useOverlayState()": "The `state` a Modal needs: { isOpen, open(), close(), toggle(), setOpen(bool) }.",
   "PolyflowApp.useToast()": "Returns toast({ title, description?, variant?, delay? }) to show a short message.",
   "PolyflowApp.useTheme()": "\u0027light\u0027 or \u0027dark\u0027, re-rendering when the phone\u0027s theme changes."
  },
  "layout": {
   "pf-page": "On the outermost element: a padded column, 16px between children.",
   "pf-stack": "A column, 12px between children.",
   "pf-row": "A row, centred, 12px between children.",
   "pf-grow": "Takes the remaining width in a pf-row.",
   "pf-title": "A screen title (24px).",
   "pf-muted": "Secondary text colour."
  },
  "notes": [
   "Buttons take onPress, not onClick. Disabled is isDisabled. A checked switch or checkbox is isSelected.",
   "variant is one of \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027, as a plain string.",
   "The library styles bare tags: h1 to h4 are very large (96, 64, 48 and 32px), so use class=\"pf-title\", PageHeader, or h5/h6 for headings; p is 16px.",
   "Use the CSS variables for your own styles, so they follow the theme: --backgroundColor, --backgroundColorSecondary, --backgroundColorTertiary, --fontColor, --fontColorSecondary, --fontColorMuted, --borderColor, --hoverColor, --primary500 (also secondary, success, warning, error, gray; 25 to 900), --borderRadiusMd, --shadowSm.",
   "Plain HTML, CSS and JavaScript still work, with or without these files."
  ],
  "example": {
   "index.html": "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Shopping</title>\n<link rel=\"stylesheet\" href=\"polyflow-ui.css\">\n</head>\n<body>\n<div id=\"root\"></div>\n<script src=\"polyflow-ui.js\"></script>\n<script src=\"app.js\"></script>\n</body>\n</html>",
   "app.js": "const { Button, Card, Checkbox, TextField } = PolyflowUI;\n\nfunction App() {\n  const [items, setItems, ready] = PolyflowApp.useStored(\u0027items\u0027, []);\n  const [text, setText] = React.useState(\u0027\u0027);\n  const [field, setField] = React.useState(0);\n\n  function add() {\n    if (!text.trim()) return;\n    setItems([...items, { name: text.trim(), done: false }]);\n    setText(\u0027\u0027);\n    setField(field + 1);\n  }\n\n  return html`\n    <main class=\"pf-page\">\n      <div class=\"pf-title\">Shopping</div>\n      <div class=\"pf-row\">\n        <${TextField} key=${field} className=\"pf-grow\" aria-label=\"Item\" placeholder=\"Add an item\" onChange=${setText} />\n        <${Button} variant=\"primary\" onPress=${add}>Add<//>\n      </div>\n      <${Card} className=\"\" gap=${8}>\n        ${ready && items.length === 0 ? html`<p class=\"pf-muted\">Nothing yet.</p>` : null}\n        ${items.map((item, index) => html`\n          <${Checkbox} key=${index} isSelected=${item.done}\n            onChange=${done => setItems(items.map((other, at) => (at === index ? { ...other, done } : other)))}>${item.name}<//>`)}\n      <//>\n    </main>`;\n}\n\nPolyflowApp.mount(App);"
  }
 },
 "enums": {
  "Size": [
   "small",
   "regular"
  ],
  "Theme": [
   "dark",
   "light"
  ],
  "Style": [
   "standard",
   "flat",
   "outline"
  ],
  "Variant": [
   "primary",
   "secondary",
   "success",
   "error",
   "warning",
   "gray",
   "transparent"
  ],
  "Orientation": [
   "row",
   "column"
  ]
 },
 "icons": [
  "arrowDown",
  "arrowLeft",
  "arrowRight",
  "arrowUp",
  "bars",
  "bell",
  "bolt",
  "book",
  "bookmark",
  "calendar",
  "camera",
  "cartShopping",
  "chartSimple",
  "check",
  "chevronDown",
  "chevronLeft",
  "chevronRight",
  "chevronUp",
  "circleCheck",
  "circleInfo",
  "circleXmark",
  "clock",
  "cloud",
  "copy",
  "dollarSign",
  "download",
  "dumbbell",
  "ellipsis",
  "ellipsisVertical",
  "envelope",
  "eye",
  "eyeSlash",
  "filter",
  "fire",
  "flag",
  "floppyDisk",
  "gear",
  "heart",
  "house",
  "image",
  "link",
  "list",
  "locationDot",
  "lock",
  "magnifyingGlass",
  "minus",
  "moon",
  "paperPlane",
  "pause",
  "pen",
  "play",
  "plus",
  "question",
  "rotateRight",
  "share",
  "sort",
  "star",
  "stop",
  "sun",
  "tag",
  "trash",
  "triangleExclamation",
  "upload",
  "user",
  "utensils",
  "xmark"
 ],
 "components": {
  "Button": {
   "summary": "A button. The main control.",
   "props": {
    "variant": {
     "type": "Variant",
     "note": "The colour: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027. Without it the button is plain."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "children": {
     "type": "React.ReactNode"
    },
    "className": {
     "type": "string",
     "note": "Extra classes, for example pf-grow."
    },
    "selected": {
     "type": "boolean",
     "note": "true to draw it as the chosen one of a group."
    },
    "onPress": {
     "note": "Called when the button is tapped. Use this, not onClick."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "type": {
     "note": "\u0027button\u0027 (default), \u0027submit\u0027 or \u0027reset\u0027."
    },
    "aria-label": {
     "note": "A name for a button that shows only an icon or a symbol."
    }
   },
   "example": "function Example() {\n  const { Button } = PolyflowUI;\n  const [taps, setTaps] = React.useState(0);\n\n  return html`\n    <div class=\"pf-row\">\n      <${Button} variant=\"primary\" onPress=${() => setTaps(taps + 1)}>Tapped ${taps}<//>\n      <${Button} variant=\"error\" isDisabled=${taps === 0} onPress=${() => setTaps(0)}>Reset<//>\n    </div>`;\n}"
  },
  "TextField": {
   "summary": "One line of text, with an optional label.",
   "props": {
    "icon": {
     "type": "IconDefinition",
     "note": "An icon inside the field: PolyflowIcons.magnifyingGlass."
    },
    "debounce": {
     "type": "number",
     "note": "Milliseconds to wait after typing before onChange is called."
    },
    "label": {
     "type": "ReactNode",
     "note": "Text above the field."
    },
    "description": {
     "type": "string",
     "note": "Small help text under the field."
    },
    "errorMessage": {
     "type": "string",
     "note": "Shown under the field while isInvalid is true."
    },
    "onChange": {
     "type": "(value: string) => void",
     "note": "Called with the new text (a string, not an event)."
    },
    "placeholder": {
     "type": "string",
     "note": "Shown while the field is empty."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "defaultValue": {
     "note": "The starting text. Prefer this to `value`: read the text from onChange."
    },
    "value": {
     "note": "The text, if you control it. To empty the field after a submit it is simpler to give the field a new `key`."
    },
    "type": {
     "note": "\u0027text\u0027 (default), \u0027email\u0027, \u0027password\u0027, \u0027search\u0027, \u0027tel\u0027, \u0027url\u0027."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "isRequired": {
     "note": "true to mark the label as required."
    },
    "isInvalid": {
     "note": "true to show errorMessage."
    },
    "name": {
     "note": "The name of the field in a form."
    },
    "aria-label": {
     "note": "A name for the field when it has no label."
    }
   },
   "example": "function Example() {\n  const { TextField, Button } = PolyflowUI;\n  const [name, setName] = React.useState(\u0027\u0027);\n  const [greeting, setGreeting] = React.useState(\u0027\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${TextField} label=\"Your name\" placeholder=\"Ada\" onChange=${setName} />\n      <${Button} variant=\"primary\" isDisabled=${!name.trim()} onPress=${() => setGreeting(\u0027Hello, \u0027 + name.trim())}>Greet<//>\n      <p>${greeting}</p>\n    </div>`;\n}"
  },
  "TextArea": {
   "summary": "Several lines of text, with an optional label.",
   "props": {
    "debounce": {
     "type": "number",
     "note": "Milliseconds to wait after typing before onChange is called."
    },
    "label": {
     "type": "ReactNode",
     "note": "Text above the field."
    },
    "description": {
     "type": "string",
     "note": "Small help text under the field."
    },
    "errorMessage": {
     "type": "string",
     "note": "Shown under the field while isInvalid is true."
    },
    "onChange": {
     "type": "(value: string) => void",
     "note": "Called with the new text (a string, not an event)."
    },
    "placeholder": {
     "type": "string",
     "note": "Shown while the field is empty."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "rows": {
     "type": "number",
     "note": "How many lines tall. Default 4."
    },
    "resize": {
     "type": "\"none\" | \"vertical\" | \"horizontal\" | \"both\"",
     "note": "Whether the person can drag it larger: \u0027none\u0027, \u0027vertical\u0027, \u0027horizontal\u0027 or \u0027both\u0027."
    },
    "defaultValue": {
     "note": "The starting text. Prefer this to `value`: read the text from onChange."
    },
    "value": {
     "note": "The text, if you control it."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "isRequired": {
     "note": "true to mark the label as required."
    },
    "isInvalid": {
     "note": "true to show errorMessage."
    },
    "name": {
     "note": "The name of the field in a form."
    },
    "aria-label": {
     "note": "A name for the field when it has no label."
    }
   },
   "example": "function Example() {\n  const { TextArea } = PolyflowUI;\n  const [note, setNote] = React.useState(\u0027\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${TextArea} label=\"Note\" placeholder=\"What happened today?\" rows=${3} resize=\"none\" onChange=${setNote} />\n      <p class=\"pf-muted\">${note.length} characters</p>\n    </div>`;\n}"
  },
  "NumberField": {
   "summary": "A number, typed or stepped with − and + buttons.",
   "props": {
    "label": {
     "type": "ReactNode",
     "note": "Text above the field."
    },
    "description": {
     "type": "string",
     "note": "Small help text under the field."
    },
    "showIncrement": {
     "type": "boolean",
     "note": "true to show the + button."
    },
    "showDecrement": {
     "type": "boolean",
     "note": "true to show the − button."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "unit": {
     "type": "string"
    },
    "onChange": {
     "type": "(value: number) => void",
     "note": "Called with the new number when the field loses focus or a step button is tapped."
    },
    "value": {
     "note": "The number, if you control it."
    },
    "defaultValue": {
     "note": "The starting number."
    },
    "minValue": {
     "note": "The smallest number allowed."
    },
    "maxValue": {
     "note": "The largest number allowed."
    },
    "step": {
     "note": "How much one step is. Default 1."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "isRequired": {
     "note": "true to mark the label as required."
    },
    "formatOptions": {
     "note": "Intl.NumberFormat options, for example { style: \u0027currency\u0027, currency: \u0027USD\u0027 }."
    },
    "aria-label": {
     "note": "A name for the field when it has no label."
    }
   },
   "example": "function Example() {\n  const { NumberField } = PolyflowUI;\n  const [cups, setCups] = React.useState(2);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${NumberField} label=\"Cups of water\" value=${cups} onChange=${setCups} minValue=${0} maxValue=${20} showDecrement showIncrement />\n      <p>${cups * 250} ml</p>\n    </div>`;\n}"
  },
  "Checkbox": {
   "summary": "A tick box.",
   "props": {
    "label": {
     "type": "string",
     "note": "A heading above the box. For the text beside the box, use children."
    },
    "children": {
     "type": "ReactNode",
     "note": "The text beside the box."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "isSelected": {
     "note": "true when ticked, if you control it."
    },
    "defaultSelected": {
     "note": "true to start ticked."
    },
    "onChange": {
     "note": "Called with true or false."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "isIndeterminate": {
     "note": "true to show a dash, for \"some of them\"."
    },
    "aria-label": {
     "note": "A name for a box with no text."
    }
   },
   "example": "function Example() {\n  const { Checkbox } = PolyflowUI;\n  const [done, setDone] = React.useState(false);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Checkbox} isSelected=${done} onChange=${setDone}>Water the plants<//>\n      <p>${done ? \u0027Done\u0027 : \u0027Not done yet\u0027}</p>\n    </div>`;\n}"
  },
  "Switch": {
   "summary": "An on/off switch.",
   "props": {
    "description": {
     "type": "string",
     "note": "Small help text under the switch."
    },
    "children": {
     "type": "ReactNode",
     "note": "The text beside the switch."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "isSelected": {
     "note": "true when on, if you control it."
    },
    "defaultSelected": {
     "note": "true to start on."
    },
    "onChange": {
     "note": "Called with true or false."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "aria-label": {
     "note": "A name for a switch with no text."
    }
   },
   "example": "function Example() {\n  const { Switch } = PolyflowUI;\n  const [on, setOn] = React.useState(true);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Switch} isSelected=${on} onChange=${setOn} description=\"One a day, at nine.\">Reminders<//>\n      <p>Reminders are ${on ? \u0027on\u0027 : \u0027off\u0027}</p>\n    </div>`;\n}",
   "notes": "In this version the text goes in children; `label` and `onToggle` are declared but not used."
  },
  "Select": {
   "summary": "Pick one from a list that opens. Its options are SelectItem.",
   "props": {
    "label": {
     "type": "React.ReactNode",
     "note": "Text above the control."
    },
    "errorMessage": {
     "type": "string",
     "note": "Shown under the control while isInvalid is true."
    },
    "children": {
     "type": "React.ReactNode | ((item: T) => React.ReactNode)",
     "note": "SelectItem elements, each with an id: <${SelectItem} id=\"tea\">Tea<//>."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "zoomScale": {
     "type": "number"
    },
    "variant": {
     "type": "Variant"
    },
    "selectedKey": {
     "note": "The id of the chosen SelectItem, if you control it."
    },
    "defaultSelectedKey": {
     "note": "The id chosen at the start."
    },
    "onSelectionChange": {
     "note": "Called with the id of the SelectItem that was picked."
    },
    "placeholder": {
     "note": "Shown when nothing is chosen."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "isRequired": {
     "note": "true to mark the label as required."
    },
    "isInvalid": {
     "note": "true to show errorMessage."
    },
    "aria-label": {
     "note": "A name for the control when it has no label."
    }
   },
   "example": "function Example() {\n  const { Select, SelectItem } = PolyflowUI;\n  const [drink, setDrink] = React.useState(\u0027tea\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Select} label=\"Drink\" selectedKey=${drink} onSelectionChange=${setDrink}>\n        <${SelectItem} id=\"tea\">Tea<//>\n        <${SelectItem} id=\"coffee\">Coffee<//>\n        <${SelectItem} id=\"water\">Water<//>\n      <//>\n      <p>You chose ${drink}</p>\n    </div>`;\n}"
  },
  "Slider": {
   "summary": "A number picked by dragging.",
   "props": {
    "label": {
     "type": "string",
     "note": "Text above the slider. The current value is shown beside it."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "detent": {
     "type": "number"
    },
    "detentThreshold": {
     "type": "number"
    },
    "value": {
     "note": "The number, if you control it."
    },
    "defaultValue": {
     "note": "The starting number."
    },
    "onChange": {
     "note": "Called with the number while dragging."
    },
    "onChangeEnd": {
     "note": "Called with the number when the drag ends. The place to save."
    },
    "minValue": {
     "note": "Default 0."
    },
    "maxValue": {
     "note": "Default 100."
    },
    "step": {
     "note": "Default 1."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "aria-label": {
     "note": "A name for the slider when it has no label."
    }
   },
   "example": "function Example() {\n  const { Slider } = PolyflowUI;\n  const [volume, setVolume] = React.useState(40);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Slider} label=\"Volume\" value=${volume} onChange=${setVolume} minValue=${0} maxValue=${100} step=${5} />\n      <p>${volume < 50 ? \u0027Quiet\u0027 : \u0027Loud\u0027}</p>\n    </div>`;\n}"
  },
  "Tabs": {
   "summary": "Sections behind a row of tabs. Made of Tabs, TabList, Tab and TabPanel.",
   "props": {
    "selectedKey": {
     "note": "The id of the open tab, if you control it."
    },
    "defaultSelectedKey": {
     "note": "The id of the tab open at the start. Default: the first."
    },
    "onSelectionChange": {
     "note": "Called with the id of the tab that was opened."
    },
    "children": {
     "note": "One TabList holding Tab elements, then one TabPanel for each. A Tab and its TabPanel share an id."
    },
    "className": {
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { Tabs, TabList, Tab, TabPanel } = PolyflowUI;\n\n  return html`\n    <${Tabs} defaultSelectedKey=\"today\">\n      <${TabList} aria-label=\"Period\">\n        <${Tab} id=\"today\">Today<//>\n        <${Tab} id=\"week\">This week<//>\n      <//>\n      <${TabPanel} id=\"today\"><p>3 tasks today</p><//>\n      <${TabPanel} id=\"week\"><p>11 tasks this week</p><//>\n    <//>`;\n}"
  },
  "Card": {
   "summary": "A panel that groups things, laid out as a column or a row.",
   "props": {
    "orientation": {
     "type": "Orientation",
     "note": "\u0027column\u0027 (default) or \u0027row\u0027."
    },
    "gap": {
     "type": "number",
     "note": "Pixels between the children."
    },
    "children": {
     "type": "ReactElement | ReactElement[]",
     "required": true,
     "note": "What is inside."
    },
    "className": {
     "type": "string",
     "required": true,
     "note": "Required. Pass \"\" when there is nothing to add."
    }
   },
   "example": "function Example() {\n  const { Card, Button } = PolyflowUI;\n\n  return html`\n    <${Card} className=\"\" gap=${12}>\n      <h6>Morning run</h6>\n      <p class=\"pf-muted\">5 km along the river</p>\n      <${Button} variant=\"primary\" onPress=${() => {}}>Start<//>\n    <//>`;\n}"
  },
  "Alert": {
   "summary": "A one-line notice, with an optional icon.",
   "props": {
    "className": {
     "type": "string",
     "note": "Extra classes."
    },
    "icon": {
     "type": "IconProp",
     "note": "An icon at the start: PolyflowIcons.circleInfo."
    },
    "children": {
     "type": "string | ReactElement | ReactElement[]",
     "required": true,
     "note": "The text."
    }
   },
   "example": "function Example() {\n  const { Alert } = PolyflowUI;\n\n  return html`<${Alert} icon=${PolyflowIcons.circleInfo}>Saved on the host, so it is on every phone.<//>`;\n}",
   "notes": "In this version `variant` still has no effect on an Alert: it is always the plain style. Use a Pill or a toast for colour."
  },
  "Pill": {
   "summary": "A small rounded tag: a status or a category.",
   "props": {
    "children": {
     "type": "string | ReactElement | ReactElement[]",
     "required": true,
     "note": "The text."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { Pill } = PolyflowUI;\n\n  return html`\n    <div class=\"pf-row\">\n      <${Pill} variant=\"success\">Done<//>\n      <${Pill} variant=\"warning\">Due soon<//>\n      <${Pill} variant=\"gray\">Archived<//>\n    </div>`;\n}"
  },
  "Badge": {
   "summary": "A small count on the corner of whatever it wraps.",
   "props": {
    "children": {
     "type": "string | ReactElement | ReactElement[]",
     "required": true,
     "note": "The element the badge sits on. Required."
    },
    "text": {
     "type": "string",
     "note": "What the badge shows, for example \"3\"."
    },
    "size": {
     "type": "\"xs\" | \"sm\" | \"md\" | \"lg\"",
     "note": "\u0027xs\u0027, \u0027sm\u0027, \u0027md\u0027 (default) or \u0027lg\u0027."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    }
   },
   "example": "function Example() {\n  const { Badge, Button } = PolyflowUI;\n\n  return html`\n    <${Badge} text=\"3\" variant=\"error\">\n      <${Button} onPress=${() => {}}>Inbox<//>\n    <//>`;\n}"
  },
  "Meter": {
   "summary": "A bar that shows how much of something there is. Not interactive.",
   "props": {
    "label": {
     "type": "string",
     "note": "Text above the bar."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour of the bar: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    },
    "value": {
     "note": "The amount."
    },
    "minValue": {
     "note": "Default 0."
    },
    "maxValue": {
     "note": "Default 100."
    },
    "valueLabel": {
     "note": "Text to show instead of the percentage, for example \"6 of 8\"."
    },
    "aria-label": {
     "note": "A name for the bar when it has no label."
    }
   },
   "example": "function Example() {\n  const { Meter } = PolyflowUI;\n\n  return html`<${Meter} label=\"Daily goal\" value=${6} maxValue=${8} valueLabel=\"6 of 8\" variant=\"success\" />`;\n}"
  },
  "Label": {
   "summary": "The small bold text the fields use for their labels, on its own.",
   "props": {
    "isRequired": {
     "type": "boolean",
     "note": "true to add the required mark."
    },
    "children": {
     "type": "ReactNode",
     "note": "The text."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    }
   },
   "example": "function Example() {\n  const { Label } = PolyflowUI;\n\n  return html`<${Label}>Reminders<//>`;\n}"
  },
  "Link": {
   "summary": "A link, or text that acts when tapped.",
   "props": {
    "children": {
     "type": "string | ReactElement | ReactElement[]",
     "required": true,
     "note": "The text."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    },
    "href": {
     "note": "Another page of the app, like \"settings.html\". A web address is offered to the person to open in their browser."
    },
    "onPress": {
     "note": "Called when tapped."
    },
    "isDisabled": {
     "note": "true to disable."
    }
   },
   "example": "function Example() {\n  const { Link } = PolyflowUI;\n  const [shown, setShown] = React.useState(false);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Link} variant=\"primary\" onPress=${() => setShown(!shown)}>${shown ? \u0027Hide details\u0027 : \u0027Show details\u0027}<//>\n      ${shown ? html`<p>Built with the Polyflow UI runtime.</p>` : null}\n    </div>`;\n}"
  },
  "Modal": {
   "summary": "A dialog over the page, with a title and a close button.",
   "props": {
    "title": {
     "type": "ReactNode",
     "required": true,
     "note": "Required. The heading."
    },
    "icon": {
     "type": "IconProp",
     "note": "An icon beside the title: PolyflowIcons.trash."
    },
    "children": {
     "type": "ReactNode",
     "required": true,
     "note": "What is inside."
    },
    "state": {
     "type": "OverlayTriggerState",
     "required": true,
     "note": "Required. From PolyflowApp.useOverlayState(): call state.open() to show the modal and state.close() to hide it."
    },
    "onClose": {
     "type": "() => void",
     "note": "Called when the close button is tapped."
    },
    "accentColor": {
     "type": "string",
     "note": "A CSS colour for the icon, for example \u0027var(--error500)\u0027."
    },
    "isDismissable": {
     "note": "true to also close when the person taps outside."
    }
   },
   "example": "function Example() {\n  const { Modal, Button } = PolyflowUI;\n  const state = PolyflowApp.useOverlayState();\n  const [deleted, setDeleted] = React.useState(false);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Button} variant=\"error\" onPress=${state.open}>Delete list<//>\n      <p>${deleted ? \u0027Deleted\u0027 : \u0027Still here\u0027}</p>\n      <${Modal} state=${state} title=\"Delete this list?\" isDismissable>\n        <div class=\"pf-stack\">\n          <p>This cannot be undone.</p>\n          <div class=\"pf-row\">\n            <${Button} className=\"pf-grow\" onPress=${state.close}>Cancel<//>\n            <${Button} className=\"pf-grow\" variant=\"error\" onPress=${() => { setDeleted(true); state.close(); }}>Delete<//>\n          </div>\n        </div>\n      <//>\n    </div>`;\n}"
  },
  "MenuButton": {
   "summary": "A button that opens a short menu of actions.",
   "props": {
    "actions": {
     "type": "MenuButtonAction<T>[]",
     "note": "The menu: a list of { label, onClick, icon?, iconColor?, disabled?, hidden? }."
    },
    "children": {
     "type": "ReactNode",
     "note": "What the button shows."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour of the button: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    },
    "size": {
     "type": "Size"
    },
    "placement": {
     "type": "Placement",
     "note": "Where the menu opens: \u0027bottom\u0027 (default), \u0027top\u0027, \u0027bottom start\u0027, \u0027bottom end\u0027 …"
    },
    "hideArrow": {
     "type": "boolean",
     "note": "true to leave out the pointer on the menu."
    },
    "hideCaret": {
     "type": "boolean",
     "note": "true to leave out the small arrow on the button."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { MenuButton } = PolyflowUI;\n  const [last, setLast] = React.useState(\u0027nothing yet\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${MenuButton} actions=${[\n        { label: \u0027Rename\u0027, icon: PolyflowIcons.pen, onClick: () => setLast(\u0027rename\u0027) },\n        { label: \u0027Delete\u0027, icon: PolyflowIcons.trash, onClick: () => setLast(\u0027delete\u0027) }\n      ]}>Actions<//>\n      <p>Chose: ${last}</p>\n    </div>`;\n}"
  },
  "IconMenuButton": {
   "summary": "An icon that opens a short menu of actions: the \"more\" control on a row.",
   "props": {
    "icon": {
     "type": "IconProp",
     "required": true,
     "note": "Required. The icon to tap: PolyflowIcons.ellipsisVertical."
    },
    "actions": {
     "type": "IconMenuButtonAction<T>[]",
     "note": "The menu: a list of { label, onClick, icon?, iconColor?, disabled?, hidden? }."
    },
    "placement": {
     "type": "Placement",
     "note": "Where the menu opens: \u0027bottom\u0027 (default), \u0027top\u0027, \u0027bottom end\u0027 …"
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { IconMenuButton } = PolyflowUI;\n  const [last, setLast] = React.useState(\u0027nothing yet\u0027);\n\n  return html`\n    <div class=\"pf-row\">\n      <p class=\"pf-grow\">Groceries (${last})</p>\n      <${IconMenuButton} icon=${PolyflowIcons.ellipsisVertical} placement=\"bottom end\" actions=${[\n        { label: \u0027Share\u0027, icon: PolyflowIcons.share, onClick: () => setLast(\u0027share\u0027) },\n        { label: \u0027Delete\u0027, icon: PolyflowIcons.trash, onClick: () => setLast(\u0027delete\u0027) }\n      ]} />\n    </div>`;\n}"
  },
  "PopoverButton": {
   "summary": "A button that opens a small panel of your own content.",
   "props": {
    "children": {
     "type": "ReactNode",
     "note": "What the button shows."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour of the button: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    },
    "size": {
     "type": "Size"
    },
    "placement": {
     "type": "Placement",
     "note": "Where the panel opens: \u0027bottom\u0027 (default), \u0027top\u0027 …"
    },
    "hideArrow": {
     "type": "boolean",
     "note": "true to leave out the pointer on the panel."
    },
    "contents": {
     "type": "ReactNode",
     "note": "What the panel shows: an html`…` element."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { PopoverButton } = PolyflowUI;\n\n  return html`\n    <${PopoverButton} contents=${html`<div style=${{ padding: 12 }}><p>Scores reset every Monday.</p></div>`}>How it works<//>`;\n}"
  },
  "Table": {
   "summary": "Rows and columns of data, with an optional menu of actions on each row.",
   "props": {
    "data": {
     "type": "T[]",
     "note": "The rows: a list of objects."
    },
    "columns": {
     "type": "ColumnDef<T, any>[]",
     "required": true,
     "note": "Required. One per column: { accessorKey: \u0027name\u0027, header: \u0027Name\u0027 }. Add cell: info => … to format a value (info.getValue() is the value, info.row.original the row)."
    },
    "actions": {
     "type": "TableRowAction<T>[]",
     "note": "A menu on each row: a list of { label, icon, onClick: row => … }. `icon` is required here."
    }
   },
   "example": "function Example() {\n  const { Table } = PolyflowUI;\n  const [rows, setRows] = React.useState([\n    { item: \u0027Coffee\u0027, cost: 3.5 },\n    { item: \u0027Lunch\u0027, cost: 12 }\n  ]);\n  const columns = React.useMemo(() => [\n    { accessorKey: \u0027item\u0027, header: \u0027Item\u0027 },\n    { accessorKey: \u0027cost\u0027, header: \u0027Cost\u0027, cell: info => \u0027$\u0027 + info.getValue().toFixed(2) }\n  ], []);\n\n  return html`\n    <${Table} data=${rows} columns=${columns} actions=${[\n      { label: \u0027Remove\u0027, icon: PolyflowIcons.trash, onClick: row => setRows(rows.filter(other => other !== row)) }\n    ]} />`;\n}",
   "notes": "A table is wide; on a phone keep it to two or three columns."
  },
  "DatePicker": {
   "summary": "A date, typed in parts or picked from a calendar.",
   "props": {
    "label": {
     "type": "string",
     "note": "Text above the field."
    },
    "onChange": {
     "note": "Called with the chosen date, or null. String(date) is \"2026-03-09\"; date.year, date.month and date.day are numbers."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "isRequired": {
     "note": "true to require a date."
    },
    "aria-label": {
     "note": "A name for the field when it has no label."
    }
   },
   "example": "function Example() {\n  const { DatePicker } = PolyflowUI;\n  const [day, setDay] = React.useState(\u0027\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${DatePicker} label=\"Due\" onChange=${date => setDay(date ? String(date) : \u0027\u0027)} />\n      <p>${day ? \u0027Due on \u0027 + day : \u0027No date yet\u0027}</p>\n    </div>`;\n}",
   "notes": "Leave `value` and `defaultValue` out: they need date objects the runtime does not make. Keep the string from onChange."
  },
  "SearchField": {
   "summary": "A text field for filtering a list as the person types.",
   "props": {
    "label": {
     "type": "string",
     "note": "Text above the field."
    },
    "icon": {
     "type": "IconProp",
     "note": "An icon inside the field: PolyflowIcons.magnifyingGlass."
    },
    "placeholder": {
     "type": "string",
     "note": "Shown while the field is empty."
    },
    "description": {
     "type": "string",
     "note": "Small help text under the field."
    },
    "debounce": {
     "type": "number",
     "note": "Milliseconds to wait after typing before onChange is called."
    },
    "errorMessage": {
     "type": "string",
     "note": "Shown under the field, in the error colour."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    },
    "onChange": {
     "note": "Called with the text as it is typed."
    },
    "defaultValue": {
     "note": "The starting text."
    },
    "value": {
     "note": "The text, if you control it."
    },
    "onSubmit": {
     "note": "Called with the text when the person presses return."
    },
    "onClear": {
     "note": "Called when the field is cleared."
    },
    "isDisabled": {
     "note": "true to disable."
    },
    "aria-label": {
     "note": "A name for the field. Default: the placeholder."
    }
   },
   "example": "function Example() {\n  const { SearchField } = PolyflowUI;\n  const [query, setQuery] = React.useState(\u0027\u0027);\n  const fruit = [\u0027Apple\u0027, \u0027Banana\u0027, \u0027Cherry\u0027].filter(name => name.toLowerCase().includes(query.toLowerCase()));\n\n  return html`\n    <div class=\"pf-stack\">\n      <${SearchField} placeholder=\"Search fruit\" icon=${PolyflowIcons.magnifyingGlass} onChange=${setQuery} />\n      <p>${fruit.join(\u0027, \u0027) || \u0027Nothing matches\u0027}</p>\n    </div>`;\n}"
  },
  "SegmentedToggle": {
   "summary": "Pick one of two to four choices that are all in view: the control for switching a view.",
   "props": {
    "options": {
     "type": "SegmentedToggleOption<T>[]",
     "required": true,
     "note": "Required. The choices, in order: a list of { value, label }."
    },
    "value": {
     "type": "T",
     "required": true,
     "note": "Required. The value of the chosen option."
    },
    "onChange": {
     "type": "(value: T) => void",
     "required": true,
     "note": "Required. Called with the value of the option that was tapped."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    },
    "aria-label": {
     "type": "string",
     "note": "A name for the group."
    }
   },
   "example": "function Example() {\n  const { SegmentedToggle } = PolyflowUI;\n  const [period, setPeriod] = React.useState(\u0027week\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${SegmentedToggle} aria-label=\"Period\" value=${period} onChange=${setPeriod} options=${[\n        { value: \u0027day\u0027, label: \u0027Day\u0027 },\n        { value: \u0027week\u0027, label: \u0027Week\u0027 },\n        { value: \u0027month\u0027, label: \u0027Month\u0027 }\n      ]} />\n      <p>Showing this ${period}</p>\n    </div>`;\n}",
   "notes": "It is as wide as its labels need, so keep the labels to a word each."
  },
  "ButtonGroup": {
   "summary": "A row of joined buttons, one of them chosen. Each can show an icon, a word, or both.",
   "props": {
    "items": {
     "type": "ButtonGroupItem[]",
     "required": true,
     "note": "Required. The buttons, in order: a list of { id, label?, icon? }. `icon` is an element, not a PolyflowIcons value."
    },
    "value": {
     "type": "string",
     "required": true,
     "note": "Required. The id of the chosen button."
    },
    "onChange": {
     "type": "(id: string) => void",
     "required": true,
     "note": "Required. Called with the id of the button that was tapped."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    }
   },
   "example": "function Example() {\n  const { ButtonGroup } = PolyflowUI;\n  const [view, setView] = React.useState(\u0027list\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${ButtonGroup} value=${view} onChange=${setView} items=${[\n        { id: \u0027list\u0027, label: \u0027List\u0027 },\n        { id: \u0027grid\u0027, label: \u0027Grid\u0027 }\n      ]} />\n      <p>Laid out as a ${view}</p>\n    </div>`;\n}",
   "notes": "For choices that are words, SegmentedToggle reads better. Each item also takes a `tooltip`, which shows on hover and so not on a phone."
  },
  "SplitButton": {
   "summary": "A button with a second, smaller button joined to it that opens a menu of related actions.",
   "props": {
    "children": {
     "type": "React.ReactNode",
     "note": "What the main button shows."
    },
    "variant": {
     "type": "Variant",
     "note": "The colour of both buttons: \u0027primary\u0027 | \u0027secondary\u0027 | \u0027success\u0027 | \u0027error\u0027 | \u0027warning\u0027 | \u0027gray\u0027 | \u0027transparent\u0027."
    },
    "hideArrow": {
     "type": "boolean",
     "note": "true to leave out the pointer on the menu."
    },
    "actions": {
     "type": "MenuButtonAction<T>[]",
     "note": "The menu: a list of { label, onClick, icon?, iconColor?, disabled?, hidden? }."
    },
    "onPress": {
     "note": "Called when the main button is tapped."
    },
    "isDisabled": {
     "note": "true to disable the main button."
    }
   },
   "example": "function Example() {\n  const { SplitButton } = PolyflowUI;\n  const [last, setLast] = React.useState(\u0027nothing yet\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${SplitButton} variant=\"primary\" onPress=${() => setLast(\u0027save\u0027)} actions=${[\n        { label: \u0027Save a copy\u0027, icon: PolyflowIcons.copy, onClick: () => setLast(\u0027copy\u0027) },\n        { label: \u0027Discard\u0027, icon: PolyflowIcons.trash, onClick: () => setLast(\u0027discard\u0027) }\n      ]}>Save<//>\n      <p>Chose: ${last}</p>\n    </div>`;\n}"
  },
  "List": {
   "summary": "A bordered list of rows. Its rows are ListItem: a picture, the content, and something at the end.",
   "props": {
    "children": {
     "type": "ReactNode",
     "note": "ListItem elements, each with a `key`."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { List, ListItem, Pill } = PolyflowUI;\n  const [chosen, setChosen] = React.useState(\u0027milk\u0027);\n  const items = [\n    { id: \u0027milk\u0027, name: \u0027Milk\u0027, amount: \u00272 l\u0027 },\n    { id: \u0027eggs\u0027, name: \u0027Eggs\u0027, amount: \u002712\u0027 }\n  ];\n\n  return html`\n    <div class=\"pf-stack\">\n      <${List}>\n        ${items.map(item => html`\n          <${ListItem} key=${item.id} selected=${item.id === chosen} onClick=${() => setChosen(item.id)}\n            trailing=${html`<${Pill} variant=\"gray\">${item.amount}<//>`}>${item.name}<//>`)}\n      <//>\n      <p>Chosen: ${chosen}</p>\n    </div>`;\n}",
   "notes": "ListItem takes: children (the content), onClick (makes the whole row a button; note onClick, not onPress), selected (true to draw it as chosen), image (an element at the start, such as an Avatar or an icon), showImage (false to hide it) and trailing (an element at the end, such as a Pill or an IconMenuButton), and className. Do not put a button inside a row that has onClick."
  },
  "ValueLabel": {
   "summary": "One line of a summary: a name in bold at the start and its value at the end, such as \"Distance\" and \"5.2 km\".",
   "props": {
    "label": {
     "type": "string",
     "required": true,
     "note": "Required. The name."
    },
    "value": {
     "type": "ReactNode",
     "required": true,
     "note": "Required. What it is: text, a number or an element."
    },
    "size": {
     "type": "Size",
     "note": "\u0027regular\u0027 (default) or \u0027small\u0027."
    }
   },
   "example": "function Example() {\n  const { ValueLabel } = PolyflowUI;\n\n  return html`\n    <div class=\"pf-stack\">\n      <${ValueLabel} label=\"Distance\" value=\"5.2 km\" />\n      <${ValueLabel} label=\"Time\" value=\"28 min\" />\n    </div>`;\n}"
  },
  "PageHeader": {
   "summary": "The top of a screen: a title, an optional count beside it, an optional search, and room for buttons at the end. It has a line under it and its own padding at the sides.",
   "props": {
    "title": {
     "type": "ReactNode",
     "required": true,
     "note": "Required. The heading."
    },
    "count": {
     "type": "number",
     "note": "A number shown beside the title, for example how many items are listed."
    },
    "search": {
     "type": "PageHeaderSearch",
     "note": "Adds a search field: { placeholder, onChange: text => …, debounce? }."
    },
    "collapseSearch": {
     "type": "boolean",
     "note": "true to show the search as an icon that opens into a field when tapped. Use it on a phone whenever there are also actions."
    },
    "actions": {
     "type": "ReactNode",
     "note": "Elements at the end, such as a Button."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { PageHeader, Button } = PolyflowUI;\n  const [query, setQuery] = React.useState(\u0027\u0027);\n  const fruit = [\u0027Apple\u0027, \u0027Banana\u0027, \u0027Cherry\u0027].filter(name => name.toLowerCase().includes(query.toLowerCase()));\n\n  return html`\n    <div class=\"pf-stack\">\n      <${PageHeader} title=\"Fruit\" count=${fruit.length} collapseSearch\n        search=${{ placeholder: \u0027Search fruit\u0027, onChange: setQuery }}\n        actions=${html`<${Button} variant=\"primary\" aria-label=\"Add\" onPress=${() => {}}>+<//>`} />\n      <p>${fruit.join(\u0027, \u0027) || \u0027Nothing matches\u0027}</p>\n    </div>`;\n}"
  },
  "Lightbox": {
   "summary": "One picture over the whole page, with a close button. Draw it only while it is open.",
   "props": {
    "src": {
     "type": "string",
     "required": true,
     "note": "Required. The picture: a file of the app (\"img/map.png\"), a data: URL, or an address on a domain the app was allowed."
    },
    "alt": {
     "type": "string",
     "note": "What the picture shows, in words."
    },
    "onClose": {
     "type": "() => void",
     "required": true,
     "note": "Required. Called when the person taps the close button or outside the picture. Stop drawing the Lightbox then."
    }
   },
   "example": "function Example() {\n  const { Lightbox, Button } = PolyflowUI;\n  const [open, setOpen] = React.useState(false);\n  const picture = \u0027data:image/svg+xml,\u0027 + encodeURIComponent(\u0027<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"320\" height=\"240\"><rect width=\"320\" height=\"240\" fill=\"#4f46e5\"/></svg>\u0027);\n\n  return html`\n    <div class=\"pf-stack\">\n      <${Button} onPress=${() => setOpen(true)}>View picture<//>\n      ${open ? html`<${Lightbox} src=${picture} alt=\"A blue rectangle\" onClose=${() => setOpen(false)} />` : null}\n    </div>`;\n}"
  },
  "ToastProvider": {
   "summary": "Short messages that appear and go away. Use PolyflowApp.useToast(); the provider is already set up by PolyflowApp.mount.",
   "props": {},
   "example": "function Example() {\n  const { Button } = PolyflowUI;\n  const toast = PolyflowApp.useToast();\n\n  return html`<${Button} variant=\"primary\" onPress=${() => toast({ title: \u0027Saved\u0027, variant: \u0027success\u0027 })}>Save<//>`;\n}",
   "notes": "toast({ title, description?, footer?, variant?, delay? }). `description` and `footer` are read as HTML, so never put text from the person or from the network in them; put that in `title`. `delay` is how long it stays, in milliseconds (default 2000). If you call ReactDOM.createRoot yourself instead of PolyflowApp.mount, wrap the app in ToastProvider and add a ToastContainer."
  },
  "Avatar": {
   "summary": "A round picture.",
   "props": {
    "url": {
     "type": "string",
     "required": true,
     "note": "Required. The picture: a file of the app (\"img/me.png\"), a data: URL, or an address on a domain the app was allowed."
    },
    "onClick": {
     "type": "(event: MouseEvent<HTMLElement>) => void",
     "note": "Called when tapped."
    }
   },
   "example": "function Example() {\n  const { Avatar } = PolyflowUI;\n  const dot = \u0027data:image/svg+xml,\u0027 + encodeURIComponent(\u0027<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 8 8\"><rect width=\"8\" height=\"8\" fill=\"#4f46e5\"/></svg>\u0027);\n\n  return html`<div style=${{ height: 40 }}><${Avatar} url=${dot} /></div>`;\n}",
   "notes": "It fills the height of what holds it, so put it in an element with a height."
  },
  "BreadCrumbs": {
   "summary": "Where a page sits: Home › Lists › Groceries.",
   "props": {
    "children": {
     "type": "ReactNode",
     "note": "The steps, in order: Link elements, and plain text for the last one."
    },
    "className": {
     "type": "string",
     "note": "Extra classes."
    }
   },
   "example": "function Example() {\n  const { BreadCrumbs, Link } = PolyflowUI;\n\n  return html`\n    <${BreadCrumbs}>\n      <${Link} onPress=${() => {}}>Home<//>\n      <${Link} onPress=${() => {}}>Lists<//>\n      <span>Groceries</span>\n    <//>`;\n}"
  }
 },
 "leftOut": {
  "SelectItem": "An option of a Select. See Select.",
  "ListItem": "A row of a List. See List.",
  "CollapsibleSearch": "The search of a PageHeader. Use the `search` of PageHeader, or a SearchField.",
  "SpotlightSearch": "A command palette worked from a keyboard (arrow keys, return, escape), which a phone does not have. Use a SearchField over a List.",
  "TabList": "See Tabs.",
  "Tab": "See Tabs.",
  "TabPanel": "See Tabs.",
  "Toast": "Drawn by ToastContainer. See ToastProvider.",
  "ToastContainer": "Set up by PolyflowApp.mount. See ToastProvider.",
  "Menu": "The list inside MenuButton and IconMenuButton. Use those.",
  "MenuItem": "A row of a Menu. Use the `actions` of MenuButton.",
  "AutoComplete": "Draws nothing in this version.",
  "ToggleButton": "Keeps its own state and does not report it in this version. Use a Button with `selected`, or a Switch.",
  "Tooltip": "Appears on hover, which a phone does not have.",
  "TooltipTrigger": "See Tooltip.",
  "FileUpload": "For dropping files onto a page, which a phone does not do.",
  "AvatarStack": "Overlapping avatars; needs a sized container and pictures. Use Avatar.",
  "ColorField": "A colour typed as a hex code. Left out to keep this list to what a phone app needs.",
  "ColorSlider": "One channel of a colour. Left out to keep this list to what a phone app needs.",
  "ColorPicker": "A colour swatch that opens sliders. Left out to keep this list to what a phone app needs."
 }
}''')
