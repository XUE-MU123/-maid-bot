import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, test } from 'vitest';

test('业务组件通过 UI 层引用第三方组件，使用 React 渲染并在组件内定位元素', () => {
  const src = new URL('../src/', import.meta.url);
  const issues: string[] = [];
  for (const file of readdirSync(src, { recursive: true })) {
    if (!/\.[jt]sx?$/.test(file)) continue;
    const tree = ts.createSourceFile(file, readFileSync(new URL(file, src), 'utf8'), ts.ScriptTarget.Latest);
    function visit(node: ts.Node) {
      function report(message: string) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        issues.push(`${file}:${line + 1} ${message}`);
      }
      const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ts.isIdentifier(node.expression) && node.expression.text === 'require') ? node.arguments[0] : undefined;
      if (spec && ts.isStringLiteralLike(spec) && /^(lucide-react|@radix-ui\/react-dialog)(\/|$)/.test(spec.text)
        && !file.startsWith('components/ui/')) report('请从 src/components/ui 引入组件');
      if (ts.isJsxAttribute(node) && node.name.getText(tree) === 'dangerouslySetInnerHTML')
        report('请使用 JSX 文本节点');
      if (ts.isPropertyAccessExpression(node)) {
        if (['innerHTML', 'outerHTML', 'insertAdjacentHTML'].includes(node.name.text)) report('请使用 JSX 渲染内容');
        if (!['main.tsx', 'lib/theme.ts'].includes(file) && node.expression.getText(tree) === 'document'
          && /^(querySelector(All)?|getElementById|getElementsBy\w+)$/.test(node.name.text))
          report('请通过组件 ref 定位元素');
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  expect(issues).toEqual([]);
});
