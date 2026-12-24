/**
 * What the agent is told about the UI runtime (`docs/artifacts.md` §8.7).
 *
 * `scripts/build-app-ui.mjs` joins this to the props the published package
 * declares and writes `host/polyflow_agents_push/ui_reference.py`, which is
 * what the `app_ui_reference` tool answers from.
 *
 * Two rules, both enforced:
 *
 * - **Only what is in the published package.** The build fails on a
 *   component the package does not export, and on a prop that is neither in
 *   its declarations nor named in `inherited`.
 * - **Every example runs.** `__tests__/unit/app-ui-runtime.test.ts` renders
 *   each one against the built runtime; an example that throws fails the
 *   test. An example is a complete `function Example()`, written the way an
 *   app would write it.
 *
 * `props` says what a prop is for, in the words a model needs. `inherited`
 * names props that come from the react-aria component underneath, whose
 * declarations the package does not ship. `omit` hides a declared prop that
 * the published code does not act on, or that an app has no use for, so
 * that nobody is told to use it.
 *
 * The notes here describe what version 0.1.0 *does*, which in a few places
 * is less than its declarations say. Each such place was read in the
 * published code, and read again when the version changed: 0.1.0 put right
 * the Switch's `description` and the SearchField's value, and left the Alert's
 * `variant`, the Switch's `label` and `onToggle`, AutoComplete and
 * ToggleButton as they were.
 */

const VARIANT = "'primary' | 'secondary' | 'success' | 'error' | 'warning' | 'gray' | 'transparent'"

/** The answer when no component is named: how to start, and what there is. */
export const GUIDE = {
  setup: [
    'The phone puts two files beside every app: polyflow-ui.css and polyflow-ui.js. Do not put files with those names in `files`; just link them.',
    'In index.html: <link rel="stylesheet" href="polyflow-ui.css"> in the head, and <script src="polyflow-ui.js"></script> before your own <script src="app.js"></script> at the end of the body. A page in a folder links ../polyflow-ui.js.',
    'There is no build step and no JSX. Write markup with the `html` tagged template: html`<${Button} variant="primary" onPress=${save}>Save<//>`. A component goes in as ${Name}, a value as name=${value}, and <//> closes a component.',
    'The theme (light or dark) follows the phone on its own, and the bottom of the page is kept clear of the home indicator. Do not set a page background.'
  ],
  globals: {
    html: 'Tagged template that makes React elements (htm bound to React.createElement).',
    React: 'React 19: React.useState, React.useEffect, React.useMemo, React.useRef …',
    ReactDOM: '{ createRoot, createPortal, flushSync }. PolyflowApp.mount covers the usual case.',
    PolyflowUI: 'The components: const { Button, TextField, Card } = PolyflowUI.',
    PolyflowIcons: 'Icons for `icon` props: PolyflowIcons.trash, PolyflowIcons.plus … (listed under "icons").',
    PolyflowApp: 'Helpers, below.'
  },
  helpers: {
    'PolyflowApp.mount(App)': 'Draws the component into <div id="root"> (made if missing). Call it once, last.',
    'PolyflowApp.useStored(key, initial)': 'Like React.useState, but the value is kept with polyflow.storage, so it is still there next time. Returns [value, setValue, ready]; ready is false until the stored value has loaded. The value is any JSON, 64 KB at most.',
    'PolyflowApp.useOverlayState()': 'The `state` a Modal needs: { isOpen, open(), close(), toggle(), setOpen(bool) }.',
    'PolyflowApp.useToast()': 'Returns toast({ title, description?, variant?, delay? }) to show a short message.',
    'PolyflowApp.useTheme()': "'light' or 'dark', re-rendering when the phone's theme changes."
  },
  layout: {
    'pf-page': 'On the outermost element: a padded column, 16px between children.',
    'pf-stack': 'A column, 12px between children.',
    'pf-row': 'A row, centred, 12px between children.',
    'pf-grow': 'Takes the remaining width in a pf-row.',
    'pf-title': 'A screen title (24px).',
    'pf-muted': 'Secondary text colour.'
  },
  notes: [
    'Buttons take onPress, not onClick. Disabled is isDisabled. A checked switch or checkbox is isSelected.',
    `variant is one of ${VARIANT}, as a plain string.`,
    'The library styles bare tags: h1 to h4 are very large (96, 64, 48 and 32px), so use class="pf-title", PageHeader, or h5/h6 for headings; p is 16px.',
    'Use the CSS variables for your own styles, so they follow the theme: --backgroundColor, --backgroundColorSecondary, --backgroundColorTertiary, --fontColor, --fontColorSecondary, --fontColorMuted, --borderColor, --hoverColor, --primary500 (also secondary, success, warning, error, gray; 25 to 900), --borderRadiusMd, --shadowSm.',
    'Plain HTML, CSS and JavaScript still work, with or without these files.'
  ],
  example: {
    'index.html': `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shopping</title>
<link rel="stylesheet" href="polyflow-ui.css">
</head>
<body>
<div id="root"></div>
<script src="polyflow-ui.js"></script>
<script src="app.js"></script>
</body>
</html>`,
    'app.js': `const { Button, Card, Checkbox, TextField } = PolyflowUI;

function App() {
  const [items, setItems, ready] = PolyflowApp.useStored('items', []);
  const [text, setText] = React.useState('');
  const [field, setField] = React.useState(0);

  function add() {
    if (!text.trim()) return;
    setItems([...items, { name: text.trim(), done: false }]);
    setText('');
    setField(field + 1);
  }

  return html\`
    <main class="pf-page">
      <div class="pf-title">Shopping</div>
      <div class="pf-row">
        <\${TextField} key=\${field} className="pf-grow" aria-label="Item" placeholder="Add an item" onChange=\${setText} />
        <\${Button} variant="primary" onPress=\${add}>Add<//>
      </div>
      <\${Card} className="" gap=\${8}>
        \${ready && items.length === 0 ? html\`<p class="pf-muted">Nothing yet.</p>\` : null}
        \${items.map((item, index) => html\`
          <\${Checkbox} key=\${index} isSelected=\${item.done}
            onChange=\${done => setItems(items.map((other, at) => (at === index ? { ...other, done } : other)))}>\${item.name}<//>\`)}
      <//>
    </main>\`;
}

PolyflowApp.mount(App);`
  }
}

