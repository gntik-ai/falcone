import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { expect, test } from 'vitest'

test('dialogs preserve their size by not overriding it with max-w-full', () => {
  const dialogs = [
    'consoleAuth/Applications',
    'consoleAuthConfig/DeleteDialog',
    'consoleAuthConfig/ProviderDialog',
    'consoleIamAccess/Confirm',
    'consoleMongo/Wizard',
    'consoleMongoData/ConfirmTyped',
    'consoleMongoData/Keys',
    'consolePlanDetail/ConfirmDialog',
    'consolePostgres/NewTable',
    'consolePostgres/Wizard',
    'consolePostgresData/ConfirmTyped',
    'consolePostgresData/Keys',
    'consoleQuotas/AdjustDialog',
    'consoleSecretRotation/ConfirmRotation',
    'consoleSecrets/RevokeDialog',
    'consoleServiceAccounts/Confirm',
    'consoleServiceAccounts/Disclosure',
    'consoleTenantPlan/AssignmentDialog',
    'consoleWorkspaceDatabase/ConfirmRotation',
  ]
  const violations: string[] = []

  for (const dialog of dialogs) {
    const file = `${dialog}.tsx`
    const source = ts.createSourceFile(file,
      readFileSync(resolve(__dirname, '../src/pages', file), 'utf8'),
      ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    let contentCount = 0

    function visit(node: ts.Node) {
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
        && ['DialogContent', 'AlertDialogContent'].includes(node.tagName.getText(source))) {
        contentCount++
        for (const attribute of node.attributes.properties) {
          if (!ts.isJsxAttribute(attribute) || attribute.name.getText(source) !== 'className') continue
          const value = attribute.initializer
          if (value && ts.isStringLiteral(value) && value.text.split(/\s+/).includes('max-w-full')) {
            const { line } = source.getLineAndCharacterOfPosition(attribute.getStart(source))
            violations.push(`${file}:${line + 1}: ${node.tagName.getText(source)} passes max-w-full`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(source)
    expect(contentCount, `${file} must contain a dialog to check`).toBeGreaterThan(0)
  }

  expect(violations, 'max-w-full overrides the dialog size and stretches small dialogs across the page').toEqual([])
})
