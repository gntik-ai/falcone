export interface FunctionLanguage {
  componentPolicy: { checkVariant: string; componentLimit: number; maxHostCalls: number; fuel?: number; helperFuel?: number; wasmToolsVersion?: string;
    refusalCode?: string; exactImports?: boolean; buildClaims?: Record<string, unknown> };
  runtimeIds: string[];
  builderLanguage: string;
  sourceFile: string;
  entryPoint: string;
  fixedEntryPoint: boolean;
  matrixProfile: string;
  catalogVersion?: string;
  plainSettings: boolean;
  starterExample: string;
}
export const FUNCTION_LANGUAGES: readonly FunctionLanguage[];