export const REFERENCE = {
  Button: {
    summary: 'A button. The main control.',
    inherited: ['onPress', 'isDisabled', 'type', 'aria-label'],
    omit: ['slot', 'ref', 'onHoverChange', 'hovered', 'tooltip', 'tooltipPlacement'],
    props: {
      variant: `The colour: ${VARIANT}. Without it the button is plain.`,
      size: "'regular' (default) or 'small'.",
      onPress: 'Called when the button is tapped. Use this, not onClick.',
      isDisabled: 'true to disable.',
      type: "'button' (default), 'submit' or 'reset'.",
      'aria-label': 'A name for a button that shows only an icon or a symbol.',
      selected: 'true to draw it as the chosen one of a group.',
      className: 'Extra classes, for example pf-grow.'
    },
    example: `
function Example() {
  const { Button } = PolyflowUI;
  const [taps, setTaps] = React.useState(0);

  return html\`
    <div class="pf-row">
      <\${Button} variant="primary" onPress=\${() => setTaps(taps + 1)}>Tapped \${taps}<//>
      <\${Button} variant="error" isDisabled=\${taps === 0} onPress=\${() => setTaps(0)}>Reset<//>
    </div>\`;
}`
  },

  TextField: {
    summary: 'One line of text, with an optional label.',
    inherited: ['defaultValue', 'value', 'type', 'isDisabled', 'isRequired', 'isInvalid', 'name', 'aria-label'],
    omit: ['ref'],
    props: {
      label: 'Text above the field.',
      placeholder: 'Shown while the field is empty.',
      onChange: 'Called with the new text (a string, not an event).',
      defaultValue: 'The starting text. Prefer this to `value`: read the text from onChange.',
      value: 'The text, if you control it. To empty the field after a submit it is simpler to give the field a new `key`.',
      type: "'text' (default), 'email', 'password', 'search', 'tel', 'url'.",
      isDisabled: 'true to disable.',
      isRequired: 'true to mark the label as required.',
      isInvalid: 'true to show errorMessage.',
      name: 'The name of the field in a form.',
      errorMessage: 'Shown under the field while isInvalid is true.',
      description: 'Small help text under the field.',
      icon: 'An icon inside the field: PolyflowIcons.magnifyingGlass.',
      debounce: 'Milliseconds to wait after typing before onChange is called.',
      size: "'regular' (default) or 'small'.",
      'aria-label': 'A name for the field when it has no label.'
    },
    example: `
function Example() {
  const { TextField, Button } = PolyflowUI;
  const [name, setName] = React.useState('');
  const [greeting, setGreeting] = React.useState('');

  return html\`
    <div class="pf-stack">
      <\${TextField} label="Your name" placeholder="Ada" onChange=\${setName} />
      <\${Button} variant="primary" isDisabled=\${!name.trim()} onPress=\${() => setGreeting('Hello, ' + name.trim())}>Greet<//>
      <p>\${greeting}</p>
    </div>\`;
}`
  },

  TextArea: {
    summary: 'Several lines of text, with an optional label.',
    inherited: ['defaultValue', 'value', 'isDisabled', 'isRequired', 'isInvalid', 'name', 'aria-label'],
    omit: ['ref'],
    props: {
      label: 'Text above the field.',
      placeholder: 'Shown while the field is empty.',
      onChange: 'Called with the new text (a string, not an event).',
      defaultValue: 'The starting text. Prefer this to `value`: read the text from onChange.',
      value: 'The text, if you control it.',
      rows: 'How many lines tall. Default 4.',
      resize: "Whether the person can drag it larger: 'none', 'vertical', 'horizontal' or 'both'.",
      isDisabled: 'true to disable.',
      isRequired: 'true to mark the label as required.',
      isInvalid: 'true to show errorMessage.',
      name: 'The name of the field in a form.',
      errorMessage: 'Shown under the field while isInvalid is true.',
      description: 'Small help text under the field.',
      debounce: 'Milliseconds to wait after typing before onChange is called.',
      size: "'regular' (default) or 'small'.",
      'aria-label': 'A name for the field when it has no label.'
    },
    example: `
function Example() {
  const { TextArea } = PolyflowUI;
  const [note, setNote] = React.useState('');

  return html\`
    <div class="pf-stack">
      <\${TextArea} label="Note" placeholder="What happened today?" rows=\${3} resize="none" onChange=\${setNote} />
      <p class="pf-muted">\${note.length} characters</p>
    </div>\`;
}`
  },

  NumberField: {
    summary: 'A number, typed or stepped with − and + buttons.',
    inherited: ['value', 'defaultValue', 'minValue', 'maxValue', 'step', 'isDisabled', 'isRequired', 'formatOptions', 'aria-label'],
    omit: ['ref', 'errorMessage'],
    props: {
      label: 'Text above the field.',
      value: 'The number, if you control it.',
      defaultValue: 'The starting number.',
      onChange: 'Called with the new number when the field loses focus or a step button is tapped.',
      minValue: 'The smallest number allowed.',
      maxValue: 'The largest number allowed.',
      step: 'How much one step is. Default 1.',
      showIncrement: 'true to show the + button.',
      showDecrement: 'true to show the − button.',
      isDisabled: 'true to disable.',
      isRequired: 'true to mark the label as required.',
      formatOptions: "Intl.NumberFormat options, for example { style: 'currency', currency: 'USD' }.",
      description: 'Small help text under the field.',
      size: "'regular' (default) or 'small'.",
      'aria-label': 'A name for the field when it has no label.'
    },
    example: `
function Example() {
  const { NumberField } = PolyflowUI;
  const [cups, setCups] = React.useState(2);

  return html\`
    <div class="pf-stack">
      <\${NumberField} label="Cups of water" value=\${cups} onChange=\${setCups} minValue=\${0} maxValue=\${20} showDecrement showIncrement />
      <p>\${cups * 250} ml</p>
    </div>\`;
}`
  },

  Checkbox: {
    summary: 'A tick box.',
    inherited: ['isSelected', 'defaultSelected', 'onChange', 'isDisabled', 'isIndeterminate', 'aria-label'],
    omit: ['ref'],
    props: {
      isSelected: 'true when ticked, if you control it.',
      defaultSelected: 'true to start ticked.',
      onChange: 'Called with true or false.',
      children: 'The text beside the box.',
      label: 'A heading above the box. For the text beside the box, use children.',
      isDisabled: 'true to disable.',
      isIndeterminate: 'true to show a dash, for "some of them".',
      size: "'regular' (default) or 'small'.",
      'aria-label': 'A name for a box with no text.'
    },
    example: `
function Example() {
  const { Checkbox } = PolyflowUI;
  const [done, setDone] = React.useState(false);

  return html\`
    <div class="pf-stack">
      <\${Checkbox} isSelected=\${done} onChange=\${setDone}>Water the plants<//>
      <p>\${done ? 'Done' : 'Not done yet'}</p>
    </div>\`;
}`
  },

  Switch: {
    summary: 'An on/off switch.',
    inherited: ['isSelected', 'defaultSelected', 'onChange', 'isDisabled', 'aria-label'],
    omit: ['ref', 'label', 'onToggle', 'variant', 'value'],
    props: {
      isSelected: 'true when on, if you control it.',
      defaultSelected: 'true to start on.',
      onChange: 'Called with true or false.',
      children: 'The text beside the switch.',
      description: 'Small help text under the switch.',
      size: "'regular' (default) or 'small'.",
      isDisabled: 'true to disable.',
      'aria-label': 'A name for a switch with no text.'
    },
    notes: 'In this version the text goes in children; `label` and `onToggle` are declared but not used.',
    example: `
function Example() {
  const { Switch } = PolyflowUI;
  const [on, setOn] = React.useState(true);

  return html\`
    <div class="pf-stack">
      <\${Switch} isSelected=\${on} onChange=\${setOn} description="One a day, at nine.">Reminders<//>
      <p>Reminders are \${on ? 'on' : 'off'}</p>
    </div>\`;
}`
  },

  Select: {
    summary: 'Pick one from a list that opens. Its options are SelectItem.',
    inherited: ['selectedKey', 'defaultSelectedKey', 'onSelectionChange', 'placeholder', 'isDisabled', 'isRequired', 'isInvalid', 'aria-label'],
    omit: ['description'],
    props: {
      label: 'Text above the control.',
      selectedKey: 'The id of the chosen SelectItem, if you control it.',
      defaultSelectedKey: 'The id chosen at the start.',
      onSelectionChange: 'Called with the id of the SelectItem that was picked.',
      placeholder: 'Shown when nothing is chosen.',
      children: 'SelectItem elements, each with an id: <${SelectItem} id="tea">Tea<//>.',
      isDisabled: 'true to disable.',
      isRequired: 'true to mark the label as required.',
      isInvalid: 'true to show errorMessage.',
      errorMessage: 'Shown under the control while isInvalid is true.',
      size: "'regular' (default) or 'small'.",
      'aria-label': 'A name for the control when it has no label.'
    },
    example: `
function Example() {
  const { Select, SelectItem } = PolyflowUI;
  const [drink, setDrink] = React.useState('tea');

  return html\`
    <div class="pf-stack">
      <\${Select} label="Drink" selectedKey=\${drink} onSelectionChange=\${setDrink}>
        <\${SelectItem} id="tea">Tea<//>
        <\${SelectItem} id="coffee">Coffee<//>
        <\${SelectItem} id="water">Water<//>
      <//>
      <p>You chose \${drink}</p>
    </div>\`;
}`
  },

  Slider: {
    summary: 'A number picked by dragging.',
    inherited: ['value', 'defaultValue', 'onChange', 'onChangeEnd', 'minValue', 'maxValue', 'step', 'isDisabled', 'aria-label'],
    props: {
      label: 'Text above the slider. The current value is shown beside it.',
      value: 'The number, if you control it.',
      defaultValue: 'The starting number.',
      onChange: 'Called with the number while dragging.',
      onChangeEnd: 'Called with the number when the drag ends. The place to save.',
      minValue: 'Default 0.',
      maxValue: 'Default 100.',
      step: 'Default 1.',
      isDisabled: 'true to disable.',
      size: "'regular' (default) or 'small'.",
      'aria-label': 'A name for the slider when it has no label.'
    },
    example: `
function Example() {
  const { Slider } = PolyflowUI;
  const [volume, setVolume] = React.useState(40);

  return html\`
    <div class="pf-stack">
      <\${Slider} label="Volume" value=\${volume} onChange=\${setVolume} minValue=\${0} maxValue=\${100} step=\${5} />
      <p>\${volume < 50 ? 'Quiet' : 'Loud'}</p>
    </div>\`;
}`
  },

  Tabs: {
    summary: 'Sections behind a row of tabs. Made of Tabs, TabList, Tab and TabPanel.',
    inherited: ['selectedKey', 'defaultSelectedKey', 'onSelectionChange', 'children', 'className'],
    props: {
      selectedKey: 'The id of the open tab, if you control it.',
      defaultSelectedKey: 'The id of the tab open at the start. Default: the first.',
      onSelectionChange: 'Called with the id of the tab that was opened.',
      children: 'One TabList holding Tab elements, then one TabPanel for each. A Tab and its TabPanel share an id.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { Tabs, TabList, Tab, TabPanel } = PolyflowUI;

  return html\`
    <\${Tabs} defaultSelectedKey="today">
      <\${TabList} aria-label="Period">
        <\${Tab} id="today">Today<//>
        <\${Tab} id="week">This week<//>
      <//>
      <\${TabPanel} id="today"><p>3 tasks today</p><//>
      <\${TabPanel} id="week"><p>11 tasks this week</p><//>
    <//>\`;
}`
  },

  Card: {
    summary: 'A panel that groups things, laid out as a column or a row.',
    props: {
      className: 'Required. Pass "" when there is nothing to add.',
      orientation: "'column' (default) or 'row'.",
      gap: 'Pixels between the children.',
      children: 'What is inside.'
    },
    example: `
function Example() {
  const { Card, Button } = PolyflowUI;

  return html\`
    <\${Card} className="" gap=\${12}>
      <h6>Morning run</h6>
      <p class="pf-muted">5 km along the river</p>
      <\${Button} variant="primary" onPress=\${() => {}}>Start<//>
    <//>\`;
}`
  },

  Alert: {
    summary: 'A one-line notice, with an optional icon.',
    omit: ['variant'],
    props: {
      icon: 'An icon at the start: PolyflowIcons.circleInfo.',
      children: 'The text.',
      className: 'Extra classes.'
    },
    notes: 'In this version `variant` still has no effect on an Alert: it is always the plain style. Use a Pill or a toast for colour.',
    example: `
function Example() {
  const { Alert } = PolyflowUI;

  return html\`<\${Alert} icon=\${PolyflowIcons.circleInfo}>Saved on the host, so it is on every phone.<//>\`;
}`
  },

  Pill: {
    summary: 'A small rounded tag: a status or a category.',
    props: {
      variant: `The colour: ${VARIANT}.`,
      children: 'The text.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { Pill } = PolyflowUI;

  return html\`
    <div class="pf-row">
      <\${Pill} variant="success">Done<//>
      <\${Pill} variant="warning">Due soon<//>
      <\${Pill} variant="gray">Archived<//>
    </div>\`;
}`
  },

  Badge: {
    summary: 'A small count on the corner of whatever it wraps.',
    props: {
      text: 'What the badge shows, for example "3".',
      children: 'The element the badge sits on. Required.',
      variant: `The colour: ${VARIANT}.`,
      size: "'xs', 'sm', 'md' (default) or 'lg'."
    },
    example: `
function Example() {
  const { Badge, Button } = PolyflowUI;

  return html\`
    <\${Badge} text="3" variant="error">
      <\${Button} onPress=\${() => {}}>Inbox<//>
    <//>\`;
}`
  },

  Meter: {
    summary: 'A bar that shows how much of something there is. Not interactive.',
    inherited: ['value', 'minValue', 'maxValue', 'valueLabel', 'aria-label'],
    props: {
      label: 'Text above the bar.',
      value: 'The amount.',
      minValue: 'Default 0.',
      maxValue: 'Default 100.',
      valueLabel: 'Text to show instead of the percentage, for example "6 of 8".',
      variant: `The colour of the bar: ${VARIANT}.`,
      'aria-label': 'A name for the bar when it has no label.'
    },
    example: `
function Example() {
  const { Meter } = PolyflowUI;

  return html\`<\${Meter} label="Daily goal" value=\${6} maxValue=\${8} valueLabel="6 of 8" variant="success" />\`;
}`
  },

  Label: {
    summary: 'The small bold text the fields use for their labels, on its own.',
    props: {
      children: 'The text.',
      isRequired: 'true to add the required mark.',
      size: "'regular' (default) or 'small'."
    },
    example: `
function Example() {
  const { Label } = PolyflowUI;

  return html\`<\${Label}>Reminders<//>\`;
}`
  },

  Link: {
    summary: 'A link, or text that acts when tapped.',
    inherited: ['href', 'onPress', 'isDisabled'],
    props: {
      onPress: 'Called when tapped.',
      href: 'Another page of the app, like "settings.html". A web address is offered to the person to open in their browser.',
      variant: `The colour: ${VARIANT}.`,
      children: 'The text.',
      isDisabled: 'true to disable.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { Link } = PolyflowUI;
  const [shown, setShown] = React.useState(false);

  return html\`
    <div class="pf-stack">
      <\${Link} variant="primary" onPress=\${() => setShown(!shown)}>\${shown ? 'Hide details' : 'Show details'}<//>
      \${shown ? html\`<p>Built with the Polyflow UI runtime.</p>\` : null}
    </div>\`;
}`
  },

  Modal: {
    summary: 'A dialog over the page, with a title and a close button.',
    inherited: ['isDismissable'],
    omit: ['ref'],
    props: {
      state: 'Required. From PolyflowApp.useOverlayState(): call state.open() to show the modal and state.close() to hide it.',
      title: 'Required. The heading.',
      children: 'What is inside.',
      icon: 'An icon beside the title: PolyflowIcons.trash.',
      onClose: 'Called when the close button is tapped.',
      accentColor: "A CSS colour for the icon, for example 'var(--error500)'.",
      isDismissable: 'true to also close when the person taps outside.'
    },
    example: `
function Example() {
  const { Modal, Button } = PolyflowUI;
  const state = PolyflowApp.useOverlayState();
  const [deleted, setDeleted] = React.useState(false);

  return html\`
    <div class="pf-stack">
      <\${Button} variant="error" onPress=\${state.open}>Delete list<//>
      <p>\${deleted ? 'Deleted' : 'Still here'}</p>
      <\${Modal} state=\${state} title="Delete this list?" isDismissable>
        <div class="pf-stack">
          <p>This cannot be undone.</p>
          <div class="pf-row">
            <\${Button} className="pf-grow" onPress=\${state.close}>Cancel<//>
            <\${Button} className="pf-grow" variant="error" onPress=\${() => { setDeleted(true); state.close(); }}>Delete<//>
          </div>
        </div>
      <//>
    </div>\`;
}`
  },

  MenuButton: {
    summary: 'A button that opens a short menu of actions.',
    omit: ['ref', 'data'],
    props: {
      children: 'What the button shows.',
      actions: 'The menu: a list of { label, onClick, icon?, iconColor?, disabled?, hidden? }.',
      variant: `The colour of the button: ${VARIANT}.`,
      placement: "Where the menu opens: 'bottom' (default), 'top', 'bottom start', 'bottom end' …",
      hideCaret: 'true to leave out the small arrow on the button.',
      hideArrow: 'true to leave out the pointer on the menu.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { MenuButton } = PolyflowUI;
  const [last, setLast] = React.useState('nothing yet');

  return html\`
    <div class="pf-stack">
      <\${MenuButton} actions=\${[
        { label: 'Rename', icon: PolyflowIcons.pen, onClick: () => setLast('rename') },
        { label: 'Delete', icon: PolyflowIcons.trash, onClick: () => setLast('delete') }
      ]}>Actions<//>
      <p>Chose: \${last}</p>
    </div>\`;
}`
  },

  IconMenuButton: {
    summary: 'An icon that opens a short menu of actions: the "more" control on a row.',
    omit: ['ref', 'data', 'children', 'variant'],
    props: {
      icon: 'Required. The icon to tap: PolyflowIcons.ellipsisVertical.',
      actions: 'The menu: a list of { label, onClick, icon?, iconColor?, disabled?, hidden? }.',
      placement: "Where the menu opens: 'bottom' (default), 'top', 'bottom end' …",
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { IconMenuButton } = PolyflowUI;
  const [last, setLast] = React.useState('nothing yet');

  return html\`
    <div class="pf-row">
      <p class="pf-grow">Groceries (\${last})</p>
      <\${IconMenuButton} icon=\${PolyflowIcons.ellipsisVertical} placement="bottom end" actions=\${[
        { label: 'Share', icon: PolyflowIcons.share, onClick: () => setLast('share') },
        { label: 'Delete', icon: PolyflowIcons.trash, onClick: () => setLast('delete') }
      ]} />
    </div>\`;
}`
  },

  PopoverButton: {
    summary: 'A button that opens a small panel of your own content.',
    omit: ['ref', 'onOpenChange'],
    props: {
      children: 'What the button shows.',
      contents: 'What the panel shows: an html`…` element.',
      variant: `The colour of the button: ${VARIANT}.`,
      placement: "Where the panel opens: 'bottom' (default), 'top' …",
      hideArrow: 'true to leave out the pointer on the panel.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { PopoverButton } = PolyflowUI;

  return html\`
    <\${PopoverButton} contents=\${html\`<div style=\${{ padding: 12 }}><p>Scores reset every Monday.</p></div>\`}>How it works<//>\`;
}`
  },

  Table: {
    summary: 'Rows and columns of data, with an optional menu of actions on each row.',
    omit: ['sortingFns'],
    props: {
      data: 'The rows: a list of objects.',
      columns: "Required. One per column: { accessorKey: 'name', header: 'Name' }. Add cell: info => … to format a value (info.getValue() is the value, info.row.original the row).",
      actions: 'A menu on each row: a list of { label, icon, onClick: row => … }. `icon` is required here.'
    },
    notes: 'A table is wide; on a phone keep it to two or three columns.',
    example: `
function Example() {
  const { Table } = PolyflowUI;
  const [rows, setRows] = React.useState([
    { item: 'Coffee', cost: 3.5 },
    { item: 'Lunch', cost: 12 }
  ]);
  const columns = React.useMemo(() => [
    { accessorKey: 'item', header: 'Item' },
    { accessorKey: 'cost', header: 'Cost', cell: info => '$' + info.getValue().toFixed(2) }
  ], []);

  return html\`
    <\${Table} data=\${rows} columns=\${columns} actions=\${[
      { label: 'Remove', icon: PolyflowIcons.trash, onClick: row => setRows(rows.filter(other => other !== row)) }
    ]} />\`;
}`
  },

  DatePicker: {
    summary: 'A date, typed in parts or picked from a calendar.',
    inherited: ['onChange', 'isDisabled', 'isRequired', 'aria-label'],
    omit: ['locale', 'dateFormatOptions', 'disabled'],
    props: {
      label: 'Text above the field.',
      onChange: 'Called with the chosen date, or null. String(date) is "2026-03-09"; date.year, date.month and date.day are numbers.',
      isDisabled: 'true to disable.',
      isRequired: 'true to require a date.',
      'aria-label': 'A name for the field when it has no label.'
    },
    notes: 'Leave `value` and `defaultValue` out: they need date objects the runtime does not make. Keep the string from onChange.',
    example: `
function Example() {
  const { DatePicker } = PolyflowUI;
  const [day, setDay] = React.useState('');

  return html\`
    <div class="pf-stack">
      <\${DatePicker} label="Due" onChange=\${date => setDay(date ? String(date) : '')} />
      <p>\${day ? 'Due on ' + day : 'No date yet'}</p>
    </div>\`;
}`
  },

  SearchField: {
    summary: 'A text field for filtering a list as the person types.',
    omit: ['ref'],
    inherited: ['onChange', 'defaultValue', 'value', 'onSubmit', 'onClear', 'isDisabled', 'aria-label'],
    props: {
      onChange: 'Called with the text as it is typed.',
      defaultValue: 'The starting text.',
      value: 'The text, if you control it.',
      onSubmit: 'Called with the text when the person presses return.',
      onClear: 'Called when the field is cleared.',
      isDisabled: 'true to disable.',
      'aria-label': 'A name for the field. Default: the placeholder.',
      label: 'Text above the field.',
      placeholder: 'Shown while the field is empty.',
      icon: 'An icon inside the field: PolyflowIcons.magnifyingGlass.',
      debounce: 'Milliseconds to wait after typing before onChange is called.',
      description: 'Small help text under the field.',
      errorMessage: 'Shown under the field, in the error colour.',
      size: "'regular' (default) or 'small'."
    },
    example: `
function Example() {
  const { SearchField } = PolyflowUI;
  const [query, setQuery] = React.useState('');
  const fruit = ['Apple', 'Banana', 'Cherry'].filter(name => name.toLowerCase().includes(query.toLowerCase()));

  return html\`
    <div class="pf-stack">
      <\${SearchField} placeholder="Search fruit" icon=\${PolyflowIcons.magnifyingGlass} onChange=\${setQuery} />
      <p>\${fruit.join(', ') || 'Nothing matches'}</p>
    </div>\`;
}`
  },

  SegmentedToggle: {
    summary: 'Pick one of two to four choices that are all in view: the control for switching a view.',
    props: {
      options: 'Required. The choices, in order: a list of { value, label }.',
      value: 'Required. The value of the chosen option.',
      onChange: 'Required. Called with the value of the option that was tapped.',
      'aria-label': 'A name for the group.',
      className: 'Extra classes.'
    },
    notes: 'It is as wide as its labels need, so keep the labels to a word each.',
    example: `
function Example() {
  const { SegmentedToggle } = PolyflowUI;
  const [period, setPeriod] = React.useState('week');

  return html\`
    <div class="pf-stack">
      <\${SegmentedToggle} aria-label="Period" value=\${period} onChange=\${setPeriod} options=\${[
        { value: 'day', label: 'Day' },
        { value: 'week', label: 'Week' },
        { value: 'month', label: 'Month' }
      ]} />
      <p>Showing this \${period}</p>
    </div>\`;
}`
  },

  ButtonGroup: {
    summary: 'A row of joined buttons, one of them chosen. Each can show an icon, a word, or both.',
    props: {
      items: 'Required. The buttons, in order: a list of { id, label?, icon? }. `icon` is an element, not a PolyflowIcons value.',
      value: 'Required. The id of the chosen button.',
      onChange: 'Required. Called with the id of the button that was tapped.',
      variant: `The colour: ${VARIANT}.`,
      className: 'Extra classes.'
    },
    notes: 'For choices that are words, SegmentedToggle reads better. Each item also takes a `tooltip`, which shows on hover and so not on a phone.',
    example: `
function Example() {
  const { ButtonGroup } = PolyflowUI;
  const [view, setView] = React.useState('list');

  return html\`
    <div class="pf-stack">
      <\${ButtonGroup} value=\${view} onChange=\${setView} items=\${[
        { id: 'list', label: 'List' },
        { id: 'grid', label: 'Grid' }
      ]} />
      <p>Laid out as a \${view}</p>
    </div>\`;
}`
  },

  SplitButton: {
    summary: 'A button with a second, smaller button joined to it that opens a menu of related actions.',
    inherited: ['onPress', 'isDisabled'],
    props: {
      children: 'What the main button shows.',
      onPress: 'Called when the main button is tapped.',
      actions: 'The menu: a list of { label, onClick, icon?, iconColor?, disabled?, hidden? }.',
      variant: `The colour of both buttons: ${VARIANT}.`,
      isDisabled: 'true to disable the main button.',
      hideArrow: 'true to leave out the pointer on the menu.'
    },
    example: `
function Example() {
  const { SplitButton } = PolyflowUI;
  const [last, setLast] = React.useState('nothing yet');

  return html\`
    <div class="pf-stack">
      <\${SplitButton} variant="primary" onPress=\${() => setLast('save')} actions=\${[
        { label: 'Save a copy', icon: PolyflowIcons.copy, onClick: () => setLast('copy') },
        { label: 'Discard', icon: PolyflowIcons.trash, onClick: () => setLast('discard') }
      ]}>Save<//>
      <p>Chose: \${last}</p>
    </div>\`;
}`
  },

  List: {
    summary: 'A bordered list of rows. Its rows are ListItem: a picture, the content, and something at the end.',
    props: {
      children: 'ListItem elements, each with a `key`.',
      className: 'Extra classes.'
    },
    notes:
      'ListItem takes: children (the content), onClick (makes the whole row a button; note onClick, not onPress), selected (true to draw it as chosen), ' +
      'image (an element at the start, such as an Avatar or an icon), showImage (false to hide it) and trailing (an element at the end, such as a Pill or an IconMenuButton), and className. ' +
      'Do not put a button inside a row that has onClick.',
    example: `
function Example() {
  const { List, ListItem, Pill } = PolyflowUI;
  const [chosen, setChosen] = React.useState('milk');
  const items = [
    { id: 'milk', name: 'Milk', amount: '2 l' },
    { id: 'eggs', name: 'Eggs', amount: '12' }
  ];

  return html\`
    <div class="pf-stack">
      <\${List}>
        \${items.map(item => html\`
          <\${ListItem} key=\${item.id} selected=\${item.id === chosen} onClick=\${() => setChosen(item.id)}
            trailing=\${html\`<\${Pill} variant="gray">\${item.amount}<//>\`}>\${item.name}<//>\`)}
      <//>
      <p>Chosen: \${chosen}</p>
    </div>\`;
}`
  },

  ValueLabel: {
    summary: 'One line of a summary: a name in bold at the start and its value at the end, such as "Distance" and "5.2 km".',
    props: {
      label: 'Required. The name.',
      value: 'Required. What it is: text, a number or an element.',
      size: "'regular' (default) or 'small'."
    },
    example: `
function Example() {
  const { ValueLabel } = PolyflowUI;

  return html\`
    <div class="pf-stack">
      <\${ValueLabel} label="Distance" value="5.2 km" />
      <\${ValueLabel} label="Time" value="28 min" />
    </div>\`;
}`
  },

  PageHeader: {
    summary: 'The top of a screen: a title, an optional count beside it, an optional search, and room for buttons at the end. It has a line under it and its own padding at the sides.',
    props: {
      title: 'Required. The heading.',
      count: 'A number shown beside the title, for example how many items are listed.',
      search: 'Adds a search field: { placeholder, onChange: text => …, debounce? }.',
      collapseSearch: 'true to show the search as an icon that opens into a field when tapped. Use it on a phone whenever there are also actions.',
      actions: 'Elements at the end, such as a Button.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { PageHeader, Button } = PolyflowUI;
  const [query, setQuery] = React.useState('');
  const fruit = ['Apple', 'Banana', 'Cherry'].filter(name => name.toLowerCase().includes(query.toLowerCase()));

  return html\`
    <div class="pf-stack">
      <\${PageHeader} title="Fruit" count=\${fruit.length} collapseSearch
        search=\${{ placeholder: 'Search fruit', onChange: setQuery }}
        actions=\${html\`<\${Button} variant="primary" aria-label="Add" onPress=\${() => {}}>+<//>\`} />
      <p>\${fruit.join(', ') || 'Nothing matches'}</p>
    </div>\`;
}`
  },

  Lightbox: {
    summary: 'One picture over the whole page, with a close button. Draw it only while it is open.',
    props: {
      src: 'Required. The picture: a file of the app ("img/map.png"), a data: URL, or an address on a domain the app was allowed.',
      alt: 'What the picture shows, in words.',
      onClose: 'Required. Called when the person taps the close button or outside the picture. Stop drawing the Lightbox then.'
    },
    example: `
function Example() {
  const { Lightbox, Button } = PolyflowUI;
  const [open, setOpen] = React.useState(false);
  const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240"><rect width="320" height="240" fill="#4f46e5"/></svg>');

  return html\`
    <div class="pf-stack">
      <\${Button} onPress=\${() => setOpen(true)}>View picture<//>
      \${open ? html\`<\${Lightbox} src=\${picture} alt="A blue rectangle" onClose=\${() => setOpen(false)} />\` : null}
    </div>\`;
}`
  },

  ToastProvider: {
    summary: 'Short messages that appear and go away. Use PolyflowApp.useToast(); the provider is already set up by PolyflowApp.mount.',
    omit: ['children'],
    props: {},
    notes:
      'toast({ title, description?, footer?, variant?, delay? }). `description` and `footer` are read as HTML, so never put text from the person or from the network in them; put that in `title`. `delay` is how long it stays, in milliseconds (default 2000). ' +
      'If you call ReactDOM.createRoot yourself instead of PolyflowApp.mount, wrap the app in ToastProvider and add a ToastContainer.',
    example: `
function Example() {
  const { Button } = PolyflowUI;
  const toast = PolyflowApp.useToast();

  return html\`<\${Button} variant="primary" onPress=\${() => toast({ title: 'Saved', variant: 'success' })}>Save<//>\`;
}`
  },

  Avatar: {
    summary: 'A round picture.',
    props: {
      url: 'Required. The picture: a file of the app ("img/me.png"), a data: URL, or an address on a domain the app was allowed.',
      onClick: 'Called when tapped.'
    },
    notes: 'It fills the height of what holds it, so put it in an element with a height.',
    example: `
function Example() {
  const { Avatar } = PolyflowUI;
  const dot = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#4f46e5"/></svg>');

  return html\`<div style=\${{ height: 40 }}><\${Avatar} url=\${dot} /></div>\`;
}`
  },

  BreadCrumbs: {
    summary: 'Where a page sits: Home › Lists › Groceries.',
    inherited: ['children', 'className'],
    props: {
      children: 'The steps, in order: Link elements, and plain text for the last one.',
      className: 'Extra classes.'
    },
    example: `
function Example() {
  const { BreadCrumbs, Link } = PolyflowUI;

  return html\`
    <\${BreadCrumbs}>
      <\${Link} onPress=\${() => {}}>Home<//>
      <\${Link} onPress=\${() => {}}>Lists<//>
      <span>Groceries</span>
    <//>\`;
}`
  }
}

/** Exported by the package and not documented, with why. The build fails on an export that is in neither list. */
export const UNDOCUMENTED = {
  SelectItem: 'An option of a Select. See Select.',
  ListItem: 'A row of a List. See List.',
  CollapsibleSearch: 'The search of a PageHeader. Use the `search` of PageHeader, or a SearchField.',
  SpotlightSearch: 'A command palette worked from a keyboard (arrow keys, return, escape), which a phone does not have. Use a SearchField over a List.',
  TabList: 'See Tabs.',
  Tab: 'See Tabs.',
  TabPanel: 'See Tabs.',
  Toast: 'Drawn by ToastContainer. See ToastProvider.',
  ToastContainer: 'Set up by PolyflowApp.mount. See ToastProvider.',
  Menu: 'The list inside MenuButton and IconMenuButton. Use those.',
  MenuItem: 'A row of a Menu. Use the `actions` of MenuButton.',
  AutoComplete: 'Draws nothing in this version.',
  ToggleButton: 'Keeps its own state and does not report it in this version. Use a Button with `selected`, or a Switch.',
  Tooltip: 'Appears on hover, which a phone does not have.',
  TooltipTrigger: 'See Tooltip.',
  FileUpload: 'For dropping files onto a page, which a phone does not do.',
  AvatarStack: 'Overlapping avatars; needs a sized container and pictures. Use Avatar.',
  ColorField: 'A colour typed as a hex code. Left out to keep this list to what a phone app needs.',
  ColorSlider: 'One channel of a colour. Left out to keep this list to what a phone app needs.',
  ColorPicker: 'A colour swatch that opens sliders. Left out to keep this list to what a phone app needs.'
}
