import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const TARGET_NAME = 'getTabAuthToken';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_SRC_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CLIENT_SRC_DIR, '..', '..');

const ACCOUNT_MANAGER_FILE = path.join(CLIENT_SRC_DIR, 'utils', 'accountManager.ts');
const API_FILE = path.join(CLIENT_SRC_DIR, 'lib', 'api.ts');

const ALLOWED_SOURCE_MODULES = new Set([
  normalizeModulePath(ACCOUNT_MANAGER_FILE),
  normalizeModulePath(API_FILE),
]);

const RC1_FILES = [
  'client/src/context/NotesDashboardContext.tsx',
  'client/src/components/dashboard/AttachmentsList.tsx',
  'client/src/components/dashboard/DrawingModule.tsx',
  'client/src/components/dashboard/EditNoteModal.tsx',
  'client/src/components/dashboard/ImageModule.tsx',
  'client/src/components/dashboard/ShareNoteModal.tsx',
  'client/src/components/dashboard/TrashRecoveryModal.tsx',
  'client/src/components/dashboard/VoiceModule.tsx',
  'client/src/components/notes-dashboard/CalendarWidget.tsx',
  'client/src/components/notes-dashboard/GlobalSearch.tsx',
  'client/src/components/notes-dashboard/SmartSuggestions.tsx',
  'client/src/pages/dashboard/Space.tsx',
  'client/src/components/community/PostComposer.tsx',
  'client/src/components/community/ReelCard.tsx',
  'client/src/components/community/ReelUploadModal.tsx',
  'client/src/pages/dashboard/Trends.tsx',
] as const;

function normalizeModulePath(filePath: string): string {
  const withoutExt = path.resolve(filePath).replace(/\.(?:tsx|ts|mts|cts|jsx|js|mjs|cjs)$/i, '');
  const normalized = path.normalize(withoutExt).replace(/\\/g, '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    return null;
  }
  return normalizeModulePath(path.resolve(path.dirname(fromFile), specifier));
}

function collectBindingNames(binding: ts.BindingName, out: string[]): void {
  if (ts.isIdentifier(binding)) {
    out.push(binding.text);
    return;
  }
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const element of binding.elements) {
      if (ts.isBindingElement(element)) {
        collectBindingNames(element.name, out);
      }
    }
  }
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((mod) => mod.kind === kind));
}

interface ValidationResult {
  valid: boolean;
  errors: string[];
  validImportCount: number;
  callSiteCount: number;
}

function validateConsumerSource(
  filePath: string,
  sourceText: string,
  allowedSources: Set<string>,
): ValidationResult {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    scriptKind,
  );

  const errors: string[] = [];
  const validImportSpecifiers = new Set<ts.ImportSpecifier>();
  const invalidImportSpecifiers = new Set<ts.ImportSpecifier>();

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause) continue;
    const clause = stmt.importClause;
    const specifierText = ts.isStringLiteral(stmt.moduleSpecifier)
      ? stmt.moduleSpecifier.text
      : null;

    if (clause.name?.text === TARGET_NAME) {
      errors.push(`Default import cannot bind ${TARGET_NAME}`);
    }

    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) {
        if (spec.name.text !== TARGET_NAME) continue;

        if (clause.isTypeOnly || spec.isTypeOnly) {
          invalidImportSpecifiers.add(spec);
          errors.push(`Type-only import cannot satisfy runtime ${TARGET_NAME}`);
          continue;
        }

        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
        if (importedName !== TARGET_NAME) {
          invalidImportSpecifiers.add(spec);
          errors.push(`Aliased import "${importedName} as ${spec.name.text}" does not import ${TARGET_NAME}`);
          continue;
        }

        const resolved = specifierText ? resolveRelativeModule(filePath, specifierText) : null;
        if (!resolved || !allowedSources.has(resolved)) {
          invalidImportSpecifiers.add(spec);
          errors.push(`Disallowed module source "${specifierText ?? '<non-literal>'}" for ${TARGET_NAME}`);
          continue;
        }

        validImportSpecifiers.add(spec);
      }
    }
  }

  let callSiteCount = 0;
  const shadows: string[] = [];

  const checkBinding = (name: ts.BindingName, label: string) => {
    const names: string[] = [];
    collectBindingNames(name, names);
    if (names.includes(TARGET_NAME)) {
      shadows.push(label);
    }
  };

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === TARGET_NAME
    ) {
      callSiteCount += 1;
    }

    if (ts.isVariableDeclaration(node)) {
      checkBinding(node.name, 'variable');
    } else if (ts.isParameter(node)) {
      checkBinding(node.name, 'parameter');
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      checkBinding(node.variableDeclaration.name, 'catch binding');
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isModuleDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isImportEqualsDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === TARGET_NAME
    ) {
      shadows.push(ts.SyntaxKind[node.kind]);
    } else if (ts.isNamespaceImport(node) && node.name.text === TARGET_NAME) {
      shadows.push('namespace import');
    } else if (
      ts.isImportSpecifier(node) &&
      node.name.text === TARGET_NAME &&
      !validImportSpecifiers.has(node) &&
      !invalidImportSpecifiers.has(node)
    ) {
      shadows.push('non-top-level import specifier');
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);

  if (validImportSpecifiers.size === 0 && errors.length === 0) {
    errors.push(`Missing value import for ${TARGET_NAME}`);
  } else if (validImportSpecifiers.size > 1) {
    errors.push(`Expected exactly 1 value import for ${TARGET_NAME}, found ${validImportSpecifiers.size}`);
  }

  if (callSiteCount === 0) {
    errors.push(`Expected at least 1 call to ${TARGET_NAME}()`);
  }

  if (shadows.length > 0) {
    errors.push(`Local declaration shadows ${TARGET_NAME}: ${shadows.join(', ')}`);
  }

  return {
    valid: errors.length === 0,
    errors,
    validImportCount: validImportSpecifiers.size,
    callSiteCount,
  };
}

