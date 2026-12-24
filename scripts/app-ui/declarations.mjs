/**
 * What the published library declares: its components, each one's own props,
 * and its enums — read from the `.d.ts` files in the npm package, which are
 * the only description of it that an app's author can rely on.
 *
 * Only the props a component's interface states itself. Most components also
 * take the props of the react-aria component they wrap (`extends …`), whose
 * declarations the package does not ship; those are named by hand in
 * `reference.mjs` and held to by rendering every example.
 */

import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const ts = createRequire(import.meta.url)('typescript')

const parse = path => ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
const exported = node => (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0
const oneLine = text => text.replace(/\s+/g, ' ').trim()

/** The name of the props type a component's first parameter has, if it is a plain reference. */
function propsTypeOf(parameters) {
  const type = parameters[0]?.type

  return type && ts.isTypeReferenceNode(type) ? type.typeName.getText() : null
}

function describeFile(path) {
  const source = parse(path)
  const interfaces = {}
  const components = {}
  const enums = {}

  ts.forEachChild(source, node => {
    if (ts.isInterfaceDeclaration(node)) {
      const props = {}

      for (const member of node.members) {
        if (!ts.isPropertySignature(member) || !member.name) continue

        // `"aria-label"?: string` is a name in quotes.
        props[ts.isStringLiteral(member.name) ? member.name.text : member.name.getText()] = { type: member.type ? oneLine(member.type.getText()) : 'unknown', optional: Boolean(member.questionToken) }
      }

      interfaces[node.name.text] = { props, extends: (node.heritageClauses ?? []).flatMap(clause => clause.types.map(type => oneLine(type.getText()))) }
    } else if (ts.isEnumDeclaration(node) && exported(node)) {
      enums[node.name.text] = node.members.map(member => (member.initializer && ts.isStringLiteral(member.initializer) ? member.initializer.text : member.name.getText()))
    } else if (ts.isFunctionDeclaration(node) && exported(node) && node.name && /^[A-Z]/.test(node.name.text)) {
      components[node.name.text] = propsTypeOf(node.parameters)
    } else if (ts.isVariableStatement(node) && exported(node)) {
      for (const declaration of node.declarationList.declarations) {
        const name = declaration.name.getText()
        const type = declaration.type

        // A component is declared as a function type whose name starts with a capital.
        if (/^[A-Z]/.test(name) && type && ts.isFunctionTypeNode(type)) components[name] = propsTypeOf(type.parameters)
      }
    }
  })

  return { interfaces, components, enums }
}

/** `{ components: { Button: { props, extends } }, enums: { Variant: […] } }` for the package at `root`. */
export function describeLibrary(root) {
  const index = readFileSync(join(root, 'index.d.ts'), 'utf8')
  const components = {}
  const enums = {}

  for (const [, from] of index.matchAll(/export \* from ["']\.\/([^"']+)["']/g)) {
    // The stylesheet's class-name map: not a declaration file.
    if (from.endsWith('.scss')) continue

    // A folder's `index.d.ts`, or a file of its own (`components/Label/ValueLabel`).
    const direct = join(root, `${from}.d.ts`)
    const path = existsSync(direct) ? direct : join(root, from, 'index.d.ts')
    const file = describeFile(path)

    Object.assign(enums, file.enums)

    for (const [name, propsType] of Object.entries(file.components)) {
      const declared = propsType ? file.interfaces[propsType] : null

      components[name] = { props: declared?.props ?? {}, extends: declared?.extends ?? [], file: `${from.slice(dirname(from).length + 1)}` }
    }
  }

  return { components, enums }
}
