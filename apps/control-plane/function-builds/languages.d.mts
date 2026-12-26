export interface FunctionLanguage {
  componentPolicy: { checkVariant: string; componentLimit: number; maxHostCalls: number; wasmToolsVersion?: string;
    refusalCode?: string; exactImports?: boolean; buildClaims?: Record<string, unknown> };
  runtimeIds: string[];
  builderLanguage: string;
  sourceFile: string;
  entryPoint: string;
  fixedEntryPoint: boolean;
  matrixProfile: string;
  plainSettings: boolean;
  settingsRefusal: string;
  starterExample: string;
}
export const FUNCTION_LANGUAGES: readonly FunctionLanguage[];