function hasExportedFunction(filePath: string, sourceText: string, fnName: string): boolean {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  return sourceFile.statements.some(
    (stmt) =>
      ts.isFunctionDeclaration(stmt) &&
      stmt.name?.text === fnName &&
      hasModifier(stmt, ts.SyntaxKind.ExportKeyword) &&
      !hasModifier(stmt, ts.SyntaxKind.DeclareKeyword),
  );
}

function hasValueReExport(
  filePath: string,
  sourceText: string,
  exportName: string,
  expectedSourcePath: string,
): boolean {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const expectedNormalized = normalizeModulePath(expectedSourcePath);

  return sourceFile.statements.some((stmt) => {
    if (!ts.isExportDeclaration(stmt) || stmt.isTypeOnly) return false;
    if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) return false;
    if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) return false;

    const resolved = resolveRelativeModule(filePath, stmt.moduleSpecifier.text);
    if (resolved !== expectedNormalized) return false;

    return stmt.exportClause.elements.some((spec) => {
      if (spec.isTypeOnly) return false;
      const sourceName = spec.propertyName ? spec.propertyName.text : spec.name.text;
      return sourceName === exportName && spec.name.text === exportName;
    });
  });
}

describe('RC-1 getTabAuthToken AST import regression', () => {
  it('verifies accountManager.ts exports getTabAuthToken as a runtime function', () => {
    const source = fs.readFileSync(ACCOUNT_MANAGER_FILE, 'utf8');
    expect(hasExportedFunction(ACCOUNT_MANAGER_FILE, source, TARGET_NAME)).toBe(true);
  });

  it('verifies lib/api.ts re-exports getTabAuthToken from utils/accountManager', () => {
    const source = fs.readFileSync(API_FILE, 'utf8');
    expect(hasValueReExport(API_FILE, source, TARGET_NAME, ACCOUNT_MANAGER_FILE)).toBe(true);
  });

  it.each(RC1_FILES)('validates value import, call sites, and non-shadowing in %s', (relativePath) => {
    const absolutePath = path.join(REPO_ROOT, relativePath);
    const source = fs.readFileSync(absolutePath, 'utf8');
    const result = validateConsumerSource(absolutePath, source, ALLOWED_SOURCE_MODULES);

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.validImportCount).toBe(1);
    expect(result.callSiteCount).toBeGreaterThanOrEqual(1);
  });

  describe('AST validator negative cases', () => {
    const sampleFile = path.join(CLIENT_SRC_DIR, 'components', 'dashboard', 'Sample.tsx');

    it('rejects unimported getTabAuthToken() call', () => {
      const result = validateConsumerSource(
        sampleFile,
        'export const f = () => getTabAuthToken();',
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Missing value import for getTabAuthToken');
    });

    it('rejects import type clause', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import type { getTabAuthToken } from '../../utils/accountManager';\nexport const f = () => getTabAuthToken();",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Type-only import cannot satisfy runtime getTabAuthToken');
    });

    it('rejects inline type specifier import', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import { type getTabAuthToken } from '../../utils/accountManager';\nexport const f = () => getTabAuthToken();",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Type-only import cannot satisfy runtime getTabAuthToken');
    });

    it('rejects import from disallowed module', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import { getTabAuthToken } from '../../utils/other';\nexport const f = () => getTabAuthToken();",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('Disallowed module source'))).toBe(true);
    });

    it('rejects local shadowing parameter', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import { getTabAuthToken } from '../../utils/accountManager';\nexport function f(getTabAuthToken: () => string) { return getTabAuthToken(); }",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('parameter'))).toBe(true);
    });

    it('rejects local shadowing destructured variable', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import { getTabAuthToken } from '../../utils/accountManager';\nexport const f = (obj: { getTabAuthToken: () => string }) => { const { getTabAuthToken } = obj; return getTabAuthToken(); };",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('variable'))).toBe(true);
    });

    it('rejects non-matching alias import', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import { other as getTabAuthToken } from '../../utils/accountManager';\nexport const f = () => getTabAuthToken();",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('Aliased import'))).toBe(true);
    });

    it('rejects default import binding', () => {
      const result = validateConsumerSource(
        sampleFile,
        "import getTabAuthToken from '../../utils/accountManager';\nexport const f = () => getTabAuthToken();",
        ALLOWED_SOURCE_MODULES,
      );
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Default import cannot bind getTabAuthToken');
    });
  });
});
